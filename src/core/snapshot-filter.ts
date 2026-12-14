const MAX_QUERY_TERMS = 12;
const DEFAULT_CONTEXT_LINES = 2;
const INDENT_UNIT_PATTERN = /^\s*/;

export interface SnapshotFilterOutcome {
  content: string;
  matched: number;
  keptLines: number;
  total: number;
}

export interface SnapshotFilterOptions {
  /** Number of neighboring lines before and after each match to keep (default 2). */
  contextLines?: number;
}

const SHORT_STOP_WORDS = new Set([
  'a', 'an', 'at', 'by', 'do', 'go', 'in', 'is', 'it', 'me', 'my', 'no', 'of', 'on', 'or', 'so', 'to', 'up', 'we',
]);

function parseTerms(query: string): string[] {
  const raw = query
    .toLowerCase()
    .split(/[\s,|]+/)
    .filter((term) => term.length > 0);
  const meaningful = raw.filter((term) => !SHORT_STOP_WORDS.has(term));
  return (meaningful.length > 0 ? meaningful : raw).slice(0, MAX_QUERY_TERMS);
}

function indentOf(line: string): number {
  return INDENT_UNIT_PATTERN.exec(line)?.[0].length ?? 0;
}

function collectAncestorIndexes(lines: readonly string[], matchIndex: number): number[] {
  const ancestors: number[] = [];
  let currentIndent = indentOf(lines[matchIndex]);
  for (let i = matchIndex - 1; i >= 0 && currentIndent > 0; i--) {
    const indent = indentOf(lines[i]);
    if (indent < currentIndent && lines[i].trim()) {
      ancestors.push(i);
      currentIndent = indent;
    }
  }
  return ancestors;
}

function collectDescendantIndexes(lines: readonly string[], matchIndex: number): number[] {
  const descendants: number[] = [];
  const baseIndent = indentOf(lines[matchIndex]);
  for (let i = matchIndex + 1; i < lines.length; i++) {
    if (!lines[i].trim()) {
      continue;
    }
    if (indentOf(lines[i]) <= baseIndent) {
      break;
    }
    descendants.push(i);
  }
  return descendants;
}

/**
 * Keeps snapshot lines containing any query term (case-insensitive), along with their
 * ancestors, descendants, and a small window of neighboring lines so label/value pairs
 * (e.g. "Active Plan" followed by "Pro Team") stay together. Element indices are untouched.
 * Returns null when nothing matches so callers can fall back to the full page.
 */
export function filterSnapshotContent(
  content: string,
  query: string,
  options?: SnapshotFilterOptions,
): SnapshotFilterOutcome | null {
  const terms = parseTerms(query);
  if (terms.length === 0) {
    return null;
  }

  const contextLines = Math.max(0, options?.contextLines ?? DEFAULT_CONTEXT_LINES);
  const lines = content.split('\n');
  const keep = new Set<number>();
  let matched = 0;

  lines.forEach((line, index) => {
    const lower = line.toLowerCase();
    if (!terms.some((term) => lower.includes(term))) {
      return;
    }
    matched += 1;
    keep.add(index);
    collectAncestorIndexes(lines, index).forEach((ancestor) => keep.add(ancestor));
    collectDescendantIndexes(lines, index).forEach((descendant) => keep.add(descendant));

    const start = Math.max(0, index - contextLines);
    const end = Math.min(lines.length - 1, index + contextLines);
    for (let neighbor = start; neighbor <= end; neighbor++) {
      keep.add(neighbor);
    }
  });

  if (matched === 0) {
    return null;
  }

  const keptIndexes = [...keep].sort((a, b) => a - b);
  const out: string[] = [];
  for (let i = 0; i < keptIndexes.length; i++) {
    const lineIndex = keptIndexes[i];
    if (i > 0 && lineIndex > keptIndexes[i - 1] + 1) {
      out.push('...');
    }
    out.push(lines[lineIndex]);
  }

  return {
    content: out.join('\n'),
    matched,
    keptLines: keptIndexes.length,
    total: lines.length,
  };
}
