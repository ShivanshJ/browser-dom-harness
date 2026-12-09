import type { AppMap, PlanStep } from './types.js';

function formatAppMapToc(appMap: AppMap): string {
  const pageLines =
    appMap.pages.length > 0
      ? appMap.pages.map((page) => `- ${page.path}: ${page.title}`)
      : ['- (no mapped pages)'];

  const actionLines =
    appMap.actions.length > 0
      ? appMap.actions.map((action) =>
          action.destructive ? `- ${action.name} [destructive]` : `- ${action.name}`,
        )
      : ['- (no mapped actions)'];

  return [
    '## App Map TOC',
    'Pages:',
    ...pageLines,
    'API Actions:',
    ...actionLines,
  ].join('\n');
}

/**
 * Builds the deterministic static system prompt so LLM prompt prefix caching remains intact.
 * Dynamic per-turn state (current URL and plan) must never be concatenated here.
 */
export function buildStaticSystemPrompt(
  appMap: AppMap,
  options?: { customInstructions?: string },
): string {
  const appLabel = appMap.appName?.trim()
    ? ` for "${appMap.appName.trim()}"`
    : '';

  const sections = [
    `You are an in-page browser chat agent${appLabel}. Help the user inspect, navigate, and act inside the web application safely and accurately.`,
    [
      '## Operating Rules',
      '- Use `search_map` and `inspect_page` to look up pages, UI elements, and API actions before guessing.',
      '- Prefer `call_api` when a direct API action accomplishes the task cleanly without UI navigation.',
      '- Use `inspect_dom`, `navigate`, `dom_action`, and `highlight` to observe and control the live DOM.',
      '- The live DOM snapshot is the source of truth. The App Map is a hint and may be stale. Never tell the user an element, id, or button exists, and never act on one, unless it is in the latest snapshot.',
      '- Treat the request as a target state, not a click. "dark mode" means the Dark option is selected, and "toggle X" still means the user wants X. Before acting, check whether the snapshot already shows the target state. If it does, say so and stop.',
      '- After every action, read `effect` and the new snapshot. Element indices change after every action, so always take the index from the latest snapshot and pass that element\'s visible text as `target`.',
      '- Finish as soon as the goal state is visible. Never undo your own last change. If an action reports "Nothing changed", do not repeat it. Change approach or explain what is blocking you.',
      '- Never claim an action succeeded when a tool returns `ok: false` or its effect says nothing changed.',
      '- Disabled-element recovery: if `dom_action` fails with `ELEMENT_DISABLED`, `ELEMENT_READONLY`, `ELEMENT_OCCLUDED`, or `ELEMENT_NOT_FOUND`, inspect the latest DOM snapshot, fix the precondition (such as filling required inputs or opening a menu), and retry—or explain clearly why the action is blocked.',
      '- Plan following: if an active plan is provided, follow it step by step and keep statuses updated via `update_plan`. For multi-step requests without a plan, create one with `update_plan` and update it as steps complete.',
    ].join('\n'),
    formatAppMapToc(appMap),
  ];

  const custom = options?.customInstructions?.trim();
  if (custom) {
    sections.push(`## Custom Instructions\n${custom}`);
  }

  return sections.join('\n\n');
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
