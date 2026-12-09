import {
  canonicalizeArgs,
  detectLoopBlock,
  detectStuckLoop,
  pruneStaleSnapshots,
  type ToolCallOutcome,
} from './context.js';
import { buildStaticSystemPrompt, buildTurnContextMessage } from './prompt.js';
import type {
  ApiActionHandler,
  AppMap,
  ChatMessage,
  HarnessEvent,
  LlmClient,
  LlmResponse,
  PlanStep,
  RunResult,
  ToolCall,
  ToolResult,
  ToolTransport,
} from './types.js';
import { PlanManager } from '../tools/plan-tool.js';
import { createToolRegistry, type ToolRegistry } from '../tools/registry.js';

const DEFAULT_MAX_TURNS = 8;

export type BeforeToolCallHook = (
  call: ToolCall,
) =>
  | Promise<{ allow: true } | { allow: false; reason: string }>
  | { allow: true }
  | { allow: false; reason: string };

export interface HarnessConfig {
  llm: LlmClient;
  appMap: AppMap;
  transport: ToolTransport;
  apiHandlers?: Record<string, ApiActionHandler>;
  maxTurns?: number;
  parallelToolCalls?: boolean;
  customInstructions?: string;
  beforeToolCall?: BeforeToolCallHook;
  transformContext?: (messages: ChatMessage[]) => ChatMessage[];
  pruneSnapshots?: boolean;
}

interface RunSession {
  registry: ToolRegistry;
  systemMessage: ChatMessage;
  conversation: ChatMessage[];
  toolHistory: ToolCallOutcome[];
  currentUrl?: string;
  signal?: AbortSignal;
  turns: number;
  lastReply: string;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function buildInitialConversation(
  userMessage: string,
  history?: ChatMessage[],
): ChatMessage[] {
  const prior = (history ?? [])
    .filter((msg, idx) => !(idx === 0 && msg.role === 'system'))
    .map((msg) =>
      msg.toolCalls
        ? {
            ...msg,
            toolCalls: msg.toolCalls.map((tc) => ({
              ...tc,
              arguments: { ...tc.arguments },
            })),
          }
        : { ...msg },
    );
  return [...prior, { role: 'user', content: userMessage }];
}

function applyStuckNudge(
  result: ToolResult,
  nudge: string | null,
): { eventResult: ToolResult; messagePayload: Record<string, unknown> } {
  if (!nudge || (result.ok && result.changed !== false)) {
    return {
      eventResult: result,
      messagePayload: result as unknown as Record<string, unknown>,
    };
  }
  if (!result.ok) {
    const updatedResult: ToolResult = {
      ...result,
      error: `${result.error}\n\n${nudge}`,
    };
    return {
      eventResult: updatedResult,
      messagePayload: updatedResult as unknown as Record<string, unknown>,
    };
  }
  return {
    eventResult: result,
    messagePayload: { ...result, recoveryNudge: nudge },
  };
}

/**
 * Bounded Pi-inspired ReAct loop combining App Map lookup, API actions, DOM control, and plan tracking.
 */
export class BrowserDomHarness {
  private readonly config: HarnessConfig;
  private readonly staticSystemPrompt: string;
  private readonly maxTurns: number;
  private readonly parallelToolCalls: boolean;
  private readonly pruneSnapshots: boolean;
  private readonly listeners = new Set<(event: HarnessEvent) => void>();
  private planManager = new PlanManager();

  constructor(config: HarnessConfig) {
    this.config = config;
    this.staticSystemPrompt = buildStaticSystemPrompt(config.appMap, {
      customInstructions: config.customInstructions,
    });
    this.maxTurns = config.maxTurns ?? DEFAULT_MAX_TURNS;
    this.parallelToolCalls = config.parallelToolCalls ?? false;
    this.pruneSnapshots = config.pruneSnapshots ?? true;
  }

  subscribe(listener: (event: HarnessEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getPlan(): PlanStep[] {
    return this.planManager.getSteps();
  }

  async run(
    userMessage: string,
    options?: {
      plan?: PlanStep[];
      currentUrl?: string;
      history?: ChatMessage[];
      signal?: AbortSignal;
    },
  ): Promise<RunResult> {
    this.planManager = new PlanManager(options?.plan ?? []);
    const session: RunSession = {
      registry: createToolRegistry({
        appMap: this.config.appMap,
        apiHandlers: this.config.apiHandlers,
        transport: this.config.transport,
        planManager: this.planManager,
      }),
      systemMessage: { role: 'system', content: this.staticSystemPrompt },
      conversation: buildInitialConversation(userMessage, options?.history),
      toolHistory: [],
      currentUrl: options?.currentUrl,
      signal: options?.signal,
      turns: 0,
      lastReply: '',
    };

    this.emit({ type: 'run_start', userMessage, plan: this.planManager.getSteps() });
    if (session.signal?.aborted) {
      return this.finishRun(session, 'aborted', '');
    }

    for (let turn = 1; turn <= this.maxTurns; turn++) {
      if (session.signal?.aborted) {
        return this.finishRun(session, 'aborted');
      }

      this.emit({ type: 'turn_start', turn });
      session.turns = turn;

      const messages = this.preparePromptMessages(session);
      this.emit({ type: 'llm_request', turn, messages, tools: session.registry.schemas });

      let response: LlmResponse;
      try {
        response = await this.config.llm.complete({
          messages,
          tools: session.registry.schemas,
          parallelToolCalls: this.parallelToolCalls,
          signal: session.signal,
        });
      } catch (err) {
        if (session.signal?.aborted || isAbortError(err)) {
          return this.finishRun(session, 'aborted');
        }
        throw err;
      }

      if (session.signal?.aborted) {
        return this.finishRun(session, 'aborted', response.content || session.lastReply);
      }

      const content = response.content ?? '';
      if (content) {
        session.lastReply = content;
      }
      session.conversation.push({
        role: 'assistant',
        content,
        ...(response.toolCalls.length > 0 ? { toolCalls: response.toolCalls } : {}),
      });
      this.emit({
        type: 'assistant_message',
        turn,
        content,
        toolCalls: response.toolCalls,
        ...(response.usage ? { usage: response.usage } : {}),
      });

      if (response.toolCalls.length === 0) {
        return this.finishRun(session, 'completed', content);
      }

      for (const call of response.toolCalls) {
        if (session.signal?.aborted) {
          return this.finishRun(session, 'aborted');
        }
        await this.executeToolCall(session, turn, call);
        if (session.signal?.aborted) {
          return this.finishRun(session, 'aborted');
        }
      }
    }

    return this.finishRun(session, 'max_turns');
  }

  private preparePromptMessages(session: RunSession): ChatMessage[] {
    let messages: ChatMessage[] = [session.systemMessage, ...session.conversation];
    if (this.pruneSnapshots) {
      messages = pruneStaleSnapshots(messages);
    }

    const turnContext = buildTurnContextMessage({
      plan: this.planManager.getSteps(),
      currentUrl: session.currentUrl,
    });
    if (turnContext) {
      messages = [...messages, { role: 'user', content: turnContext }];
    }

    return this.config.transformContext ? this.config.transformContext(messages) : messages;
  }

  private async executeToolCall(
    session: RunSession,
    turn: number,
    call: ToolCall,
  ): Promise<void> {
    this.emit({ type: 'tool_call', turn, call });

    const argsKey = canonicalizeArgs(call.arguments ?? {});
    const nudge = detectStuckLoop(session.toolHistory, { name: call.name, argsKey });
    const loopBlock = detectLoopBlock(session.toolHistory, { name: call.name, argsKey });
    const rawResult: ToolResult = loopBlock
      ? { ok: false, errorCode: 'LOOP_DETECTED', error: loopBlock.reason, changed: false }
      : await this.runWithBeforeHook(call, session.registry, session.signal);

    if (call.name === 'update_plan' && rawResult.ok) {
      this.emit({ type: 'plan_updated', turn, plan: this.planManager.getSteps() });
    }
    if (rawResult.snapshot?.url) {
      session.currentUrl = rawResult.snapshot.url;
    }

    session.toolHistory.push({
      name: call.name,
      argsKey,
      ok: rawResult.ok,
      changed: rawResult.changed,
    });

    const { eventResult, messagePayload } = applyStuckNudge(rawResult, loopBlock ? null : nudge);
    this.emit({ type: 'tool_result', turn, call, result: eventResult });
    session.conversation.push({
      role: 'tool',
      toolCallId: call.id,
      toolName: call.name,
      content: JSON.stringify(messagePayload),
    });
  }

  private async runWithBeforeHook(
    call: ToolCall,
    registry: ToolRegistry,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    if (this.config.beforeToolCall) {
      try {
        const decision = await this.config.beforeToolCall(call);
        if (!decision.allow) {
          return {
            ok: false,
            errorCode: 'BLOCKED_BY_HOOK',
            error:
              decision.reason || `Tool "${call.name}" was blocked by beforeToolCall hook.`,
          };
        }
      } catch (err) {
        return {
          ok: false,
          errorCode: 'BLOCKED_BY_HOOK',
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    return registry.execute(call, signal);
  }

  private finishRun(
    session: RunSession,
    stopReason: RunResult['stopReason'],
    reply = session.lastReply,
  ): RunResult {
    const result: RunResult = {
      reply,
      stopReason,
      turns: session.turns,
      plan: this.planManager.getSteps(),
      messages: [session.systemMessage, ...session.conversation],
    };
    this.emit({ type: 'run_complete', result });
    return result;
  }

  private emit(event: HarnessEvent): void {
    for (const listener of Array.from(this.listeners)) {
      listener(event);
    }
  }
}
