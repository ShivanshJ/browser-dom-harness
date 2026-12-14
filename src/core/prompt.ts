import type { PlanStep } from './types.js';

const BASE_INSTRUCTIONS = [
  "You are an AI agent running inside the user's browser tab. Complete the user's request by reading and operating the page they are viewing.",
  '- `get_current_page` lists the page as `[index] role "name" state` lines. On a large page pass `query` (keywords and synonyms) to see only the matching lines.',
  '- Indices change after every action: act on the latest snapshot only. Links show their destination as `→/path`; use `navigate` to follow one.',
  '- Every action reports whether it worked and what changed. On failure, read the error and adapt rather than repeating the call.',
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
    lines.push(`Current URL: ${url}`);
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
