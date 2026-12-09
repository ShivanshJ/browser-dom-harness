# browser-dom-harness

`browser-dom-harness` is a lightweight TypeScript harness for building a **chat agent in the browser** that inspects, navigates, highlights, and acts on live web applications safely alongside an in-app App Map and API layer.

Inspired by Pi's minimal agent philosophy, it keeps the system prompt static for prompt caching, exposes a compact set of unified tools, enforces strict DOM actionability checks before touching elements, and runs equally well entirely client-side (`LocalToolTransport`) or split across a server↔browser channel (`RemoteToolBridge`).

---

## Architecture (Pi-Inspired)

```text
  User Message + Optional Plan
               │
               ▼
  ┌────────────────────────────────────────┐
  │           BrowserDomHarness            │
  │  • Static system prompt (App Map TOC)  │
  │  • Per-turn context (URL + Plan)       │
  │  • Stale snapshot pruning              │
  │  • Stuck-loop recovery nudges          │
  │  • Typed HarnessEvent stream           │
  └──────────┬─────────────────┬───────────┘
             │                 │
   App Map / API / Plan    ToolTransport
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
npm test           # Run Vitest unit + scripted E2E tests
npm run typecheck  # Run TypeScript strict typecheck (tsc --noEmit)
npm run build      # Build library (dist/) and demo bundle (dist-demo/)
```

The interactive playground in `demo/` ships with a **Scripted Demo** toggle (zero API key required) and a **Live OpenAI** toggle (`gpt-4o-mini` by default). Try the built-in showcase prompts:
1. `"switch to dark mode"` — inspects the page, opens the Profile dropdown, and toggles Dark Mode (`aria-checked="true"`).
2. `"submit the account form"` — creates a multi-step plan with `update_plan`, navigates to `/account`, hits `ELEMENT_DISABLED` on Save Changes, fills the required email input, retries Save, and completes all plan steps.
3. `"where is the dark mode toggle?"` — opens the Profile dropdown and spotlights `#dark-mode-switch` using `NavigatorController`.
4. `"check billing summary"` — skips UI clicks and calls the `get_billing_summary` API handler via `call_api`.

---

## In-Browser Usage

```ts
import {
  BrowserDomController,
  BrowserDomHarness,
  LocalToolTransport,
  OpenAiCompatibleClient,
  type AppMap,
} from 'browser-dom-harness';

const appMap: AppMap = {
  appName: 'Acme Workspace',
  pages: [
    {
      path: '/account',
      title: 'Account Settings',
      description: 'Update profile and contact email.',
      surfaces: [
        {
          name: 'Account Form',
          description: 'Save Changes stays disabled until email is valid.',
          elements: ['#account-email-input', '#account-save-button'],
        },
      ],
    },
  ],
  actions: [
    {
      name: 'get_billing_summary',
      description: 'Fetch subscription tier and seat usage.',
    },
  ],
};

const controller = new BrowserDomController({
  navigate: (path) => router.push(path),
});

const harness = new BrowserDomHarness({
  llm: new OpenAiCompatibleClient({
    baseURL: 'https://api.openai.com/v1',
    apiKey: 'YOUR_KEY',
    model: 'gpt-4o-mini',
  }),
  appMap,
  transport: new LocalToolTransport(controller),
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

`createToolRegistry` exposes 8 unified tools to the LLM:

| Tool | Purpose |
| --- | --- |
| `search_map` | Keyword search across `AppMap` pages, surfaces, element hints, and API actions |
| `inspect_page` | Resolve exact page metadata, surfaces, and bound API actions by `path` |
| `call_api` | Invoke a registered `ApiActionHandler` directly without driving the UI |
| `navigate` | Navigate via custom SPA callback or `history.pushState` + `popstate`, then wait for DOM settle |
| `inspect_dom` | Capture the latest indexed DOM snapshot with boolean `disabled` / `readonly` annotations |
| `dom_action` | Execute `click`, `input`, `select`, `scroll`, or `press_key` after actionability checks |
| `highlight` | Render a `NavigatorController` spotlight + tooltip overlay on an indexed element |
| `update_plan` | Replace/update the ordered `PlanStep[]` checklist (`pending`, `in_progress`, `completed`, `blocked`, `skipped`) |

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
  appMap,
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
});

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
3. **Give `AppMap` clear element selectors & preconditions:** Describing menu triggers (e.g. `"Click #user-profile-button to reveal #dark-mode-switch"`) and disabled conditions (`"Save stays disabled until email is valid"`) lets `search_map` / `inspect_page` guide recovery immediately on `ELEMENT_DISABLED`.
4. **Never prefix interactive element IDs with `app-` or `root-`:** `@page-agent/page-controller`'s built-in `patchReact` marks `[id^="app-"]` and `[id^="root-"]` elements as non-interactive. Use semantic IDs such as `#user-profile-button`, `#account-save-button`, or `#workspace-host`.
5. **Rely on `beforeToolCall` for confirmation gates:** Use `HarnessConfig.beforeToolCall` to intercept destructive `call_api` or `dom_action` calls cleanly (`BLOCKED_BY_HOOK`) instead of relying solely on prompt instructions.
