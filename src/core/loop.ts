import {
  canonicalizeArgs,
  detectLoopBlock,
  detectStuckLoop,
  pruneStaleSnapshots,
  type ToolCallOutcome,
} from './context.js';
import {
  buildCachedSteps,
  defaultCacheKey,
  toReplayCall,
  type ActionCacheConfig,
  type ExecutedCall,
} from './action-cache.js';
import { buildStaticSystemPrompt, buildTurnContextMessage } from './prompt.js';
import type {
  ApiActionHandler,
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
import { createToolRegistry, type CustomTool, type ToolRegistry } from '../tools/registry.js';

const DEFAULT_MAX_TURNS = 8;

export type BeforeToolCallHook = (
  call: ToolCall,
) =>
  | Promise<{ allow: true } | { allow: false; reason: string }>
  | { allow: true }
  | { allow: false; reason: string };

export interface HarnessConfig {
  llm: LlmClient;
  transport: ToolTransport;
  apiHandlers?: Record<string, ApiActionHandler>;
  /** Remove built-in tools from both model schemas and local dispatch. */
  disabledTools?: string[];
  /** Register app-defined tools with schemas and host-side implementations. */
  customTools?: CustomTool[];
  maxTurns?: number;
  parallelToolCalls?: boolean;
  customInstructions?: string;
  beforeToolCall?: BeforeToolCallHook;
  transformContext?: (messages: ChatMessage[]) => ChatMessage[];
  pruneSnapshots?: boolean;
  /** Replay previously successful action sequences without calling the LLM. */
  actionCache?: ActionCacheConfig;
}

interface RunSession {
  registry: ToolRegistry;
  systemMessage: ChatMessage;
  conversation: ChatMessage[];
  toolHistory: ToolCallOutcome[];
  executed: ExecutedCall[];
  cacheKey: string | null;
  currentUrl?: string;
  lastSnapshotContent?: string;
  signal?: AbortSignal;
  turns: number;
  lastReply: string;
}

const SNAPSHOT_COMPACT_LINE = /^\s*\*?\[(\d+)\]\s+([a-zA-Z0-9_-]+)(?:\s+"([^"]*)")?/;
const SNAPSHOT_RAW_LINE = /^\s*\*?\[(\d+)\]<([a-zA-Z0-9_-]+)\b([^>]*)>/;
const MAJOR_DOM_SHIFT_RATIO = 0.3;

function parseSnapshotIndexMap(content?: string): Map<number, string> {
  const map = new Map<number, string>();
  if (!content) return map;
  for (const line of content.split('\n')) {
    const raw = SNAPSHOT_RAW_LINE.exec(line);
    if (raw) {
      const idMatch = /\b(?:id|aria-label|name)=([^\s/>]+)/.exec(raw[3]);
      map.set(Number(raw[1]), idMatch ? `<${raw[2]} ${idMatch[1]}>` : `<${raw[2]}>`);
      continue;
    }
    const compact = SNAPSHOT_COMPACT_LINE.exec(line);
    if (compact) {
      const name = compact[3] !== undefined ? ` "${compact[3]}"` : '';
      map.set(Number(compact[1]), `${compact[2]}${name}`);
    }
  }
  return map;
}

function hasMajorTopologyShift(
  before: ReadonlyMap<number, string>,
  after: ReadonlyMap<number, string>,
): boolean {
  if (before.size === 0 || after.size === 0) return false;
  let changed = 0;
  for (const [idx, identity] of before) {
    if (after.get(idx) !== identity) {
      changed += 1;
    }
  }
  return changed / before.size >= MAJOR_DOM_SHIFT_RATIO;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function isIndexDependentCall(call: ToolCall): boolean {
  if (call.name !== 'dom_action' && call.name !== 'highlight') {
    return false;
  }
  return (
    typeof call.arguments?.index === 'number' ||
    typeof call.arguments?.targetIndex === 'number'
  );
}

function isDomMutatingTool(call: ToolCall): boolean {
  return call.name === 'dom_action' || call.name === 'navigate';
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
 * Bounded Pi-inspired ReAct loop over DOM observation and control, optional app API actions, and plan tracking.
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
    this.staticSystemPrompt = buildStaticSystemPrompt({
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
        apiHandlers: this.config.apiHandlers,
        disabledTools: this.config.disabledTools,
        customTools: this.config.customTools,
        transport: this.config.transport,
        planManager: this.planManager,
      }),
      systemMessage: { role: 'system', content: this.staticSystemPrompt },
      conversation: buildInitialConversation(userMessage, options?.history),
      toolHistory: [],
      executed: [],
      cacheKey:
        this.config.actionCache && (!options?.history || options.history.length === 0)
          ? (this.config.actionCache.key ?? defaultCacheKey)(userMessage, options?.currentUrl)
          : null,
      currentUrl: options?.currentUrl,
      signal: options?.signal,
      turns: 0,
      lastReply: '',
    };

    this.emit({ type: 'run_start', userMessage, plan: this.planManager.getSteps() });
    if (session.signal?.aborted) {
      return this.finishRun(session, 'aborted', '');
    }

    const replayed = await this.tryReplay(session);
    if (replayed) {
      return replayed;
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
        await this.storeInCache(session, content);
        return this.finishRun(session, 'completed', content);
      }

      const baselineMap = parseSnapshotIndexMap(session.lastSnapshotContent);
      const baselineUrl = session.currentUrl;
      let currentMap = baselineMap;
      let batchInvalidatedBy: string | null = null;
      for (const call of response.toolCalls) {
        if (session.signal?.aborted) {
          return this.finishRun(session, 'aborted');
        }
        if (isIndexDependentCall(call)) {
          const targetIdx = call.arguments.index as number;
          const beforeIdentity = baselineMap.get(targetIdx);
          const afterIdentity = currentMap.get(targetIdx);
          const targetShifted =
            beforeIdentity !== undefined && beforeIdentity !== afterIdentity;
          const skipReason =
            batchInvalidatedBy ??
            (targetShifted
              ? `index [${targetIdx}] shifted after an earlier action in this turn (was ${beforeIdentity}, now ${afterIdentity ?? 'absent'})`
              : null);
          if (skipReason) {
            this.recordStaleBatchSkip(session, turn, call, skipReason);
            continue;
          }
        }
        const outcome = await this.executeToolCall(session, turn, call);
        if (outcome.snapshot?.content) {
          session.lastSnapshotContent = outcome.snapshot.content;
          currentMap = parseSnapshotIndexMap(outcome.snapshot.content);
        }
        if (isDomMutatingTool(call)) {
          if (!outcome.ok) {
            batchInvalidatedBy = `an earlier ${call.name} in this turn failed (${outcome.errorCode})`;
          } else if (
            (baselineUrl && session.currentUrl && session.currentUrl !== baselineUrl) ||
            hasMajorTopologyShift(baselineMap, currentMap)
          ) {
            batchInvalidatedBy = `an earlier ${call.name} in this turn changed the page layout, invalidating element indices`;
          }
        }
        if (session.signal?.aborted) {
          return this.finishRun(session, 'aborted');
        }
      }
    }

    return this.finishRun(session, 'max_turns');
  }

  /**
   * Replays a cached action sequence for this goal. Returns the finished run on full success.
   * On the first failing step the entry is dropped and the replayed calls stay in the conversation,
   * so the LLM continues from the real page state instead of starting blind.
   */
  private async tryReplay(session: RunSession): Promise<RunResult | null> {
    const cache = this.config.actionCache;
    if (!cache || !session.cacheKey) return null;
    const cached = await cache.store.get(session.cacheKey);
    if (!cached || cached.steps.length === 0) return null;

    this.emit({ type: 'cache', status: 'hit', key: session.cacheKey, steps: cached.steps.length });
    const calls: ToolCall[] = [];
    const results: ToolResult[] = [];
    let failure: string | null = null;

    for (const [index, step] of cached.steps.entries()) {
      if (session.signal?.aborted) return this.finishRun(session, 'aborted');
      const call = toReplayCall(step, index);
      this.emit({ type: 'tool_call', turn: 0, call });
      const result = await this.runWithBeforeHook(call, session.registry, session.signal);
      this.emit({ type: 'tool_result', turn: 0, call, result });
      if (result.snapshot?.url) session.currentUrl = result.snapshot.url;
      calls.push(call);
      results.push(result);
      if (!result.ok) {
        failure = `step ${index + 1} (${call.name}) failed: ${result.errorCode}`;
        break;
      }
    }

    session.conversation.push({ role: 'assistant', content: '', toolCalls: calls });
    calls.forEach((call, i) =>
      session.conversation.push({
        role: 'tool',
        toolCallId: call.id,
        toolName: call.name,
        content: JSON.stringify(results[i]),
      }),
    );

    if (!failure) {
      return this.finishRun(session, 'completed', cached.reply, true);
    }
    await cache.store.delete(session.cacheKey);
    this.emit({
      type: 'cache',
      status: 'miss',
      key: session.cacheKey,
      steps: cached.steps.length,
      reason: failure,
    });
    return null;
  }

  private async storeInCache(session: RunSession, reply: string): Promise<void> {
    const cache = this.config.actionCache;
    if (!cache || !session.cacheKey) return;
    const steps = buildCachedSteps(session.executed);
    if (!steps) return;
    await cache.store.set(session.cacheKey, { steps, reply, createdAt: Date.now() });
    this.emit({ type: 'cache', status: 'stored', key: session.cacheKey, steps: steps.length });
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

  private recordStaleBatchSkip(
    session: RunSession,
    turn: number,
    call: ToolCall,
    reason: string,
  ): void {
    this.emit({ type: 'tool_call', turn, call });
    const result: ToolResult = {
      ok: false,
      errorCode: 'STALE_SNAPSHOT',
      error: `Skipped: ${reason}. Use the latest snapshot already returned above before acting.`,
      changed: false,
    };
    session.executed.push({ call, result });
    this.emit({ type: 'tool_result', turn, call, result });
    session.conversation.push({
      role: 'tool',
      toolCallId: call.id,
      toolName: call.name,
      content: JSON.stringify(result),
    });
  }

  private async executeToolCall(
    session: RunSession,
    turn: number,
    call: ToolCall,
  ): Promise<ToolResult> {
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

    session.executed.push({ call, result: rawResult });
    session.toolHistory.push({
      name: call.name,
      argsKey,
      ok: rawResult.ok,
      changed: rawResult.changed,
      snapshotHash: rawResult.snapshot?.hash,
    });

    const { eventResult, messagePayload } = applyStuckNudge(rawResult, loopBlock ? null : nudge);
    this.emit({ type: 'tool_result', turn, call, result: eventResult });
    session.conversation.push({
      role: 'tool',
      toolCallId: call.id,
      toolName: call.name,
      content: JSON.stringify(messagePayload),
    });
    return rawResult;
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
    cacheHit = false,
  ): RunResult {
    const result: RunResult = {
      reply,
      stopReason,
      turns: session.turns,
      ...(cacheHit ? { cacheHit } : {}),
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
