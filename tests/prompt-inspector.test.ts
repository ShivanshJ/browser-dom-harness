import { describe, expect, it } from 'vitest';
import { renderPromptInspector } from '../demo/prompt-inspector.js';

describe('renderPromptInspector', () => {
  it('unpacks the DOM snapshot from tool JSON and marks pruned snapshots', () => {
    const live = JSON.stringify({ ok: true, result: {}, snapshot: { url: 'u', content: '[1]<button>Dark />\n[2]<a>Rules />' } });
    const pruned = JSON.stringify({ ok: true, snapshot: { url: 'u', content: '[previous DOM snapshot omitted — use latest snapshot]' } });
    const node = renderPromptInspector({
      type: 'llm_request',
      turn: 2,
      messages: [
        { role: 'system', content: 'rules' },
        { role: 'user', content: 'dark mode' },
        { role: 'tool', toolName: 'inspect_dom', toolCallId: 'a', content: pruned },
        { role: 'tool', toolName: 'dom_action', toolCallId: 'b', content: live },
      ],
      tools: [{ name: 'inspect_dom', description: 'd', parameters: {} }],
    });

    expect(node.querySelector('summary')?.textContent).toMatch(/turn 2.*system.*tool.*schemas/);
    expect(node.querySelectorAll('.prompt-msg.is-pruned')).toHaveLength(1);
    const pres = [...node.querySelectorAll('pre')].map((p) => p.textContent);
    expect(pres).toContain('[1]<button>Dark />\n[2]<a>Rules />');
  });
});
