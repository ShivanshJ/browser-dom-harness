/**
 * Action caching, borrowed from Stagehand: once a goal succeeds on a page, remember the steps as
 * element locators (role + name, not indices) and replay them next time without calling the LLM.
 * Each step also stores the target's end state, so replay skips steps that are already satisfied
 * (no flipping a toggle back off). If any step fails, the entry is dropped and the LLM takes over.
 */
import type { ActedElement, ElementLocator, ToolCall, ToolResult } from './types.js';

export interface CachedStep {
  tool: 'dom_action' | 'navigate';
  args: Record<string, unknown>;
  locator?: ElementLocator;
  expectedState?: Record<string, string>;
}

export interface CachedRun {
  steps: CachedStep[];
  reply: string;
  createdAt: number;
}

export interface ActionCacheStore {
  get(key: string): CachedRun | undefined | Promise<CachedRun | undefined>;
  set(key: string, run: CachedRun): void | Promise<void>;
  delete(key: string): void | Promise<void>;
}

export interface ActionCacheConfig {
  store: ActionCacheStore;
  /** Builds the cache key; return null to skip caching for this message. Defaults to normalized goal + URL path. */
  key?: (userMessage: string, currentUrl?: string) => string | null;
}

export class MemoryActionCache implements ActionCacheStore {
  private readonly entries = new Map<string, CachedRun>();
  get(key: string): CachedRun | undefined {
    return this.entries.get(key);
  }
  set(key: string, run: CachedRun): void {
    this.entries.set(key, run);
  }
  delete(key: string): void {
    this.entries.delete(key);
  }
}

/**
 * Browser store. Wraps every access in try/catch because storage can be blocked or full.
 */
export class LocalStorageActionCache implements ActionCacheStore {
  constructor(private readonly prefix = 'dom-harness:cache:') {}
  get(key: string): CachedRun | undefined {
    try {
      const raw = globalThis.localStorage?.getItem(this.prefix + key);
      return raw ? (JSON.parse(raw) as CachedRun) : undefined;
    } catch {
      return undefined;
    }
  }
  set(key: string, run: CachedRun): void {
    try {
      globalThis.localStorage?.setItem(this.prefix + key, JSON.stringify(run));
    } catch {
      // Caching is best-effort.
    }
  }
  delete(key: string): void {
    try {
      globalThis.localStorage?.removeItem(this.prefix + key);
    } catch {
      // Caching is best-effort.
    }
  }
}

function urlRouteKey(currentUrl?: string): string {
  if (!currentUrl) return '';
  try {
    const parsed = new URL(currentUrl, 'http://local');
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return currentUrl;
  }
}

export function defaultCacheKey(userMessage: string, currentUrl?: string): string | null {
  const goal = userMessage
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s.+\-/]/gu, ' ')
    .replace(/[.+\-/]+(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return goal ? `${urlRouteKey(currentUrl)}|${goal}` : null;
}

export interface ExecutedCall {
  call: ToolCall;
  result: ToolResult;
}

const READ_ONLY_TOOLS = new Set([
  'get_current_page',
  'get_full_page',
  'query_table',
  'highlight',
  'update_plan',
]);
const NON_CACHEABLE_ERRORS = new Set(['LOOP_DETECTED', 'BLOCKED_BY_HOOK']);
const ACTION_TOOLS = new Set(['dom_action', 'navigate']);

/**
 * Turns a successful run into replayable steps. Returns null when the run cannot be faithfully
 * replayed (read-only runs, API/custom/filter_view tools, drag_and_drop, targeted press_key,
 * redacted password inputs, tripped guards, or unrecovered action failures).
 */
export function buildCachedSteps(executed: readonly ExecutedCall[]): CachedStep[] | null {
  if (
    executed.some(
      ({ call }) => !ACTION_TOOLS.has(call.name) && !READ_ONLY_TOOLS.has(call.name),
    )
  ) {
    return null;
  }
  if (executed.some(({ result }) => !result.ok && NON_CACHEABLE_ERRORS.has(result.errorCode))) {
    return null;
  }

  let lastActionIndex = -1;
  let lastProgressIndex = -1;
  for (let i = 0; i < executed.length; i++) {
    const { call, result } = executed[i];
    if (!ACTION_TOOLS.has(call.name)) continue;
    lastActionIndex = i;
    if (result.ok && result.changed !== false) {
      lastProgressIndex = i;
    }
  }
  if (lastActionIndex === -1 || lastProgressIndex === -1) return null;
  // Refuse to cache runs where any action failed after the last successful progress step.
  for (let i = lastProgressIndex + 1; i <= lastActionIndex; i++) {
    const { call, result } = executed[i];
    if (ACTION_TOOLS.has(call.name) && !result.ok) {
      return null;
    }
  }

  const steps: CachedStep[] = [];
  for (const { call, result } of executed) {
    if (!result.ok || result.changed === false) continue;
    if (call.name === 'navigate') {
      steps.push({ tool: 'navigate', args: { path: call.arguments.path } });
      continue;
    }
    if (call.name !== 'dom_action') continue;

    const { index, ...args } = call.arguments;
    if (args.op === 'drag_and_drop') {
      return null;
    }
    const element = (result.result as { element?: ActedElement } | undefined)?.element;
    // Never cache sensitive/redacted password inputs.
    if (args.op === 'input' && element?.state?.value === '••••') {
      return null;
    }
    if (element) {
      const { state, ...locator } = element;
      steps.push({ tool: 'dom_action', args, locator, expectedState: state });
    } else if (args.op === 'scroll' || args.op === 'wait') {
      steps.push({ tool: 'dom_action', args });
    } else if (args.op === 'press_key') {
      // Targeted press_key depends on a specific element index and cannot replay safely without a locator.
      if (index !== undefined) return null;
      steps.push({ tool: 'dom_action', args });
    } else {
      return null;
    }
  }
  return steps.some((step) => step.tool === 'dom_action') ? steps : null;
}

export function toReplayCall(step: CachedStep, index: number): ToolCall {
  return {
    id: `cache-${index}`,
    name: step.tool,
    arguments: {
      ...step.args,
      ...(step.locator ? { locator: step.locator } : {}),
      ...(step.expectedState ? { expectedState: step.expectedState } : {}),
    },
  };
}
