import type { ChatMessage } from './types.js';

const OMITTED_SNAPSHOT_CONTENT =
  '[previous DOM snapshot omitted — use latest snapshot]';
const STUCK_LOOP_CONSECUTIVE_LIMIT = 2;
const STUCK_LOOP_BLOCK_LIMIT = 3;
const MUTATING_TOOLS = new Set(['dom_action', 'navigate', 'call_api', 'filter_view']);

export interface ToolCallOutcome {
  name: string;
  argsKey: string;
  ok: boolean;
  changed?: boolean;
  snapshotHash?: string;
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

type ParsedSnapshotEntry = {
  payload: Record<string, unknown>;
  snapshot: Record<string, unknown>;
};

function isMutatingMessage(msg: ChatMessage): boolean {
  return (
    (msg.role === 'tool' && Boolean(msg.toolName && MUTATING_TOOLS.has(msg.toolName))) ||
    (msg.role === 'assistant' && Boolean(msg.toolCalls?.some((c) => MUTATING_TOOLS.has(c.name))))
  );
}

function findFullestUnchangedSnapshotIndex(
  messages: readonly ChatMessage[],
  parsedByIndex: ReadonlyMap<number, ParsedSnapshotEntry>,
  latestIndex: number,
): number {
  const latest = parsedByIndex.get(latestIndex);
  if (!latest) return -1;

  const latestUrl = typeof latest.snapshot.url === 'string' ? latest.snapshot.url : null;
  let fullestIndex = -1;
  let fullestLen =
    typeof latest.snapshot.content === 'string' ? latest.snapshot.content.length : 0;

  for (let i = latestIndex; i >= 0; i--) {
    if (isMutatingMessage(messages[i])) break;
    if (i === latestIndex) continue;
    const entry = parsedByIndex.get(i);
    if (!entry || (latestUrl !== null && entry.snapshot.url !== latestUrl)) continue;
    const len = typeof entry.snapshot.content === 'string' ? entry.snapshot.content.length : 0;
    if (len > fullestLen) {
      fullestLen = len;
      fullestIndex = i;
    }
  }
  return fullestIndex;
}

/**
 * Collapses older tool DOM snapshots while leaving the latest snapshot and static system prompt untouched.
 * If the latest snapshot is a narrower view of the same page with no mutating tool in between
 * (e.g. a queried get_current_page after an unfiltered get_full_page), the fullest earlier snapshot
 * from that unchanged page state is also preserved.
 */
export function pruneStaleSnapshots(messages: ChatMessage[]): ChatMessage[] {
  const parsedByIndex = new Map<number, ParsedSnapshotEntry>();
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

  const keptIndexes = new Set<number>();
  if (latestSnapshotIndex >= 0) {
    keptIndexes.add(latestSnapshotIndex);
    const fullestUnchanged = findFullestUnchangedSnapshotIndex(
      messages,
      parsedByIndex,
      latestSnapshotIndex,
    );
    if (fullestUnchanged >= 0) {
      keptIndexes.add(fullestUnchanged);
    }
  }

  return messages.map((msg, index) => {
    if (keptIndexes.has(index) || msg.role !== 'tool') {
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

  return `Note: this exact call has now failed or had no effect ${STUCK_LOOP_CONSECUTIVE_LIMIT + 1} times in a row.`;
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
 * Read-only calls (get_current_page) are ignored so interleaved inspections do not hide the pattern.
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
    const [entryA, entryB, entryC] = mutating.slice(-3);
    const a = key(entryA);
    const b = key(entryB);
    const c = key(entryC);
    if (a === c && b === nextKey && a !== b) {
      // If snapshot hashes are recorded and every step moved to a new DOM state (e.g.
      // delete row [5] -> confirm [20] -> delete next row [5] -> confirm [20]), allow progress.
      const hasHashes =
        typeof entryA.snapshotHash === 'string' && typeof entryC.snapshotHash === 'string';
      const returnedToEarlierState = !hasHashes || entryA.snapshotHash === entryC.snapshotHash;
      if (returnedToEarlierState || isNoProgress(entryC)) {
        return {
          reason:
            'Not run: this would undo your previous action again (A→B→A→B). The page shows the result of your last action.',
        };
      }
    }
  }

  const recent = mutating.slice(-STUCK_LOOP_BLOCK_LIMIT);
  if (
    recent.length === STUCK_LOOP_BLOCK_LIMIT &&
    recent.every((entry) => key(entry) === nextKey && isNoProgress(entry))
  ) {
    return {
      reason: `Not run: this exact call already had no effect ${STUCK_LOOP_BLOCK_LIMIT} times.`,
    };
  }
  return null;
}
