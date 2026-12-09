# `browser-dom-harness` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `browser-dom-harness`, a lightweight Pi-inspired in-page TypeScript agent harness for a browser chat agent combining App Map tools, API actions, `@page-agent/page-controller` live DOM control with strict disabled/actionability failure reporting, and explicit multi-step plan following.

**Architecture:** Transport-agnostic core ReAct loop (`src/core/`) paired with focused tool executors (`src/tools/`), an in-page `@page-agent/page-controller` wrapper with actionability guards and `NavigatorController` spotlight (`src/browser/`), local + remote server↔browser transport (`src/transport/`), a zero-dep OpenAI-compatible client (`src/llm/`), and an interactive Vite chat demo (`demo/`).

**Tech Stack:** TypeScript (strict ESM), `@page-agent/page-controller@1.12.4`, Vitest + `happy-dom`, Vite.

**Spec:** `docs/superpowers/specs/2026-12-09-browser-dom-harness-design.md`

## Global Constraints

- Package name and repo name: `browser-dom-harness` (working tree: `/Users/shivansh/repos/browser-dom-harness`).
- Production `dependencies` in `package.json` MUST contain ONLY `@page-agent/page-controller`. No other runtime dependencies.
- TypeScript `strict: true`, ESM (`"type": "module"`).
- Default `maxTurns` is `8`; `parallel_tool_calls` defaults to `false`.
- Clicking a disabled button (`disabled`, `aria-disabled="true"`, ancestor `fieldset:disabled`, `[inert]`, computed `pointer-events: none`) MUST return `{ ok: false, errorCode: "ELEMENT_DISABLED", error: string, snapshot?: DomSnapshot }` and NEVER return `{ ok: true }`.
- Chat widget and `NavigatorController` elements marked `data-dom-harness-ignore` MUST be excluded from DOM snapshots and interactive indexing.
- Static system prompt MUST stay deterministic (compact TOC of page paths + API action names) so prompt prefix caching stays >95%; dynamic state (plan + current URL) is never concatenated into the static system prompt.
- `README.md` MUST explicitly state that `browser-dom-harness` is for a chat agent in the browser.
- All test runs MUST produce pristine output with zero unhandled rejections or warnings.

## Review Focus

1. **ARIA / fieldset / inert / pointer-events disabled controls:** `dom_action("click", index)` on buttons disabled via `disabled`, `aria-disabled="true"`, ancestor `<fieldset disabled>`, `[inert]`, or `pointer-events: none` must fail with `errorCode: "ELEMENT_DISABLED"` and a descriptive reason. Covered in Task 2 (`tests/actionability.test.ts` & `tests/dom-controller.test.ts`).
2. **Stale / detached / missing element index:** calling `dom_action` or `highlight` before `inspect_dom` or with a removed/invalid index must return `{ ok: false, errorCode: "ELEMENT_NOT_FOUND" | "ELEMENT_DETACHED", error, snapshot }` cleanly without throwing. Covered in Task 2 (`tests/dom-controller.test.ts`).
3. **Self-exclusion of chat widget & spotlight overlay:** elements inside `[data-dom-harness-ignore]` (including `NavigatorController`'s overlay) must never appear in `DomSnapshot.content` or be clickable by the agent. Covered in Task 2 (`tests/dom-controller.test.ts`).
4. **Invalid tool arguments & unknown tool names:** malformed or missing tool parameters from small models (like `4o-mini`) must return `{ ok: false, errorCode: "INVALID_ARGS" | "UNKNOWN_TOOL", error }` back to the ReAct loop instead of throwing. Covered in Task 3 (`tests/context-and-loop.test.ts`).
5. **Stuck-loop recovery, `maxTurns` cap, and `AbortSignal`:** repeating the exact same failing call injects a recovery nudge; reaching `maxTurns` stops cleanly with `stopReason: "max_turns"`; aborting cancels promptly with `stopReason: "aborted"`. Covered in Task 3 (`tests/context-and-loop.test.ts`).

---

### Task 1: Project Scaffold, Core Types, Prompt Builder, and In-Memory Tools (Map, API, Plan)

**Files:**
- Create: `package.json`
- Create: `tsconfig.json`
- Create: `tsconfig.build.json`
- Create: `vitest.config.ts`
- Create: `vite.config.ts`
- Create: `src/core/types.ts`
- Create: `src/core/prompt.ts`
- Create: `src/tools/map-tools.ts`
- Create: `src/tools/api-tool.ts`
- Create: `src/tools/plan-tool.ts`
- Test: `tests/map-api-plan.test.ts`

**Interfaces:**
- Consumes: none (first task).
- Produces:
  - `src/core/types.ts`:
    - `ToolErrorCode`: `'ELEMENT_DISABLED' | 'ELEMENT_READONLY' | 'ELEMENT_DETACHED' | 'ELEMENT_NOT_FOUND' | 'ELEMENT_OCCLUDED' | 'INVALID_ARGS' | 'UNKNOWN_TOOL' | 'API_ERROR' | 'NAVIGATION_ERROR' | 'ACTION_FAILED' | 'BLOCKED_BY_HOOK'`
    - `DomSnapshot`: `{ url: string; title: string; header: string; content: string; footer: string; hash: string; timestamp: number }`
    - `ToolResult<T = unknown>`: `{ ok: true; result: T; snapshot?: DomSnapshot; changed?: boolean } | { ok: false; errorCode: ToolErrorCode; error: string; snapshot?: DomSnapshot; changed?: boolean }`
    - `PlanStepStatus`: `'pending' | 'in_progress' | 'completed' | 'blocked' | 'skipped'`
    - `PlanStep`: `{ id: string; title: string; status: PlanStepStatus; note?: string }`
    - `AppMapAction`: `{ name: string; description: string; paramsSchema?: Record<string, unknown>; destructive?: boolean }`
    - `AppMapSurface`: `{ name: string; description: string; elements?: string[]; actions?: string[] }`
    - `AppMapPage`: `{ path: string; title: string; description: string; surfaces?: AppMapSurface[]; actions?: string[] }`
    - `AppMap`: `{ appName?: string; pages: AppMapPage[]; actions: AppMapAction[] }`
    - `DomActionOp`: `'click' | 'input' | 'select' | 'scroll' | 'press_key'`
    - `DomActionInput`: `{ op: DomActionOp; index?: number; value?: string; direction?: 'up' | 'down'; pages?: number }`
    - `ToolCall`: `{ id: string; name: string; arguments: Record<string, unknown> }`
    - `ChatMessage`: `{ role: 'system' | 'user' | 'assistant' | 'tool'; content: string; toolCallId?: string; toolName?: string; toolCalls?: ToolCall[] }`
    - `ToolSchema`: `{ name: string; description: string; parameters: Record<string, unknown> }`
    - `LlmResponse`: `{ content: string; toolCalls: ToolCall[]; usage?: { promptTokens?: number; completionTokens?: number; cachedTokens?: number } }`
    - `LlmClient`: `{ complete(input: { messages: ChatMessage[]; tools: ToolSchema[]; parallelToolCalls: boolean; signal?: AbortSignal }): Promise<LlmResponse> }`
    - `BrowserToolName`: `'navigate' | 'inspect_dom' | 'dom_action' | 'highlight'`
    - `ToolTransport`: `{ executeBrowserTool(name: BrowserToolName, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> }`
    - `HarnessEvent`: discriminated union with `run_start`, `turn_start`, `tool_call`, `tool_result`, `plan_updated`, `assistant_message`, `run_complete`
    - `RunResult`: `{ reply: string; stopReason: 'completed' | 'max_turns' | 'aborted'; turns: number; plan: PlanStep[]; messages: ChatMessage[] }`
    - `ApiActionHandler`: `(args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown> | unknown`
  - `src/core/prompt.ts`:
    - `buildStaticSystemPrompt(appMap: AppMap, options?: { customInstructions?: string }): string`
    - `buildTurnContextMessage(state: { plan: PlanStep[]; currentUrl?: string }): string | null`
  - `src/tools/map-tools.ts`:
    - `searchMap(appMap: AppMap, query: string, limit?: number): ToolResult<{ query: string; matches: Array<{ kind: 'page' | 'surface' | 'element' | 'action'; path?: string; name: string; snippet: string }> }>`
    - `inspectPage(appMap: AppMap, path: string): ToolResult<AppMapPage & { resolvedActions: AppMapAction[] }>`
  - `src/tools/api-tool.ts`:
    - `executeApiAction(handlers: Record<string, ApiActionHandler>, action: string, args?: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult>`
  - `src/tools/plan-tool.ts`:
    - `class PlanManager { constructor(initial?: PlanStep[]); getSteps(): PlanStep[]; setSteps(steps: PlanStep[]): ToolResult<{ plan: PlanStep[] }>; isComplete(): boolean }`

- [ ] **Step 1: Scaffold `package.json`, `tsconfig.json`, `tsconfig.build.json`, `vitest.config.ts`, `vite.config.ts`, and install dependencies**

Create `package.json` with:
- `"name": "browser-dom-harness"`, `"version": "0.1.0"`, `"type": "module"`, `"exports"` pointing to `./dist/index.js` and `./dist/index.d.ts`
- Scripts: `"test": "vitest run"`, `"typecheck": "tsc --noEmit"`, `"dev": "vite"`, `"build": "tsc -p tsconfig.build.json && vite build"`
- `dependencies`: `{ "@page-agent/page-controller": "^1.12.4" }`
- `devDependencies`: `typescript`, `vitest`, `happy-dom`, `vite`
Create `tsconfig.json` (`strict: true`, `target: "ES2022"`, `module: "ESNext"`, `moduleResolution: "Bundler"`, `lib: ["ES2022", "DOM", "DOM.Iterable"]`, `noEmit: true`, `include: ["src", "demo", "tests"]`).
Create `tsconfig.build.json` extending `./tsconfig.json` with `noEmit: false`, `declaration: true`, `rootDir: "src"`, `outDir: "dist"`, `include: ["src"]`.
Create `vitest.config.ts` (`environment: "happy-dom"`, `include: ["tests/**/*.test.ts"]`).
Create `vite.config.ts` (`root: "demo"`, `build: { outDir: "../dist-demo", emptyOutDir: true }`).
Run `npm install` in `/Users/shivansh/repos/browser-dom-harness`.

- [ ] **Step 2: Write failing tests in `tests/map-api-plan.test.ts`**

Write tests verifying:
1. `buildStaticSystemPrompt(appMap)` produces identical output across calls (deterministic for prefix caching), includes every page `path` and every action `name` in the compact TOC, and mentions the browser chat agent role, disabled-element recovery, and plan-following instructions.
2. `buildTurnContextMessage({ plan, currentUrl })` returns `null` when both plan is empty and `currentUrl` is absent, and renders each step's `[status] id: title` when populated.
3. `searchMap(appMap, "dark")` matches pages, surfaces, elements, and actions case-insensitively; empty/no-match returns `{ ok: true, result: { query, matches: [] } }`.
4. `inspectPage(appMap, "/settings")` returns the page + its resolved `AppMapAction` objects; unknown path returns `{ ok: false, errorCode: "INVALID_ARGS", error }`.
5. `executeApiAction` runs a registered handler and returns `{ ok: true, result }`; returns `{ ok: false, errorCode: "UNKNOWN_TOOL", error }` for unknown action; catches thrown errors and returns `{ ok: false, errorCode: "API_ERROR", error }`.
6. `PlanManager` clones initial steps defensively, validates step shapes in `setSteps` (rejecting empty `id`/`title` or invalid `status` with `INVALID_ARGS`), updates steps cleanly, and reports `isComplete()` true only when non-empty and every step is `completed` or `skipped`.

- [ ] **Step 3: Run tests to verify they fail**

Run: `npx vitest run tests/map-api-plan.test.ts`
Expected: FAIL (modules do not exist yet).

- [ ] **Step 4: Implement `src/core/types.ts`, `src/core/prompt.ts`, `src/tools/map-tools.ts`, `src/tools/api-tool.ts`, and `src/tools/plan-tool.ts`**

Keep each file focused and strictly typed with zero unused exports.

- [ ] **Step 5: Run tests and typecheck to verify they pass**

Run: `npx vitest run tests/map-api-plan.test.ts && npx tsc --noEmit`
Expected: PASS, pristine output.

- [ ] **Step 6: Commit Task 1**

```bash
git add package.json package-lock.json tsconfig.json tsconfig.build.json vitest.config.ts vite.config.ts src/core/types.ts src/core/prompt.ts src/tools/map-tools.ts src/tools/api-tool.ts src/tools/plan-tool.ts tests/map-api-plan.test.ts
git commit -m "feat: scaffold browser-dom-harness core types, prompt builder, and map/api/plan tools"
```

---

### Task 2: Browser Actionability Guards, `NavigatorController`, and `BrowserDomController`

**Files:**
- Create: `src/browser/actionability.ts`
- Create: `src/browser/navigator-controller.ts`
- Create: `src/browser/dom-controller.ts`
- Test: `tests/actionability.test.ts`
- Test: `tests/dom-controller.test.ts`

**Interfaces:**
- Consumes: `DomSnapshot`, `ToolResult`, `DomActionInput`, `DomActionOp` from `src/core/types.ts`; `PageController` from `@page-agent/page-controller`.
- Produces:
  - `src/browser/actionability.ts`:
    - `isElementDisabled(element: HTMLElement): { disabled: boolean; reason?: string }`
    - `isElementReadOnly(element: HTMLElement): { readOnly: boolean; reason?: string }`
    - `isElementOccluded(element: HTMLElement): { occluded: boolean; blockerDescription?: string }`
    - `describeElement(element: HTMLElement): string`
    - `checkActionability(element: HTMLElement | null | undefined, op: DomActionOp, index?: number): { actionable: true } | { actionable: false; errorCode: ToolErrorCode; error: string }`
  - `src/browser/navigator-controller.ts`:
    - `class NavigatorController { highlight(element: HTMLElement, message: string, options?: { durationMs?: number }): void; clear(): void; dispose(): void }`
    - Every DOM node created by `NavigatorController` MUST carry `data-dom-harness-ignore="true"`.
  - `src/browser/dom-controller.ts`:
    - `export interface BrowserDomControllerOptions { ignoreAttribute?: string; excludeSelectors?: string[]; settleQuietMs?: number; settleMaxMs?: number; navigate?: (path: string) => Promise<void> | void; enableMask?: boolean; viewportExpansion?: number; pageController?: PageControllerLike; navigatorController?: NavigatorController }`
    - `export class BrowserDomController { inspectDom(): Promise<ToolResult<{ url: string; title: string }>>; domAction(input: DomActionInput): Promise<ToolResult<{ op: DomActionOp; message: string }>>; navigate(path: string): Promise<ToolResult<{ path: string; url: string }>>; highlight(index: number, message: string): Promise<ToolResult<{ index: number; message: string }>>; dispose(): void }`

- [ ] **Step 1: Write failing tests in `tests/actionability.test.ts`**

Test every failure class in `happy-dom`:
1. `<button disabled>Save</button>` → `isElementDisabled` true with reason mentioning `disabled`, `checkActionability(btn, "click", 3)` returns `{ actionable: false, errorCode: "ELEMENT_DISABLED", error }`.
2. `<div role="button" aria-disabled="true">Submit</div>` → `ELEMENT_DISABLED`.
3. `<fieldset disabled><button>Save</button></fieldset>` → `ELEMENT_DISABLED` (ancestor disabled fieldset; note `<legend>` inside first legend exception handled cleanly or standard disabled button inside fieldset).
4. `<div inert><button>Save</button></div>` → `ELEMENT_DISABLED`.
5. `<button style="pointer-events: none">Save</button>` → `ELEMENT_DISABLED`.
6. `<input readonly />` and `<input aria-readonly="true" />` → `checkActionability(input, "input", 2)` returns `{ actionable: false, errorCode: "ELEMENT_READONLY", error }`, while `click` on readonly input is allowed.
7. Detached element (`!element.isConnected`) → `ELEMENT_DETACHED`.
8. `null` / `undefined` element → `ELEMENT_NOT_FOUND`.
9. Occluded element (mocking `getBoundingClientRect` to non-zero box and `document.elementFromPoint` returning a covering `<div class="modal-backdrop">` not containing the element) → `ELEMENT_OCCLUDED`.
10. Enabled, connected `<button>Save</button>` → `{ actionable: true }`.

- [ ] **Step 2: Write failing tests in `tests/dom-controller.test.ts`**

Test `BrowserDomController` and `NavigatorController` in `happy-dom` (using real DOM elements and a thin testable `PageControllerLike` or real `PageController` where happy-dom supports layout, plus testing the real `PageController` config wiring):
1. Clicking a disabled `<button disabled>` or `<button aria-disabled="true">` returns `{ ok: false, errorCode: "ELEMENT_DISABLED", error, snapshot }` and NEVER invokes underlying `clickElement` or claims `ok: true`.
2. Clicking an enabled `<button>` invokes the click, waits for DOM settle, returns `{ ok: true, result, snapshot, changed: true }` when DOM updates and `changed: false` when DOM is unchanged.
3. Targeting an out-of-range or unindexed element returns `{ ok: false, errorCode: "ELEMENT_NOT_FOUND", error, snapshot }` without throwing.
4. Elements inside `[data-dom-harness-ignore="true"]` (including a chat widget container and `NavigatorController`'s overlay after `highlight()`) are collected into `interactiveBlacklist` and never indexed or returned as actionable targets.
5. Disabled buttons/inputs are included in `interactiveWhitelist` (when not ignored) so disabled controls appear in snapshots with their `disabled` / `aria-disabled` attributes.
6. `dom_action({ op: "press_key", value: "Escape" })` dispatches `KeyboardEvent` (`keydown` + `keyup`) on the targeted or active element and returns an updated snapshot.
7. `navigate("/settings")` calls custom `navigate` callback (or falls back to `window.history.pushState` + `popstate`), waits for settle, and returns `{ ok: true, result: { path: "/settings", url }, snapshot }`.
8. `highlight(index, "Click here")` invokes `NavigatorController.highlight(element, "Click here")`, renders an overlay element with `data-dom-harness-ignore="true"` containing `"Click here"`, and `dispose()` removes it cleanly.

- [ ] **Step 3: Run tests to verify they fail**

Run: `npx vitest run tests/actionability.test.ts tests/dom-controller.test.ts`
Expected: FAIL (modules do not exist yet).

- [ ] **Step 4: Implement `src/browser/actionability.ts`, `src/browser/navigator-controller.ts`, and `src/browser/dom-controller.ts`**

Implementation notes:
- `BrowserDomController` builds a `PageController` with `interactiveBlacklist` dynamically excluding all `[data-dom-harness-ignore]` (and `excludeSelectors`) descendants, `interactiveWhitelist` dynamically including disabled interactive elements (`button[disabled], input[disabled], select[disabled], textarea[disabled], [aria-disabled="true"]`) that are NOT inside an ignored container, and `includeAttributes` including `['id', 'title', 'type', 'name', 'role', 'aria-label', 'aria-checked', 'aria-expanded', 'aria-selected', 'aria-disabled', 'aria-readonly', 'disabled', 'readonly', 'placeholder', 'value', 'href']`.
- To resolve an `HTMLElement` by index for pre-action checks and `highlight`, `BrowserDomController` reads the element via a clean resolver helper (supporting injected `PageControllerLike.getElementByIndex` for tests and `@page-agent/page-controller`'s internal `selectorMap` / `getElementByIndex` in live browser mode).
- `waitForDomSettle(quietMs, maxMs)` uses `MutationObserver` on `document.body` with a debounce timer and hard ceiling (`maxMs`), resolving immediately if `quietMs <= 0` or `document.body` is unavailable.
- Hash function: fast deterministic FNV-1a 32-bit hash over `url + "\n" + content` so `changed = nextHash !== prevHash`.

- [ ] **Step 5: Run tests and typecheck to verify they pass**

Run: `npx vitest run tests/actionability.test.ts tests/dom-controller.test.ts && npx tsc --noEmit`
Expected: PASS, pristine output.

- [ ] **Step 6: Commit Task 2**

```bash
git add src/browser/actionability.ts src/browser/navigator-controller.ts src/browser/dom-controller.ts tests/actionability.test.ts tests/dom-controller.test.ts
git commit -m "feat: add browser actionability guards, NavigatorController, and BrowserDomController"
```

---

### Task 3: Unified ReAct Loop, Tool Registry, Transport Bridge, and OpenAI Client

**Files:**
- Create: `src/core/context.ts`
- Create: `src/core/loop.ts`
- Create: `src/tools/browser-tools.ts`
- Create: `src/tools/registry.ts`
- Create: `src/transport/bridge.ts`
- Create: `src/llm/openai-client.ts`
- Create: `src/index.ts`
- Test: `tests/context-and-loop.test.ts`
- Test: `tests/transport-and-llm.test.ts`

**Interfaces:**
- Consumes:
  - All types from `src/core/types.ts`
  - `buildStaticSystemPrompt`, `buildTurnContextMessage` from `src/core/prompt.ts`
  - `searchMap`, `inspectPage` from `src/tools/map-tools.ts`
  - `executeApiAction` from `src/tools/api-tool.ts`
  - `PlanManager` from `src/tools/plan-tool.ts`
  - `BrowserDomController` from `src/browser/dom-controller.ts`
- Produces:
  - `src/core/context.ts`:
    - `pruneStaleSnapshots(messages: ChatMessage[]): ChatMessage[]` — keeps the latest tool message containing a `snapshot` intact, collapses older tool messages' `snapshot.content` to `"[previous DOM snapshot omitted — use latest snapshot]"` without mutating input messages or the static system prompt.
    - `detectStuckLoop(history: Array<{ name: string; argsKey: string; ok: boolean; changed?: boolean }>, next: { name: string; argsKey: string }): string | null` — returns a concise recovery nudge when the last 2 consecutive calls had identical `name + argsKey` and either `!ok` or `changed === false`.
  - `src/tools/browser-tools.ts`:
    - `executeBrowserToolValidated(transport: ToolTransport, name: BrowserToolName, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult>` — validates args (`navigate` requires string `path`; `dom_action` requires valid `op`, numeric `index` for `click`/`input`/`select`, string `value` for `input`/`select`/`press_key`; `highlight` requires numeric `index` and string `message`) and delegates to `transport`.
  - `src/tools/registry.ts`:
    - `export interface ToolRegistryOptions { appMap: AppMap; apiHandlers?: Record<string, ApiActionHandler>; transport: ToolTransport; planManager: PlanManager }`
    - `export interface ToolRegistry { schemas: ToolSchema[]; execute(call: ToolCall, signal?: AbortSignal): Promise<ToolResult> }`
    - `createToolRegistry(options: ToolRegistryOptions): ToolRegistry` — registers exactly the unified tools: `search_map`, `inspect_page`, `call_api`, `navigate`, `inspect_dom`, `dom_action`, `highlight`, `update_plan`.
  - `src/core/loop.ts`:
    - `export type BeforeToolCallHook = (call: ToolCall) => Promise<{ allow: true } | { allow: false; reason: string }> | { allow: true } | { allow: false; reason: string }`
    - `export interface HarnessConfig { llm: LlmClient; appMap: AppMap; transport: ToolTransport; apiHandlers?: Record<string, ApiActionHandler>; maxTurns?: number; parallelToolCalls?: boolean; customInstructions?: string; beforeToolCall?: BeforeToolCallHook; transformContext?: (messages: ChatMessage[]) => ChatMessage[]; pruneSnapshots?: boolean }`
    - `export class BrowserDomHarness { constructor(config: HarnessConfig); subscribe(listener: (event: HarnessEvent) => void): () => void; getPlan(): PlanStep[]; run(userMessage: string, options?: { plan?: PlanStep[]; currentUrl?: string; history?: ChatMessage[]; signal?: AbortSignal }): Promise<RunResult> }`
  - `src/transport/bridge.ts`:
    - `export class LocalToolTransport implements ToolTransport { constructor(controller: BrowserDomController) }`
    - `export interface BrowserToolRequest { requestId: string; name: BrowserToolName; args: Record<string, unknown> }`
    - `export interface BrowserToolResponse { requestId: string; result: ToolResult }`
    - `export class RemoteToolBridge implements ToolTransport { constructor(send: (req: BrowserToolRequest) => void, timeoutMs?: number); resolveResponse(res: BrowserToolResponse): void; rejectAll(reason: string): void }`
    - `createBrowserToolReceiver(controller: BrowserDomController, sendResponse: (res: BrowserToolResponse) => void): (req: BrowserToolRequest) => Promise<void>`
  - `src/llm/openai-client.ts`:
    - `export interface OpenAiClientConfig { baseURL: string; apiKey: string; model: string; fetchImpl?: typeof fetch; headers?: Record<string, string> }`
    - `export class OpenAiCompatibleClient implements LlmClient`
  - `src/index.ts`: Clean barrel re-exporting public types, classes, and helpers.

- [ ] **Step 1: Write failing tests in `tests/context-and-loop.test.ts`**

Test all core ReAct behaviors using deterministic mock `LlmClient` and `ToolTransport`:
1. **Dark mode trace (exact user scenario):**
   - Turn 1: agent calls `inspect_dom()` → gets snapshot with `[10]<button id="user-profile-button">Profile />`.
   - Turn 2: agent calls `dom_action({ op: "click", index: 10 })` → gets updated snapshot with `[12]<button role="switch" aria-checked="false">Dark />`.
   - Turn 3: agent calls `dom_action({ op: "click", index: 12 })` → gets updated snapshot with `[12]<button role="switch" aria-checked="true">Dark />`.
   - Turn 4: agent replies `"Switched to dark mode."` → `stopReason: "completed"`, `turns: 4`.
2. **Disabled button failure & recovery:**
   - Agent clicks `[7]` Save → transport returns `{ ok: false, errorCode: "ELEMENT_DISABLED", error: "Cannot click element [7]: disabled", snapshot }` → loop passes exact failure JSON to LLM → next turn agent fills `[3]` email and clicks `[7]` again → succeeds!
3. **Plan following (both caller-supplied and agent-created):**
   - Caller passes initial `plan: [{ id: "1", title: "Open settings", status: "pending" }, { id: "2", title: "Enable dark mode", status: "pending" }]`.
   - Verify turn context message includes the current plan on each turn without mutating the static system prompt.
   - Verify `update_plan` updates statuses, emits `plan_updated` events, and `RunResult.plan` reflects completed steps.
4. **Invalid args & unknown tool:**
   - LLM calls `dom_action({ op: "click" })` (missing `index`) → returns `{ ok: false, errorCode: "INVALID_ARGS" }`.
   - LLM calls `nonexistent_tool({})` → returns `{ ok: false, errorCode: "UNKNOWN_TOOL" }`.
5. **Stuck-loop nudge:**
   - LLM repeats `dom_action({ op: "click", index: 7 })` twice with `ELEMENT_DISABLED` → third identical attempt appends a clear recovery nudge inside the tool result so small models pivot.
6. **`beforeToolCall` safety gate:**
   - Hook rejects `call_api("delete_account")` with `{ allow: false, reason: "User cancelled destructive action" }` → tool handler is NOT called, agent receives `{ ok: false, errorCode: "BLOCKED_BY_HOOK", error }`.
7. **Snapshot pruning (`pruneStaleSnapshots`):**
   - Older tool messages have their `snapshot.content` collapsed while the latest snapshot and the static system prompt remain untouched.
8. **`maxTurns` cap and `AbortSignal`:**
   - Loop stops cleanly at `maxTurns: 3` with `stopReason: "max_turns"`.
   - Pre-aborted or mid-run aborted `AbortSignal` stops cleanly with `stopReason: "aborted"`.

- [ ] **Step 2: Write failing tests in `tests/transport-and-llm.test.ts`**

Test:
1. `LocalToolTransport` forwards `navigate`, `inspect_dom`, `dom_action`, `highlight` to `BrowserDomController`.
2. `RemoteToolBridge` + `createBrowserToolReceiver` round-trips a `dom_action` call across an async message channel (simulating server brain ↔ browser widget) and propagates both success and `ELEMENT_DISABLED` failures cleanly; also handles timeout via `timeoutMs`.
3. `OpenAiCompatibleClient` sends `parallel_tool_calls: false`, maps tool schemas + tool result messages to OpenAI wire format, parses JSON tool call arguments (and gracefully handles malformed JSON arguments without throwing), and reports HTTP errors clearly.

- [ ] **Step 3: Run tests to verify they fail**

Run: `npx vitest run tests/context-and-loop.test.ts tests/transport-and-llm.test.ts`
Expected: FAIL (modules do not exist yet).

- [ ] **Step 4: Implement `src/core/context.ts`, `src/tools/browser-tools.ts`, `src/tools/registry.ts`, `src/core/loop.ts`, `src/transport/bridge.ts`, `src/llm/openai-client.ts`, and `src/index.ts`**

Keep `src/core/loop.ts` clean, readable, and Pi-minimal (~180–230 lines). Ensure static system prompt is message `[0]` and never mutated; dynamic turn context (plan + URL) is kept separate; every tool execution is wrapped in try/catch so no unexpected exception crashes the loop.

- [ ] **Step 5: Run all tests and typecheck to verify they pass**

Run: `npx vitest run && npx tsc --noEmit`
Expected: PASS, pristine output.

- [ ] **Step 6: Commit Task 3**

```bash
git add src/core/context.ts src/core/loop.ts src/tools/browser-tools.ts src/tools/registry.ts src/transport/bridge.ts src/llm/openai-client.ts src/index.ts tests/context-and-loop.test.ts tests/transport-and-llm.test.ts
git commit -m "feat: add unified ReAct loop, tool registry, transport bridge, and OpenAI client"
```

---

### Task 4: Interactive Browser Chat Agent Demo Playground and `README.md`

**Files:**
- Create: `demo/index.html`
- Create: `demo/styles.css`
- Create: `demo/app-map.ts`
- Create: `demo/scripted-llm.ts`
- Create: `demo/main.ts`
- Create: `README.md`
- Test: `tests/demo-scripted-e2e.test.ts`

**Interfaces:**
- Consumes: `BrowserDomHarness`, `BrowserDomController`, `LocalToolTransport`, `OpenAiCompatibleClient`, `AppMap`, `LlmClient`, `PlanStep` from `../src/index.ts`.
- Produces:
  - `demo/app-map.ts`: `DEMO_APP_MAP: AppMap` and `createDemoApiHandlers()` (e.g., `get_billing_summary`, `create_invite`).
  - `demo/scripted-llm.ts`: `createScriptedDemoLlm(): LlmClient` supporting three deterministic showcase prompts without requiring an API key:
    1. `"switch to dark mode"` (executes the exact 3-step Profile → Dark toggle trace on live DOM)
    2. `"submit the account form"` (creates a plan via `update_plan`, attempts clicking the disabled Save button, receives `ELEMENT_DISABLED`, fills the required email input, retries Save, succeeds!)
    3. `"where is the dark mode toggle?"` (opens profile menu and calls `highlight(index, ...)` via `NavigatorController`)
  - `demo/index.html`, `demo/styles.css`, `demo/main.ts`: In-page chat widget (`data-dom-harness-ignore="true"`) with Live OpenAI / Scripted Demo toggle, live plan checklist UI, event trace log, mock SPA routes (`/dashboard`, `/account`, `/billing`), Profile dropdown with Dark Mode switch, and Account form whose Save button is disabled until email is valid.
  - `README.md`: Explicitly states in the opening sentence that `browser-dom-harness` is for a **chat agent in the browser**, documents the Pi-inspired architecture, the unified tools, disabled-element failure guarantees, plan-following, server↔browser bridge usage, `gpt-4o-mini` reliability notes, and quickstart commands.

- [ ] **Step 1: Write failing end-to-end test in `tests/demo-scripted-e2e.test.ts`**

Render the mock app DOM in `happy-dom`, wire `BrowserDomController` + `LocalToolTransport` + `BrowserDomHarness` + `createScriptedDemoLlm()` + `DEMO_APP_MAP`, and verify:
1. Running `"switch to dark mode"` opens the profile menu, clicks the Dark toggle (`aria-checked="true"`), and finishes with `stopReason: "completed"`.
2. Running `"submit the account form"` creates a multi-step plan, attempts clicking the initially disabled Save button (observing `ELEMENT_DISABLED` in `tool_result` events), fills the required email field (which enables Save), clicks Save again, completes all plan steps, and succeeds!

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/demo-scripted-e2e.test.ts`
Expected: FAIL (demo modules do not exist yet).

- [ ] **Step 3: Implement `demo/app-map.ts`, `demo/scripted-llm.ts`, `demo/index.html`, `demo/styles.css`, `demo/main.ts`, and `README.md`**

Ensure the chat widget container in `demo/index.html` has `data-dom-harness-ignore="true"` so `BrowserDomController` never indexes it.

- [ ] **Step 4: Run full test suite, typecheck, and build (library + demo)**

Run: `npx vitest run && npx tsc --noEmit && npm run build`
Expected: All tests pass with pristine output, zero TS errors, `dist/` and `dist-demo/` build cleanly.

- [ ] **Step 5: Commit Task 4**

```bash
git add demo/ README.md tests/demo-scripted-e2e.test.ts
git commit -m "feat: add interactive browser chat demo playground, scripted e2e test, and README"
```
