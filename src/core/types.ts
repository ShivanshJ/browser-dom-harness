export type ToolErrorCode =
  | 'ELEMENT_DISABLED'
  | 'ELEMENT_READONLY'
  | 'ELEMENT_DETACHED'
  | 'ELEMENT_NOT_FOUND'
  | 'ELEMENT_OCCLUDED'
  | 'STALE_SNAPSHOT'
  | 'LOOP_DETECTED'
  | 'INVALID_ARGS'
  | 'UNKNOWN_TOOL'
  | 'API_ERROR'
  | 'NAVIGATION_ERROR'
  | 'ACTION_FAILED'
  | 'BLOCKED_BY_HOOK';

export interface DomSnapshot {
  url: string;
  title: string;
  header: string;
  content: string;
  footer: string;
  hash: string;
  timestamp: number;
}

export type ToolResult<T = unknown> =
  | {
      ok: true;
      result: T;
      snapshot?: DomSnapshot;
      changed?: boolean;
    }
  | {
      ok: false;
      errorCode: ToolErrorCode;
      error: string;
      snapshot?: DomSnapshot;
      changed?: boolean;
    };

export type PlanStepStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'blocked'
  | 'skipped';

export interface PlanStep {
  id: string;
  title: string;
  status: PlanStepStatus;
  note?: string;
}

/** Stable description of an element that survives re-indexing, used to replay cached actions. */
export interface ElementLocator {
  role: string;
  name: string;
  id?: string;
  testId?: string;
}

/** Identity and post-action state of the element a dom_action touched. */
export interface ActedElement extends ElementLocator {
  state: Record<string, string>;
}

export type DomActionOp =
  | 'click'
  | 'right_click'
  | 'drag_and_drop'
  | 'input'
  | 'select'
  | 'scroll'
  | 'press_key'
  | 'hover'
  | 'wait';

export interface DomActionInput {
  op: DomActionOp;
  index?: number;
  /** Destination element index for op="drag_and_drop". */
  targetIndex?: number;
  /** Replay only: find the element by locator instead of index. */
  locator?: ElementLocator;
  /** Replay only: skip the action when the element already has all of these state values. */
  expectedState?: Record<string, string>;
  value?: string;
  direction?: 'up' | 'down' | 'left' | 'right';
  pages?: number;
  ms?: number;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCallId?: string;
  toolName?: string;
  toolCalls?: ToolCall[];
}

export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LlmResponse {
  content: string;
  toolCalls: ToolCall[];
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    cachedTokens?: number;
  };
}

export interface LlmClient {
  complete(input: {
    messages: ChatMessage[];
    tools: ToolSchema[];
    parallelToolCalls: boolean;
    signal?: AbortSignal;
  }): Promise<LlmResponse>;
}

export interface QueryTableInput {
  index?: number;
  where?: Record<string, string>;
  match?: 'exact' | 'contains';
  groupBy?: string;
  limit?: number;
}

export interface QueryTableResult {
  columns: string[];
  scannedRows: number;
  matchedRows: number;
  virtualized: boolean;
  partial: boolean;
  partialReason?: string;
  groups?: Record<string, number>;
  sample: Record<string, string>[];
}

export interface FilterViewInput {
  keepIndices?: number[];
  keepTexts?: string[];
  reset?: boolean;
}

export interface FilterViewResult {
  keptCount: number;
  hiddenCount: number;
  totalItems: number;
  restoredCount?: number;
  message: string;
}

export type BrowserToolName =
  | 'navigate'
  | 'get_current_page'
  | 'get_full_page'
  | 'query_table'
  | 'filter_view'
  | 'dom_action'
  | 'highlight';

export interface ToolTransport {
  executeBrowserTool(
    name: BrowserToolName,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolResult>;
}

export interface RunResult {
  reply: string;
  stopReason: 'completed' | 'max_turns' | 'aborted';
  turns: number;
  /** True when the run was answered entirely by replaying a cached action sequence. */
  cacheHit?: boolean;
  plan: PlanStep[];
  messages: ChatMessage[];
}

export type HarnessEvent =
  | { type: 'run_start'; userMessage: string; plan: PlanStep[] }
  | { type: 'turn_start'; turn: number }
  | {
      /** Exactly what is sent to the LLM this turn, after pruning and transformContext. */
      type: 'llm_request';
      turn: number;
      messages: ChatMessage[];
      tools: ToolSchema[];
    }
  | { type: 'tool_call'; turn: number; call: ToolCall }
  | { type: 'tool_result'; turn: number; call: ToolCall; result: ToolResult }
  | { type: 'plan_updated'; turn: number; plan: PlanStep[] }
  | {
      type: 'assistant_message';
      turn: number;
      content: string;
      toolCalls: ToolCall[];
      usage?: LlmResponse['usage'];
    }
  | {
      type: 'cache';
      status: 'hit' | 'miss' | 'stored';
      key: string;
      steps: number;
      reason?: string;
    }
  | { type: 'run_complete'; result: RunResult };

export type ApiActionHandler = (
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<unknown> | unknown;
