import type { ChatMessage } from './types.js';

const OMITTED_SNAPSHOT_CONTENT =
  '[previous DOM snapshot omitted — use latest snapshot]';
const STUCK_LOOP_CONSECUTIVE_LIMIT = 2;
const STUCK_LOOP_BLOCK_LIMIT = 3;
const MUTATING_TOOLS = new Set(['dom_action', 'navigate', 'call_api']);

export interface ToolCallOutcome {
  name: string;
  argsKey: string;
  ok: boolean;
  changed?: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseSnapshotToolPayload(
  content: string,
): { payload: Record<string, unknown>; snapshot: Record<string, unknown> } | null {
  try {
    const parsed: unknown = JSON.parse(content);
    if (!isPlainObject(parsed)) {
      return null;
    }
    const snapshot = parsed.snapshot;
    if (!isPlainObject(snapshot) || typeof snapshot.content !== 'string') {
      return null;
    }
    return { payload: parsed, snapshot };
  } catch {
    return null;
  }
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) =>
      item === undefined ? null : canonicalizeValue(item),
    );
  }
  if (isPlainObject(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = value[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

/**
 * Produces a deterministic JSON key for tool call arguments regardless of property insertion order.
 */
export function canonicalizeArgs(args: Record<string, unknown>): string {
  return JSON.stringify(canonicalizeValue(args));
}

/**
 * Collapses older tool DOM snapshots while leaving the latest snapshot and static system prompt untouched.
 */
export function pruneStaleSnapshots(messages: ChatMessage[]): ChatMessage[] {
  const parsedByIndex = new Map<
    number,
    { payload: Record<string, unknown>; snapshot: Record<string, unknown> }
  >();
  let latestSnapshotIndex = -1;

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role !== 'tool') {
      continue;
    }
    const parsed = parseSnapshotToolPayload(msg.content);
    if (parsed) {
      parsedByIndex.set(i, parsed);
      latestSnapshotIndex = i;
    }
  }

  return messages.map((msg, index) => {
    if (index === latestSnapshotIndex || msg.role !== 'tool') {
      return { ...msg };
    }
    const parsed = parsedByIndex.get(index);
    if (!parsed) {
      return { ...msg };
    }
    return {
      ...msg,
      content: JSON.stringify({
        ...parsed.payload,
        snapshot: {
          ...parsed.snapshot,
          content: OMITTED_SNAPSHOT_CONTENT,
        },
      }),
    };
  });
}

/**
 * Returns a concise recovery nudge when the last two consecutive calls matched name+argsKey and failed or made no DOM change.
 */
export function detectStuckLoop(
  history: readonly ToolCallOutcome[],
  next: { name: string; argsKey: string },
): string | null {
  if (history.length < STUCK_LOOP_CONSECUTIVE_LIMIT) {
    return null;
  }

  const recent = history.slice(-STUCK_LOOP_CONSECUTIVE_LIMIT);
  const stuck = recent.every(
    (entry) =>
      entry.name === next.name &&
      entry.argsKey === next.argsKey &&
      (!entry.ok || entry.changed === false),
  );

  if (!stuck) {
    return null;
  }

  return (
    `Recovery hint: "${next.name}" was already attempted twice with identical arguments ` +
    'without succeeding or changing page state. Do not repeat the same call; inspect the latest DOM snapshot, ' +
    'fix preconditions (such as filling required inputs or opening a menu), try search_map/inspect_page/call_api, ' +
    'or explain what is blocking progress.'
  );
}

export interface LoopBlock {
  reason: string;
}

function isNoProgress(entry: ToolCallOutcome): boolean {
  return !entry.ok || entry.changed === false;
}

/**
 * Hard guard for loops that nudges cannot stop. Blocks a mutating call when it would
 * (a) continue an A→B→A→B oscillation, such as flipping a Light/Dark toggle back and forth, or
 * (b) repeat an identical call that already made no progress three times in a row.
 * Read-only calls (inspect_dom, search_map) are ignored so interleaved inspections do not hide the pattern.
 */
export function detectLoopBlock(
  history: readonly ToolCallOutcome[],
  next: { name: string; argsKey: string },
): LoopBlock | null {
  if (!MUTATING_TOOLS.has(next.name)) {
    return null;
  }
  const mutating = history.filter((entry) => MUTATING_TOOLS.has(entry.name));
  const key = (entry: { name: string; argsKey: string }) => `${entry.name}:${entry.argsKey}`;
  const nextKey = key(next);

  if (mutating.length >= 3) {
    const [a, b, c] = mutating.slice(-3).map(key);
    if (a === c && b === nextKey && a !== b) {
      return {
        reason:
          `Blocked: this would repeat the call ${next.name} ${next.argsKey} and continue a back-and-forth ` +
          'loop where each action undoes the previous one. The page is now in the state your last action produced. ' +
          'Read the latest snapshot: if the goal is already met, stop and tell the user. Otherwise explain what is blocking you.',
      };
    }
  }

  const recent = mutating.slice(-STUCK_LOOP_BLOCK_LIMIT);
  if (
    recent.length === STUCK_LOOP_BLOCK_LIMIT &&
    recent.every((entry) => key(entry) === nextKey && isNoProgress(entry))
  ) {
    return {
      reason:
        `Blocked: ${next.name} ${next.argsKey} has already run ${STUCK_LOOP_BLOCK_LIMIT} times without changing anything. ` +
        'Stop repeating it. Either the goal is already met (check the latest snapshot) or something else must happen first. Tell the user which.',
    };
  }
  return null;
}
