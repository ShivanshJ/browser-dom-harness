import type { ChatMessage } from './types.js';

const OMITTED_SNAPSHOT_CONTENT =
  '[previous DOM snapshot omitted — use latest snapshot]';
const STUCK_LOOP_CONSECUTIVE_LIMIT = 2;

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
