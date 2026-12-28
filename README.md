# browser-dom-harness

`browser-dom-harness` is a lightweight TypeScript harness for building an **in-page browser chat agent** that inspects, filters, navigates, highlights, and acts on live web applications safely—without per-app scripts or selectors.

Inspired by Pi's minimal agent philosophy, it keeps the system prompt static for prompt caching, enforces strict DOM actionability checks before mutating elements, exposes clean developer extension hooks, and runs either entirely client-side (`LocalToolTransport`) or split across a server↔browser channel (`RemoteToolBridge`).

---

## Architecture

```text
  User Message + Optional Plan
               │
               ▼
  ┌────────────────────────────────────────┐
  │           BrowserDomHarness            │
  │  • Static system prompt (cache-safe)   │
  │  • Per-turn context (URL + Plan)       │
  │  • Smart snapshot pruning              │
  │  • Stuck-loop recovery nudges          │
  │  • Action cache & HarnessEvent stream  │
  └──────────┬─────────────────┬───────────┘
             │                 │
   Plan / optional API     ToolTransport
   & custom tools          ├── LocalToolTransport (in-page)
                           └── RemoteToolBridge ──► createBrowserToolReceiver
                                                          │
                                                          ▼
                                               BrowserDomController
                                               ├── dom-actions.ts (click/input/select/dnd/key/scroll)
                                               ├── actionability.ts (pre-action guards)
                                               ├── table-query.ts (tables & virtualized grids)
                                               ├── view-filter.ts (reversible DOM filtering)
                                               ├── data-dom-harness-ignore (self-exclusion)
                                               └── NavigatorController (spotlight tooltip)
```

Key design choices:
- **Prompt cache friendliness:** `buildStaticSystemPrompt` never interpolates changing URLs, DOM snapshots, or plan steps. `buildTurnContextMessage` injects URL and plan state per turn, and `pruneStaleSnapshots` collapses snapshots from older DOM states while preserving fuller unchanged snapshots.
- **Zero framework lock-in:** Only `@page-agent/page-controller` is required at runtime. Works with vanilla DOM, React, Vue, or any OpenAI-compatible endpoint via `OpenAiCompatibleClient` (or a custom `LlmClient`).
- **Self-exclusion by default:** Tag your chat widget root with `data-dom-harness-ignore="true"`. `BrowserDomController` excludes that subtree from snapshots, actionability checks, table queries, and DOM filtering so the agent never reads or clicks its own UI.

---

## Quickstart & Playground

```bash
npm install
npm run dev        # Start the interactive Vite playground (demo/)
npm test           # Run Vitest unit + E2E tests (deterministic fake model, no network)
npm run typecheck  # Run TypeScript strict typecheck (tsc --noEmit)
npm run build      # Build library (dist/) and demo bundle (dist-demo/)
```

In `npm run dev`:
- **7 built-in demo apps** (top-left **Demo app** switcher) cover tricky real-world SaaS patterns: virtualized tables, multi-step wizards, Kanban drag-and-drop, async comboboxes, sticky overlays, and disabled form gates.
- **Live website testing** (top-left **URL box**): paste any URL (`example.com`, `app.infisical.com/login`, `localhost:3000`) to open it in a local headless Chrome stream inside the left pane and test the harness directly on real pages. *(Dev-playground convenience powered by `playwright-core` in `devDependencies`; not shipped in the library bundle.)*
- **LLM setup & trace:** Paste an API key (OpenAI, OpenRouter, Groq, Gemini, or xAI are auto-detected) or point at any OpenAI-compatible local server. The **Trace** panel records every turn, tool call, token/cache count, and exact prompt.

> The playground sends LLM requests directly from the browser for local development. Production apps should route requests through their own authenticated backend via `LlmClient` (see below).

---

## Minimal In-Browser Usage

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
});

const unsubscribe = harness.subscribe((event) => {
  console.log(event.type, event);
});

const result = await harness.run('submit the account form', {
  currentUrl: window.location.href,
});
unsubscribe();
```

Exclude your chat widget from indexing:

```html
<aside id="chat-widget" data-dom-harness-ignore="true">...</aside>
```

---

## Built-in Tools

`createToolRegistry` exposes these tools to the LLM:

| Tool | Purpose |
| --- | --- |
| `get_current_page` | Compact indexed DOM snapshot (role, accessible name, state, links) with collapsed previews for large tables/lists. Optional `query` keeps matching lines + context |
| `get_full_page` | Full indexed DOM snapshot expanding all visible table/list/card rows and text. Optional `query` for very large pages |
| `query_table` | Read-only filter, count, and `groupBy` on HTML `<table>` / ARIA `[role="grid"]` elements (including virtualized tables) using string `exact`/`contains` matching |
| `filter_view` | Visually hide non-matching items in a repeating card grid, list, or table via `keepIndices` or `keepTexts`, and restore anytime with `reset: true` |
| `navigate` | Navigate via custom SPA callback or `history.pushState` + `popstate`, then wait for DOM settle |
| `dom_action` | Execute `click`, `right_click`, `drag_and_drop`, `input`, `select` (including comma-separated multi-select), `hover`, `scroll`, `press_key` (including shortcuts like `Control+k`), or `wait` after actionability checks |
| `highlight` | Render a `NavigatorController` spotlight + tooltip overlay on an indexed element |
| `update_plan` | Update the ordered `PlanStep[]` checklist (`pending`, `in_progress`, `completed`, `blocked`, `skipped`) for multi-step tasks |
| `call_api` | Only exposed when `apiHandlers` are registered: invoke an app-defined backend/client action directly without driving the UI |

---

## Extensibility & Production Controls

### Disable built-ins, add custom tools, or gate actions
Apps can narrow the default toolset with `disabledTools`, add domain tools with `customTools` or `apiHandlers`, and intercept risky tool calls with `beforeToolCall` (`BLOCKED_BY_HOOK`):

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
  disabledTools: ['filter_view', 'highlight', 'update_plan'],
  customTools,
  beforeToolCall: async (call) => {
    if (call.name === 'call_api' && call.arguments.action === 'delete_workspace') {
      return { allow: false, reason: 'Requires explicit confirmation.' };
    }
    return { allow: true };
  },
});
```

> Treat `disabledTools` and `allowedTools` as capability controls, not authorization by themselves: enforce user permissions inside each backend/API handler and on the browser message channel.

### Route LLM calls through your backend (`LlmClient`)
Implement `LlmClient` when your backend handles auth, tenant quotas, model policy, and provider credentials:

```ts
import type { LlmClient } from 'browser-dom-harness';

const appBackendLlmClient: LlmClient = {
  async complete({ messages, tools, parallelToolCalls, signal }) {
    const response = await fetch('/api/agent/complete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages, tools, parallelToolCalls }),
      signal,
    });
    if (!response.ok) throw new Error(`Agent backend failed (${response.status}).`);
    return response.json(); // { content, toolCalls, usage? }
  },
};
```

### Server ↔ Browser Bridge (`RemoteToolBridge`)
Run `BrowserDomHarness` on your backend while executing DOM tools in the user's browser tab:

**Server:**

```ts
import { BrowserDomHarness, RemoteToolBridge } from 'browser-dom-harness';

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
  llm: appBackendLlmClient,
  transport: bridge,
  apiHandlers,
});
```

**Browser:**

```ts
import { BrowserDomController, createBrowserToolReceiver } from 'browser-dom-harness';

const controller = new BrowserDomController({
  navigate: (path) => router.push(path),
});

const handleToolRequest = createBrowserToolReceiver(
  controller,
  (res) => ws.send(JSON.stringify({ type: 'browser_tool_response', payload: res })),
  { allowedTools: ['get_current_page', 'get_full_page', 'dom_action', 'query_table'] },
);

ws.onMessage((msg) => {
  if (msg.type === 'browser_tool_request') {
    void handleToolRequest(msg.payload);
  }
});
```

Keep `allowedTools` on `createBrowserToolReceiver` aligned with `disabledTools` on the harness.

---

## DOM Safety & Reliability Guarantees

1. **Disabled controls stay visible in snapshots:** Controls with `disabled`, `aria-disabled="true"`, `fieldset[disabled]`, `[inert]`, or computed `pointer-events: none` remain indexed and annotated so the agent can see *why* an action is blocked.
2. **Pre-action guard before mutation:** `checkActionability` runs before any DOM mutation and returns structured errors (`ELEMENT_DISABLED`, `ELEMENT_READONLY`, `ELEMENT_OCCLUDED`, `ELEMENT_DETACHED`, `ELEMENT_NOT_FOUND`) instead of failing silently. Occluded elements near sticky headers/footers are scrolled to viewport center and re-checked once before failing.
3. **Post-action settle & diff tracking:** Every DOM action waits for `MutationObserver` quiet settle (including `[aria-busy="true"]` and async comboboxes), captures a fresh snapshot, computes an FNV-1a hash, and reports `changed: boolean` + element `effect`.
4. **Small-model (`gpt-4o-mini`) tips:**
   - Keep `parallelToolCalls: false` (default) so serial act–observe turns never reuse shifted element indices.
   - Keep `pruneSnapshots: true` (default) so post-mutation snapshots replace stale DOM trees while read-only follow-ups keep earlier full snapshots intact.
   - Avoid prefixing interactive element IDs with `app-` or `root-` (`@page-agent/page-controller`'s `patchReact` treats those prefixes as non-interactive).
