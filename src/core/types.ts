export type ToolErrorCode =
  | 'ELEMENT_DISABLED'
  | 'ELEMENT_READONLY'
  | 'ELEMENT_DETACHED'
  | 'ELEMENT_NOT_FOUND'
  | 'ELEMENT_OCCLUDED'
  | 'ELEMENT_MISMATCH'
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

export interface AppMapAction {
  name: string;
  description: string;
  paramsSchema?: Record<string, unknown>;
  destructive?: boolean;
}

export interface AppMapSurface {
  name: string;
  description: string;
  elements?: string[];
  actions?: string[];
}

export interface AppMapPage {
  path: string;
  title: string;
  description: string;
  surfaces?: AppMapSurface[];
  actions?: string[];
}

export interface AppMap {
  appName?: string;
  pages: AppMapPage[];
  actions: AppMapAction[];
}

export type DomActionOp = 'click' | 'input' | 'select' | 'scroll' | 'press_key';

export interface DomActionInput {
  op: DomActionOp;
  index?: number;
  /** Visible text of the intended element; verified against the indexed element before acting. */
  target?: string;
  value?: string;
  direction?: 'up' | 'down';
  pages?: number;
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

export type BrowserToolName = 'navigate' | 'inspect_dom' | 'dom_action' | 'highlight';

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
  | { type: 'run_complete'; result: RunResult };

export type ApiActionHandler = (
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<unknown> | unknown;
