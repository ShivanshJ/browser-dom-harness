import { describe, expect, it } from 'vitest';
import { renderPromptBody, summarizePromptTokens } from '../demo/prompt-inspector.js';

describe('prompt inspector', () => {
  it('unpacks the DOM snapshot from tool JSON, marks pruned snapshots, and summarizes tokens', () => {
    const live = JSON.stringify({ ok: true, result: {}, snapshot: { url: 'u', content: '[1]<button>Dark />\n[2]<a>Rules />' } });
    const pruned = JSON.stringify({ ok: true, snapshot: { url: 'u', content: '[previous DOM snapshot omitted — use latest snapshot]' } });
    const event = {
      type: 'llm_request' as const,
      turn: 2,
      messages: [
        { role: 'system' as const, content: 'rules' },
        { role: 'user' as const, content: 'dark mode' },
        { role: 'tool' as const, toolName: 'get_current_page', toolCallId: 'a', content: pruned },
        { role: 'tool' as const, toolName: 'dom_action', toolCallId: 'b', content: live },
      ],
      tools: [{ name: 'get_current_page', description: 'd', parameters: {} }],
    };

    const summary = summarizePromptTokens(event);
    expect(summary.parts.map((p) => p.label)).toEqual(['system', 'user', 'tool', 'schemas']);
    expect(summary.total).toBeGreaterThan(0);

    const body = renderPromptBody(event);
    expect(body.querySelectorAll('.prompt-msg.is-pruned')).toHaveLength(1);
    const pres = [...body.querySelectorAll('pre')].map((p) => p.textContent);
    expect(pres).toContain('[1]<button>Dark />\n[2]<a>Rules />');
  });
});
