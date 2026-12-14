import type { ChatMessage, HarnessEvent } from '../src/index.js';

type LlmRequestEvent = Extract<HarnessEvent, { type: 'llm_request' }>;

const CHARS_PER_TOKEN = 4;
const PRUNED_MARKER = '[previous DOM snapshot omitted';

export function approxTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

export function formatTokens(tokens: number): string {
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

export interface PromptTokenSummary {
  total: number;
  parts: Array<{ label: string; tokens: number }>;
}

/** Rough per-role token breakdown of one LLM request; schemas are resent every turn. */
export function summarizePromptTokens(event: LlmRequestEvent): PromptTokenSummary {
  const byRole = new Map<string, number>();
  for (const message of event.messages) {
    byRole.set(message.role, (byRole.get(message.role) ?? 0) + approxTokens(message.content));
  }
  const parts = [...byRole.entries()].map(([label, tokens]) => ({ label, tokens }));
  parts.push({ label: 'schemas', tokens: approxTokens(JSON.stringify(event.tools, null, 2)) });
  return { total: parts.reduce((sum, part) => sum + part.tokens, 0), parts };
}

/** Every message and the tool schemas, as the model receives them. */
export function renderPromptBody(event: LlmRequestEvent): HTMLDivElement {
  const toolsJson = JSON.stringify(event.tools, null, 2);
  const body = el('div', 'prompt-body');
  event.messages.forEach((message, index) => body.append(describeMessage(message, index)));
  body.append(
    renderSection(
      `tool schemas (${event.tools.length}) · ~${formatTokens(approxTokens(toolsJson))} tok`,
      toolsJson,
    ),
  );
  return body;
}
