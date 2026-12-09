# `browser-dom-harness` Design Specification

## 1. Intent & Why

`browser-dom-harness` is a lightweight, Pi-inspired TypeScript agent harness for a **chat agent running inside a web browser**. It combines three capabilities inside one unified, bounded ReAct loop:

1. **In-memory App Map lookup (`<1ms`)** — static compact TOC in the system prompt for >95% prefix caching, plus on-demand `search_map` and `inspect_page`.
2. **Direct API execution (`call_api`)** — execute app actions 5 pages deep without navigating, returning real payloads or errors so the agent can chain or recover.
3. **Live in-page DOM observation & control (`@page-agent/page-controller`)** — observe the rendered DOM, navigate, click/input/select/scroll/press keys, and spotlight elements via `NavigatorController` without Playwright, CDP, or screenshots.

Crucially, the harness fixes two core failure modes of naive browser agents (especially with smaller models like `gpt-4o-mini`):
- **Actionability truth:** Clicking a disabled button (`disabled`, `aria-disabled="true"`, `fieldset:disabled`, `inert`, `pointer-events: none`), typing into a readonly field, targeting a detached/missing index, or clicking an occluded control MUST return `{ ok: false, errorCode, error, snapshot }` so the agent knows it failed and can recover.
- **Explicit plan-following:** The harness supports both caller-supplied plans and agent-created/updated plans (`update_plan`), keeping live step status visible on every turn and emitting plan progress events to the chat UI.

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- Minimal runtime dependencies: **only `@page-agent/page-controller`** as a production dependency.
- Pi-inspired architecture: tiny readable loop, event stream via `subscribe()`, `beforeToolCall` confirmation/safety hook, `transformContext` snapshot pruning, `parallel_tool_calls: false`.
- Transport-agnostic tool execution (`LocalToolTransport` for 100% in-browser execution + `RemoteToolBridge` for server-brain ↔ browser-widget split execution).
- Self-excluding chat widget and spotlight overlay (`data-dom-harness-ignore`) so the agent never interacts with its own UI.
- Interactive Vite browser playground (`demo/`) with both OpenAI-compatible live mode and deterministic scripted mode (dark mode toggle, disabled-button recovery, multi-step plan).
- `README.md` explicitly states that `browser-dom-harness` is for a chat agent in the browser.

### Non-Goals
- External browser automation (Playwright, Puppeteer, Selenium, CDP).
- Vision/screenshot-based GUI control.
- Heavy multi-agent orchestration or UI component frameworks.

### Anti-Goals
- Silently returning `{ ok: true }` when clicking a disabled or non-actionable control.
- Bloat or opaque framework abstractions that hide the act–observe loop.
- Mutating the static system prompt per turn (which breaks LLM prompt prefix caching).

## 3. Architecture & Chosen Approach

**Chosen Approach:** Transport-Agnostic Core + In-Page Browser Runtime (Approach A).

We rejected a pure single-runtime in-browser monolith (Approach B) because real chat widgets often run the LLM + App Map on the server (`<1ms` map lookup, secret API keys) while executing DOM tools in the browser tab. A tiny `ToolTransport` interface adds ~80 lines while supporting both pure in-browser and server↔browser deployments cleanly.

### Core Modules
1. **`src/core/`**
   - `types.ts`: Shared contracts (`Message`, `ToolCall`, `ToolResult`, `ToolErrorCode`, `PlanStep`, `AppMap`, `DomSnapshot`, `HarnessEvent`, `LlmClient`, `ToolTransport`).
   - `prompt.ts`: `buildStaticSystemPrompt(appMap, customInstructions?)` generates a deterministic static prompt containing a compact TOC of page paths and API action names. `buildTurnContextMessage(plan, currentUrl)` formats dynamic state appended as a user/turn observation so the static prefix stays immutable.
   - `context.ts`: `pruneStaleSnapshots(messages)` collapses older DOM snapshots while keeping the latest full snapshot and action/error history. `detectStuckLoop(history, nextCall)` detects repeated identical failing calls.
   - `loop.ts`: `BrowserDomHarness` implements the unified bounded ReAct loop (default `maxTurns = 8`, `parallel_tool_calls: false`), event subscriptions, `beforeToolCall` hook, `transformContext` hook, plan state management, stuck-loop nudge injection, and `AbortSignal` support.
2. **`src/tools/`**
   - `map-tools.ts`: `search_map(query)` and `inspect_page(path)` over an in-memory `AppMap`.
   - `api-tool.ts`: `call_api(action, args)` invoking registered handlers with structured `{ ok, result }` / `{ ok: false, errorCode, error }`.
   - `plan-tool.ts`: `PlanManager` + `update_plan(steps)` allowing the agent to create, update, complete, or block plan steps.
   - `browser-tools.ts`: `navigate(path)`, `inspect_dom()`, `dom_action(op, index?, value?)`, `highlight(index, message)` delegating through `ToolTransport`.
   - `registry.ts`: Unified tool definitions (JSON Schema) + runtime argument validation returning structured `INVALID_ARGS` / `UNKNOWN_TOOL` errors instead of throwing.
3. **`src/browser/`**
   - `actionability.ts`: Pure DOM actionability checks (`isElementDisabled`, `isElementReadOnly`, `isElementOccluded`, `checkActionability`) covering `disabled`, `aria-disabled="true"`, ancestor `fieldset:disabled`, `[inert]`, computed `pointer-events: none`, `readOnly`, `aria-readonly="true"`, detached nodes, and occlusion.
   - `navigator-controller.ts`: Lightweight `NavigatorController` spotlight overlay + floating message tooltip (tagged `data-dom-harness-ignore="true"`).
   - `dom-controller.ts`: `BrowserDomController` wrapping `@page-agent/page-controller` (`^1.12.4`):
     - Excludes `[data-dom-harness-ignore]` and user-supplied `excludeSelectors` via `interactiveBlacklist`.
     - Keeps disabled interactive elements visible in snapshots via `interactiveWhitelist` + `includeAttributes` (`disabled`, `aria-disabled`, `aria-checked`, `aria-expanded`, `aria-selected`, `role`, `type`, `placeholder`, `name`, `value`, `href`, `title`) so the LLM sees them and can reason about them.
     - Runs pre-action `checkActionability` before `click` / `input` / `select` and returns `{ ok: false, errorCode, error, snapshot }` on failure.
     - Supports `click`, `input`, `select`, `scroll`, and `press_key` (`Enter`, `Escape`, `Tab`, etc.).
     - Waits for DOM settle (`MutationObserver` debounce, default 120ms quiet window, 600ms cap; configurable to 0ms in unit tests) before re-snapshotting.
     - Computes a lightweight snapshot hash to report `changed: boolean`.
4. **`src/transport/bridge.ts`**
   - `LocalToolTransport`: direct in-process dispatch for 100% in-browser mode.
   - `RemoteToolBridge`: pairs a server-side `ToolTransport` dispatcher with a browser-side `handleToolRequest(req)` executor over any async channel (SSE/WebSocket/HTTP/postMessage).
5. **`src/llm/openai-client.ts`**
   - Zero-dependency OpenAI-compatible `fetch` client enforcing `parallel_tool_calls: false` by default, supporting custom `baseURL`, `apiKey`, `model`, and `AbortSignal`.
6. **`demo/`**
   - Interactive Vite playground with a mock SaaS app (Profile menu → Dark Mode toggle, Account form with a disabled Save button until required fields are filled, SPA routes) + floating in-page chat widget (`data-dom-harness-ignore="true"`) + live plan tracker + scripted & live OpenAI modes.

## 4. Constraints
- Repo name & package name: `browser-dom-harness` (folder `/Users/shivansh/repos/browser-dom-harness`).
- Runtime dependencies: `@page-agent/page-controller` only.
- TypeScript strict mode (`strict: true`), ESM (`"type": "module"`).
- Default `maxTurns`: `8`.
- Default `parallel_tool_calls`: `false`.
- README must explicitly state: `browser-dom-harness` is for a chat agent in the browser.
