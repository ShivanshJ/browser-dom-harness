import type { HarnessEvent, ToolCall, ToolResult } from '../src/index.js';
import {
  approxTokens,
  formatTokens,
  renderPromptBody,
  summarizePromptTokens,
} from './prompt-inspector.js';

type LlmRequestEvent = Extract<HarnessEvent, { type: 'llm_request' }>;
type Tone = 'neutral' | 'ok' | 'error';

const MAX_SUMMARY_CHARS = 160;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

function truncate(text: string, max = MAX_SUMMARY_CHARS): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function formatDuration(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function pretty(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

/** One-line description of what a tool call asks for. */
export function summarizeCall(call: ToolCall): string {
  const args = call.arguments ?? {};
  switch (call.name) {
    case 'get_current_page':
      return typeof args.query === 'string' && args.query ? `query "${args.query}"` : 'full page';
    case 'navigate':
      return String(args.path ?? '');
    case 'dom_action': {
      const index = args.index !== undefined ? ` [${String(args.index)}]` : '';
      const value = args.value !== undefined ? ` ← "${String(args.value)}"` : '';
      const direction = args.direction ? ` ${String(args.direction)}` : '';
      return `${String(args.op)}${index}${value}${direction}`;
    }
    case 'highlight':
      return `[${String(args.index)}] "${String(args.message ?? '')}"`;
    case 'update_plan':
      return `${Array.isArray(args.steps) ? args.steps.length : 0} steps`;
    case 'call_api':
      return String(args.action ?? '');
    default:
      return truncate(JSON.stringify(args));
  }
}

function snapshotLineCount(result: ToolResult): number | null {
  return result.snapshot ? result.snapshot.content.split('\n').length : null;
}

function readResultNote(result: ToolResult): string | null {
  if (!result.ok || typeof result.result !== 'object' || result.result === null) {
    return null;
  }
  const payload = result.result as Record<string, unknown>;
  const note = payload.effect ?? payload.message;
  return typeof note === 'string' ? note : null;
}

/** One-line outcome of a tool call, with a tone for colouring. */
export function summarizeResult(call: ToolCall, result: ToolResult): { text: string; tone: Tone } {
  if (!result.ok) {
    return { text: truncate(`${result.errorCode}: ${result.error}`), tone: 'error' };
  }
  const parts: string[] = [];
  const lines = snapshotLineCount(result);
  if (call.name === 'get_current_page' && lines !== null) {
    parts.push(`${lines} lines`);
  }
  const note = readResultNote(result);
  if (note) {
    parts.push(note);
  }
  if (result.changed !== undefined && call.name !== 'get_current_page') {
    parts.push(result.changed ? 'page changed' : 'no change');
  }
  return { text: truncate(parts.join(' · ') || 'ok'), tone: 'ok' };
}

function createFold(label: string, body: HTMLElement, open = false): HTMLDetailsElement {
  const details = el('details', 'trace-fold');
  details.open = open;
  details.append(el('summary', '', label), body);
  return details;
}

function createCodeBlock(text: string): HTMLPreElement {
  return el('pre', 'trace-pre', text);
}

function createChip(text: string, tone: Tone | 'accent' = 'neutral'): HTMLSpanElement {
  return el('span', `trace-chip is-${tone}`, text);
}

function splitSnapshot(result: ToolResult): { meta: unknown; snapshot: string | null } {
  if (!result.snapshot) {
    return { meta: result, snapshot: null };
  }
  const { content, ...snapshotMeta } = result.snapshot;
  return { meta: { ...result, snapshot: snapshotMeta }, snapshot: content };
}

interface StepView {
  root: HTMLElement;
  status: HTMLElement;
  outcome: HTMLElement;
  details: HTMLElement;
  startedAt: number;
}

interface TurnView {
  root: HTMLElement;
  head: HTMLElement;
  body: HTMLElement;
  startedAt: number;
}

interface RunView {
  root: HTMLElement;
  statusChip: HTMLElement;
  meta: HTMLElement;
  timeline: HTMLElement;
  startedAt: number;
  tokensIn: number;
  tokensOut: number;
  tokensCached: number;
}

/**
 * Renders harness events as one card per run, a timeline of LLM turns inside it, and one row
 * per tool call. Rows show a one-line summary and unfold to arguments, results, and snapshots.
 */
export class TraceView {
  private run: RunView | null = null;
  private turns = new Map<number, TurnView>();
  private steps = new Map<string, StepView>();

  constructor(private readonly root: HTMLElement) {
    this.root.classList.add('trace-log');
    this.renderEmptyState();
  }

  clear(): void {
    this.run = null;
    this.turns.clear();
    this.steps.clear();
    this.renderEmptyState();
  }

  push(event: HarnessEvent): void {
    this.root.querySelector('.trace-empty')?.remove();
    const stickToBottom = this.isNearBottom();
    this.apply(event);
    if (stickToBottom) {
      this.root.scrollTop = this.root.scrollHeight;
    }
  }

  private renderEmptyState(): void {
    this.root.replaceChildren(el('p', 'trace-empty', 'Run a prompt to see what the agent does.'));
  }

  private isNearBottom(): boolean {
    const { scrollTop, clientHeight, scrollHeight } = this.root;
    return scrollHeight - scrollTop - clientHeight < 48;
  }

  private apply(event: HarnessEvent): void {
    switch (event.type) {
      case 'run_start':
        this.startRun(event.userMessage);
        break;
      case 'turn_start':
        this.ensureTurn(event.turn);
        break;
      case 'llm_request':
        this.addPrompt(event);
        break;
      case 'assistant_message':
        this.finishLlmCall(event);
        break;
      case 'tool_call':
        this.startStep(event.turn, event.call);
        break;
      case 'tool_result':
        this.finishStep(event.call, event.result);
        break;
      case 'plan_updated':
        this.addNote(event.turn, 'Plan', `${event.plan.length} steps · ${event.plan.filter((s) => s.status === 'completed').length} done`);
        break;
      case 'cache':
        this.addCacheRow(event);
        break;
      case 'run_complete':
        this.finishRun(event.result);
        break;
    }
  }

  private startRun(userMessage: string): void {
    const root = el('article', 'trace-run');
    const head = el('header', 'trace-run-head');
    const statusChip = createChip('running', 'accent');
    statusChip.classList.add('is-live');
    head.append(el('h3', 'trace-run-title', userMessage), statusChip);
    const meta = el('p', 'trace-run-meta');
    const timeline = el('ol', 'trace-timeline');
    root.append(head, meta, timeline);
    this.root.append(root);
    this.turns.clear();
    this.steps.clear();
    this.run = {
      root,
      statusChip,
      meta,
      timeline,
      startedAt: performance.now(),
      tokensIn: 0,
      tokensOut: 0,
      tokensCached: 0,
    };
  }

  private requireRun(): RunView {
    if (!this.run) {
      this.startRun('(run)');
    }
    return this.run as RunView;
  }

  private ensureTurn(turn: number): TurnView {
    const existing = this.turns.get(turn);
    if (existing) {
      return existing;
    }
    const run = this.requireRun();
    const root = el('li', 'trace-turn');
    const head = el('div', 'trace-turn-head');
    head.append(el('span', 'trace-turn-label', turn === 0 ? 'Replay' : `Turn ${turn}`));
    head.append(createChip('thinking…', 'accent'));
    head.lastElementChild?.classList.add('is-live');
    const body = el('div', 'trace-turn-body');
    root.append(head, body);
    run.timeline.append(root);
    const view = { root, head, body, startedAt: performance.now() };
    this.turns.set(turn, view);
    return view;
  }

  private addPrompt(event: LlmRequestEvent): void {
    const turn = this.ensureTurn(event.turn);
    const { total, parts } = summarizePromptTokens(event);
    const breakdown = parts.map(({ label, tokens }) => `${label} ${formatTokens(tokens)}`).join(' · ');
    const fold = createFold(`Prompt · ~${formatTokens(total)} tok`, renderPromptBody(event));
    fold.classList.add('trace-prompt');
    fold.querySelector('summary')?.append(el('span', 'trace-dim', breakdown));
    turn.body.prepend(fold);
  }

  private finishLlmCall(event: Extract<HarnessEvent, { type: 'assistant_message' }>): void {
    const turn = this.ensureTurn(event.turn);
    const run = this.requireRun();
    const chips = turn.head.querySelectorAll('.trace-chip');
    chips.forEach((chip) => chip.remove());

    const usage = event.usage;
    const inTokens = usage?.promptTokens ?? 0;
    const outTokens = usage?.completionTokens ?? 0;
    const cached = usage?.cachedTokens ?? 0;
    run.tokensIn += inTokens;
    run.tokensOut += outTokens;
    run.tokensCached += cached;

    const stats = el('span', 'trace-turn-stats');
    stats.append(createChip(formatDuration(performance.now() - turn.startedAt)));
    if (usage) {
      stats.append(createChip(`in ${inTokens}${cached ? ` (${cached} cached)` : ''}`));
      stats.append(createChip(`out ${outTokens}`));
    }
    turn.head.append(stats);

    if (event.content) {
      const isFinal = event.toolCalls.length === 0;
      turn.body.append(el('p', `trace-say${isFinal ? ' is-final' : ''}`, event.content));
    }
  }

  private startStep(turnNumber: number, call: ToolCall): void {
    const turn = this.ensureTurn(turnNumber);
    const root = el('div', 'trace-step');
    const status = el('span', 'trace-dot is-running');
    const row = el('div', 'trace-step-row');
    const outcome = el('span', 'trace-step-outcome', 'running…');
    row.append(
      status,
      el('span', 'trace-step-tool', call.name),
      el('span', 'trace-step-args', summarizeCall(call)),
    );
    root.append(row, outcome);
    const details = el('div', 'trace-step-details');
    details.append(createFold('Arguments', createCodeBlock(pretty(call.arguments ?? {}))));
    root.append(details);
    turn.body.append(root);
    this.steps.set(call.id, { root, status, outcome, details, startedAt: performance.now() });
  }

  private finishStep(call: ToolCall, result: ToolResult): void {
    const step = this.steps.get(call.id) ?? this.createOrphanStep(call);
    const { text, tone } = summarizeResult(call, result);
    step.status.className = `trace-dot is-${tone}`;
    step.outcome.textContent = text;
    step.outcome.className = `trace-step-outcome is-${tone}`;
    step.root.classList.toggle('is-error', tone === 'error');

    const { meta, snapshot } = splitSnapshot(result);
    step.details.append(createFold('Result', createCodeBlock(pretty(meta)), tone === 'error'));
    if (snapshot !== null) {
      const tokens = approxTokens(snapshot);
      step.details.append(
        createFold(
          `Page snapshot · ${snapshot.split('\n').length} lines · ~${formatTokens(tokens)} tok`,
          createCodeBlock(snapshot),
        ),
      );
    }
  }

  private createOrphanStep(call: ToolCall): StepView {
    this.startStep(0, call);
    return this.steps.get(call.id) as StepView;
  }

  private addNote(turnNumber: number, label: string, text: string): void {
    const turn = this.ensureTurn(turnNumber);
    const row = el('div', 'trace-note');
    row.append(el('span', 'trace-note-label', label), el('span', '', text));
    turn.body.append(row);
  }

  private addCacheRow(event: Extract<HarnessEvent, { type: 'cache' }>): void {
    const text = `${event.status} · ${event.steps} step(s)${event.reason ? ` · ${event.reason}` : ''}`;
    const row = el('div', `trace-note is-${event.status === 'miss' ? 'error' : 'ok'}`);
    row.append(el('span', 'trace-note-label', 'Action cache'), el('span', '', text));
    (this.run?.timeline ?? this.root).append(row);
  }

  private finishRun(result: Extract<HarnessEvent, { type: 'run_complete' }>['result']): void {
    const run = this.requireRun();
    const tone: Tone = result.stopReason === 'completed' ? 'ok' : 'error';
    const label = result.cacheHit ? 'replayed from cache' : result.stopReason.replace('_', ' ');
    run.statusChip.replaceWith(createChip(label, tone));
    for (const chip of Array.from(this.root.querySelectorAll('.trace-chip.is-live'))) {
      chip.remove();
    }
    const summary = [
      `${result.turns} turn${result.turns === 1 ? '' : 's'}`,
      formatDuration(performance.now() - run.startedAt),
    ];
    if (run.tokensIn || run.tokensOut) {
      summary.push(
        `${formatTokens(run.tokensIn)} in${run.tokensCached ? ` (${formatTokens(run.tokensCached)} cached)` : ''}`,
        `${formatTokens(run.tokensOut)} out`,
      );
    }
    run.meta.textContent = summary.join(' · ');
    this.run = null;
  }
}
