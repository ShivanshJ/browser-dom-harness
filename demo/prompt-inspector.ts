import type { ChatMessage, HarnessEvent } from '../src/index.js';

type LlmRequestEvent = Extract<HarnessEvent, { type: 'llm_request' }>;

const CHARS_PER_TOKEN = 4;
const PRUNED_MARKER = '[previous DOM snapshot omitted';

function approxTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function formatTokens(tokens: number): string {
  return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens);
}

/**
 * Tool messages are JSON with the DOM snapshot embedded as an escaped string. Split them so the
 * snapshot reads as the indexed element list the model actually sees.
 */
function splitToolContent(content: string): { meta: string; snapshot?: string } {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    const snapshot = parsed.snapshot as Record<string, unknown> | undefined;
    if (snapshot && typeof snapshot.content === 'string') {
      const { content: snapshotText, ...snapshotMeta } = snapshot;
      return {
        meta: JSON.stringify({ ...parsed, snapshot: snapshotMeta }, null, 2),
        snapshot: snapshotText as string,
      };
    }
    return { meta: JSON.stringify(parsed, null, 2) };
  } catch {
    return { meta: content };
  }
}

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

function renderSection(label: string, body: string, extraClass = ''): HTMLDetailsElement {
  const details = el('details', `prompt-msg ${extraClass}`.trim());
  details.append(el('summary', '', label), el('pre', '', body));
  return details;
}

function describeMessage(message: ChatMessage, index: number): HTMLDetailsElement {
  const tokens = formatTokens(approxTokens(message.content));
  const name = message.toolName ? ` ${message.toolName}` : '';
  const calls = message.toolCalls?.length
    ? ` → ${message.toolCalls.map((c) => `${c.name}(${JSON.stringify(c.arguments)})`).join(', ')}`
    : '';

  if (message.role !== 'tool') {
    return renderSection(`#${index} ${message.role}${calls} · ~${tokens} tok`, message.content || '(empty)');
  }

  const { meta, snapshot } = splitToolContent(message.content);
  const pruned = message.content.includes(PRUNED_MARKER);
  const details = el('details', `prompt-msg${pruned ? ' is-pruned' : ''}`);
  const snapshotTag = snapshot ? (pruned ? ' · snapshot pruned' : ` · snapshot ~${formatTokens(approxTokens(snapshot))} tok`) : '';
  details.append(el('summary', '', `#${index} tool${name} · ~${tokens} tok${snapshotTag}`));
  details.append(el('pre', '', meta));
  if (snapshot && !pruned) {
    details.append(renderSection('DOM snapshot (as the model sees it)', snapshot));
  }
  return details;
}

/**
 * Collapsible view of exactly what one turn sends to the LLM, with a rough token breakdown
 * so you can see which part (system prompt, history, DOM snapshot, tool schemas) dominates.
 */
export function renderPromptInspector(event: LlmRequestEvent): HTMLDetailsElement {
  const toolsJson = JSON.stringify(event.tools, null, 2);
  const byRole = new Map<string, number>();
  for (const message of event.messages) {
    byRole.set(message.role, (byRole.get(message.role) ?? 0) + approxTokens(message.content));
  }
  const toolSchemaTokens = approxTokens(toolsJson);
  const total = [...byRole.values()].reduce((a, b) => a + b, 0) + toolSchemaTokens;
  const breakdown = [...byRole.entries()]
    .map(([role, tokens]) => `${role} ${formatTokens(tokens)}`)
    .concat(`schemas ${formatTokens(toolSchemaTokens)}`)
    .join(' · ');

  const root = el('details', 'prompt-turn');
  root.append(
    el('summary', '', `[turn ${event.turn}] → LLM prompt ~${formatTokens(total)} tok (${breakdown})`),
  );
  event.messages.forEach((message, index) => root.append(describeMessage(message, index)));
  root.append(renderSection(`tool schemas (${event.tools.length}) · ~${formatTokens(toolSchemaTokens)} tok`, toolsJson));
  return root;
}
