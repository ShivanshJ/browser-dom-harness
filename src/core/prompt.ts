import type { PlanStep } from './types.js';

const BASE_INSTRUCTIONS = [
  "You are an AI agent running inside the user's browser tab. Complete the user's request by reading and operating the page they are viewing.",
  '- Page snapshots list interactive controls as `[index] role "name" state` lines; links show their destination as `→/path`.',
  '- Indices change after page mutations: act on the latest snapshot only. Choose tools from their schemas and descriptions.',
  '- Every action reports whether it worked and what changed. On failure, read the error and adapt rather than repeating the call.',
  '- Use only facts and counts supported by the snapshot or a UI total after filters. If the view shows only a subset of records and no filter or tool can answer across all records, report what is visible and explain the limit; never guess or claim the page is inaccessible.',
  '- Stop when the request is done or cannot be done, and reply briefly.',
].join('\n');

/**
 * Builds the deterministic static system prompt so LLM prompt prefix caching remains intact.
 * Dynamic per-turn state (current URL and plan) must never be concatenated here.
 */
export function buildStaticSystemPrompt(options?: { customInstructions?: string }): string {
  const custom = options?.customInstructions?.trim();
  return custom ? `${BASE_INSTRUCTIONS}\n\n## Custom Instructions\n${custom}` : BASE_INSTRUCTIONS;
}

/**
 * Formats dynamic per-turn state (current URL and plan checklist) as a separate turn message.
 * Returns null when both plan and currentUrl are empty.
 */
export function buildTurnContextMessage(state: {
  plan: PlanStep[];
  currentUrl?: string;
}): string | null {
  const url = state.currentUrl?.trim();
  const hasPlan = state.plan.length > 0;

  if (!url && !hasPlan) {
    return null;
  }

  const lines: string[] = [];
  if (url) {
    lines.push(`[Browser state: viewing ${url} inside this tab via DOM snapshots]`);
  }

  if (hasPlan) {
    lines.push('Current Plan:');
    for (const step of state.plan) {
      const noteSuffix = step.note?.trim() ? ` (${step.note.trim()})` : '';
      lines.push(`- [${step.status}] ${step.id}: ${step.title}${noteSuffix}`);
    }
  }

  return lines.join('\n');
}
