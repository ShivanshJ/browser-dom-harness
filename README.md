# browser-dom-harness

`browser-dom-harness` is a lightweight TypeScript harness for building a **chat agent in the browser** that inspects, navigates, highlights, and acts on live web applications safely. It needs no per-app configuration: the agent reads the live page and works out what to do.

Inspired by Pi's minimal agent philosophy, it keeps the system prompt static for prompt caching, exposes a compact set of unified tools, enforces strict DOM actionability checks before touching elements, and runs equally well entirely client-side (`LocalToolTransport`) or split across a server↔browser channel (`RemoteToolBridge`).

---

## Architecture (Pi-Inspired)

```text
  User Message + Optional Plan
               │
               ▼
  ┌────────────────────────────────────────┐
  │           BrowserDomHarness            │
  │  • Minimal static system prompt        │
  │  • Per-turn context (URL + Plan)       │
  │  • Stale snapshot pruning              │
  │  • Stuck-loop recovery nudges          │
  │  • Typed HarnessEvent stream           │
  └──────────┬─────────────────┬───────────┘
             │                 │
   Plan / optional API     ToolTransport
   (in-process tools)      ├── LocalToolTransport (in-page)
                           └── RemoteToolBridge ──► createBrowserToolReceiver
                                                          │
                                                          ▼
                                               BrowserDomController
                                               ├── @page-agent/page-controller
                                               ├── checkActionability()
                                               ├── waitForDomSettle()
                                               ├── data-dom-harness-ignore
                                               └── NavigatorController (spotlight)
```

Key design choices:
- **Prompt cache friendliness:** `buildStaticSystemPrompt` never interpolates changing URLs, DOM snapshots, or plan steps into the system message. `buildTurnContextMessage` injects current URL and plan checklist separately each turn, and `pruneStaleSnapshots` collapses older DOM snapshots while preserving the newest one.
- **Zero framework lock-in:** Only `@page-agent/page-controller` is required at runtime. Works with vanilla DOM, React, Vue, or any OpenAI-compatible chat completions endpoint via `OpenAiCompatibleClient`.
- **Self-exclusion by default:** Tag your chat widget root with `data-dom-harness-ignore="true"`. `BrowserDomController` syncs that subtree into `interactiveBlacklist` and `data-page-agent-ignore` so the agent never reads or clicks its own chat UI.

---

## Quickstart

```bash
npm install
npm run dev        # Start the interactive Vite playground (demo/)
npm test           # Run Vitest unit + E2E tests (deterministic fake model, no network)
npm run typecheck  # Run TypeScript strict typecheck (tsc --noEmit)
npm run build      # Build library (dist/) and demo bundle (dist-demo/)
```

The interactive playground in `demo/` is a real chat against a live model: paste an API key and the provider (OpenAI, OpenRouter, Groq, Gemini, xAI) is detected from the key prefix, filling in the base URL and a default model. For any other OpenAI-compatible provider (or a keyless local server), enter its base URL and model. Anything you type is never overwritten by detection. The harness is given nothing about the sandbox page: no map, no scripted steps, and no API handlers. The model reads the page with `get_current_page` and works out the rest, so any prompt is fair game ("i wanna pay", "turn on dark mode", "invite maya@acme.dev as admin"). The trace panel shows each turn, tool call, token count and the exact prompt sent.

The live playground is a development convenience and sends requests from the browser. Production apps can instead provide an `LlmClient` that calls their own authenticated backend, as shown below.

---

## In-Browser Usage

```ts
import {
  BrowserDomController,
  BrowserDomHarness,
  LocalToolTransport,
  OpenAiCompatibleClient,
} from 'browser-dom-harness';

const controller = new BrowserDomController({
  navigate: (path) => router.push(path),
});

const harness = new BrowserDomHarness({
  llm: new OpenAiCompatibleClient({
    baseURL: 'https://api.openai.com/v1',
    apiKey: 'YOUR_KEY',
    model: 'gpt-4o-mini',
  }),
  transport: new LocalToolTransport(controller),
  // Optional: registered API actions become a `call_api` tool; omit for UI-only agents.
  apiHandlers: {
    get_billing_summary: async () => fetch('/api/billing/summary').then((r) => r.json()),
  },
});

const unsubscribe = harness.subscribe((event) => {
  console.log(event.type, event);
});

const result = await harness.run('submit the account form', {
  currentUrl: window.location.href,
});
unsubscribe();
```

Make sure your chat container has `data-dom-harness-ignore="true"`:

```html
<aside id="chat-widget" data-dom-harness-ignore="true">...</aside>
```

---

## Unified Tools

`createToolRegistry` exposes these tools to the LLM:

| Tool | Purpose |
| --- | --- |
| `navigate` | Navigate via custom SPA callback or `history.pushState` + `popstate`, then wait for DOM settle |
| `get_current_page` | Capture the latest indexed DOM snapshot with `disabled` / `readonly` annotations. Optional `query` (keywords/synonyms) returns only matching lines plus their ancestors, falling back to the full page when nothing matches |
| `dom_action` | Execute `click`, `input`, `select`, `scroll`, or `press_key` after actionability checks |
| `highlight` | Render a `NavigatorController` spotlight + tooltip overlay on an indexed element |
| `update_plan` | Replace/update the ordered `PlanStep[]` checklist (`pending`, `in_progress`, `completed`, `blocked`, `skipped`) |
| `call_api` | Only present when `apiHandlers` are registered: invoke one directly without driving the UI |

Apps can remove built-in tools with `disabledTools`, register app-defined tools with `customTools`, or expose server-backed actions with `apiHandlers`. These settings affect both the schemas sent to the model and the harness's local dispatch. Treat them as useful capability controls, not authorization by themselves: enforce user permissions inside each custom/API handler and at the browser execution boundary.

```ts
import type { CustomTool } from 'browser-dom-harness';

const customTools: CustomTool[] = [{
  schema: {
    name: 'open_support_panel',
    description: 'Open the app support panel.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  execute: async (_args, signal) => {
    if (signal?.aborted) return { ok: false, errorCode: 'ACTION_FAILED', error: 'Cancelled.' };
    window.dispatchEvent(new CustomEvent('app:open-support-panel'));
    return { ok: true, result: { opened: true } };
  },
}];

const harness = new BrowserDomHarness({
  llm: appBackendLlmClient,
  transport: new LocalToolTransport(controller),
  disabledTools: ['navigate', 'highlight', 'update_plan'],
  customTools,
});
```

For remote browser execution, also pass an allowlist to `createBrowserToolReceiver`; the receiver rejects browser tools outside that list even if a client sends them directly. Keep the receiver allowlist aligned with `disabledTools` for browser tools.

---

## Disabled-Element Failure Guarantees

Many DOM wrappers silently click disabled buttons or drop them from snapshots, causing agents to hallucinate success or fail blindly. `BrowserDomController` enforces strict guarantees:

1. **Disabled controls stay visible in snapshots:** `BrowserDomController` collects controls with `disabled`, `aria-disabled="true"`, `fieldset[disabled]`, `[inert]`, or computed `pointer-events: none` into `interactiveWhitelist` and annotates `disabled=true` / `readonly=true` in the snapshot text.
2. **Pre-action guard before mutation:** `checkActionability` runs prior to delegating to `@page-agent/page-controller`. If a target cannot be acted upon, `dom_action` never calls `clickElement`, `inputText`, or `selectOption`, and returns a structured `ToolResult` with `ok: false` and one of:
   - `ELEMENT_DISABLED`
   - `ELEMENT_READONLY`
   - `ELEMENT_OCCLUDED` (verified via `elementFromPoint`)
   - `ELEMENT_DETACHED`
   - `ELEMENT_NOT_FOUND`
3. **Fresh post-check snapshot + `changed` boolean:** Every DOM action waits for `MutationObserver` quiet settle (`settleQuietMs` / `settleMaxMs`), computes an FNV-1a snapshot hash, and reports `changed: boolean` so the loop knows whether the UI actually updated.

---

## Plan-Following

Multi-step tasks use `PlanManager` and `update_plan`:
- Pass an initial `plan: PlanStep[]` to `harness.run(userMessage, { plan })` or let the agent create one on turn 1 via `update_plan`.
- Each turn receives the live checklist inside `buildTurnContextMessage`, keeping status transitions (`in_progress` → `blocked` → `completed`) visible without mutating the static system prompt.
- Subscribe to `plan_updated` events on `harness.subscribe(...)` to drive a live checklist UI.

---

## Server ↔ Browser Bridge (`RemoteToolBridge`)

To keep LLM API keys and business logic on a backend server while executing DOM tools in the user's browser tab, swap `LocalToolTransport` for `RemoteToolBridge`:

You can either use `OpenAiCompatibleClient` against your backend's compatible endpoint, or implement `LlmClient` directly when your proxy has a different request/response contract. The interface receives the complete conversation, enabled tool schemas, and abort signal each turn:

```ts
import type { LlmClient } from 'browser-dom-harness';

const appBackendLlmClient: LlmClient = {
  async complete({ messages, tools, parallelToolCalls, signal }) {
    const response = await fetch('/api/agent/complete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' }, // session cookie / app auth is handled by the app
      body: JSON.stringify({ messages, tools, parallelToolCalls }),
      signal,
    });
    if (!response.ok) throw new Error(`Agent backend failed (${response.status}).`);
    return response.json(); // { content, toolCalls, usage? }
  },
};
```

The backend should authenticate the app user and apply tenant model policy, quotas, and provider credentials. When tool execution is remote, validate the browser message channel and user/session binding too; a tool allowlist is not a substitute for authorization.

**Server (runs `BrowserDomHarness`):**

```ts
import { BrowserDomHarness, OpenAiCompatibleClient, RemoteToolBridge } from 'browser-dom-harness';

const bridge = new RemoteToolBridge((req) => {
  ws.send(JSON.stringify({ type: 'browser_tool_request', payload: req }));
});

ws.on('message', (raw) => {
  const msg = JSON.parse(String(raw));
  if (msg.type === 'browser_tool_response') {
    bridge.resolveResponse(msg.payload);
  }
});

const harness = new BrowserDomHarness({
  llm: new OpenAiCompatibleClient({
    baseURL: 'https://api.openai.com/v1',
    apiKey: process.env.OPENAI_API_KEY!,
    model: 'gpt-4o-mini',
  }),
  transport: bridge,
  apiHandlers,
});
```

**Browser (runs `BrowserDomController`):**

```ts
import { BrowserDomController, createBrowserToolReceiver } from 'browser-dom-harness';

const controller = new BrowserDomController({
  navigate: (path) => router.push(path),
});

const handleToolRequest = createBrowserToolReceiver(controller, (res) => {
  ws.send(JSON.stringify({ type: 'browser_tool_response', payload: res }));
}, { allowedTools: ['get_current_page', 'dom_action', 'query_table'] });

ws.onMessage((msg) => {
  if (msg.type === 'browser_tool_request') {
    void handleToolRequest(msg.payload);
  }
});
```

---

## `gpt-4o-mini` Act–Observe Reliability Tips

When running smaller tool-calling models like `gpt-4o-mini` against live DOMs:
1. **Keep `parallelToolCalls: false` (default):** Interactive browser steps mutate element indices (opening a menu shifts indices, typing into a form enables a Submit button). Serial act–observe turns ensure `gpt-4o-mini` always reads the post-settle snapshot before picking the next index.
2. **Keep `pruneSnapshots: true` (default):** Leaving multiple old DOM snapshots in context confuses smaller models into reusing stale element indices. Pruning older snapshots keeps only the latest live DOM tree visible.
3. **Never prefix interactive element IDs with `app-` or `root-`:** `@page-agent/page-controller`'s built-in `patchReact` marks `[id^="app-"]` and `[id^="root-"]` elements as non-interactive. Use semantic IDs such as `#user-profile-button`, `#account-save-button`, or `#workspace-host`.
4. **Rely on `beforeToolCall` for confirmation gates:** Use `HarnessConfig.beforeToolCall` to intercept destructive `call_api` or `dom_action` calls cleanly (`BLOCKED_BY_HOOK`) instead of relying solely on prompt instructions.
