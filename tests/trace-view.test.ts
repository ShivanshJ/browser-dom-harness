import { beforeEach, describe, expect, it } from 'vitest';
import type { HarnessEvent, ToolCall, ToolResult } from '../src/index.js';
import { TraceView, summarizeCall, summarizeResult } from '../demo/trace-view.js';

const click: ToolCall = {
  id: 'c1',
  name: 'dom_action',
  arguments: { op: 'click', index: 4 },
};

const okResult: ToolResult = {
  ok: true,
  result: { op: 'click', message: 'Clicked', effect: '"Billing" is now selected' },
  changed: true,
};

const failure: ToolResult = {
  ok: false,
  errorCode: 'ELEMENT_DISABLED',
  error: 'Save is disabled',
};

function runEvents(): HarnessEvent[] {
  return [
    { type: 'run_start', userMessage: 'i wanna pay', plan: [] },
    { type: 'turn_start', turn: 1 },
    { type: 'assistant_message', turn: 1, content: '', toolCalls: [click], usage: { promptTokens: 500, completionTokens: 14, cachedTokens: 0 } },
    { type: 'tool_call', turn: 1, call: click },
    { type: 'tool_result', turn: 1, call: click, result: okResult },
    { type: 'turn_start', turn: 2 },
    { type: 'assistant_message', turn: 2, content: 'You are on Billing.', toolCalls: [], usage: { promptTokens: 700, completionTokens: 20, cachedTokens: 0 } },
    {
      type: 'run_complete',
      result: { reply: 'You are on Billing.', stopReason: 'completed', turns: 2, plan: [], messages: [] },
    },
  ];
}

describe('trace summaries', () => {
  it('describes calls compactly', () => {
    expect(summarizeCall(click)).toBe('click [4]');
    expect(summarizeCall({ id: 'a', name: 'get_current_page', arguments: { query: 'pay' } })).toBe('query "pay"');
    expect(summarizeCall({ id: 'a', name: 'get_current_page', arguments: {} })).toBe('full page');
    expect(summarizeCall({ id: 'a', name: 'navigate', arguments: { path: '/billing' } })).toBe('/billing');
  });

  it('describes results by tone', () => {
    expect(summarizeResult(click, okResult)).toEqual({
      text: '"Billing" is now selected · page changed',
      tone: 'ok',
    });
    expect(summarizeResult(click, failure)).toEqual({
      text: 'ELEMENT_DISABLED: Save is disabled',
      tone: 'error',
    });
  });
});

describe('TraceView', () => {
  let root: HTMLElement;
  let view: TraceView;

  beforeEach(() => {
    root = document.createElement('div');
    view = new TraceView(root);
  });

  it('shows an empty state before any run', () => {
    expect(root.querySelector('.trace-empty')).not.toBeNull();
  });

  it('groups a run into one card with a timeline of turns and tool steps', () => {
    runEvents().forEach((event) => view.push(event));

    expect(root.querySelector('.trace-empty')).toBeNull();
    expect(root.querySelectorAll('.trace-run')).toHaveLength(1);
    expect(root.querySelector('.trace-run-title')?.textContent).toBe('i wanna pay');
    expect(root.querySelectorAll('.trace-turn')).toHaveLength(2);
    expect(root.querySelector('.trace-step-tool')?.textContent).toBe('dom_action');
    expect(root.querySelector('.trace-dot')?.classList.contains('is-ok')).toBe(true);
    expect(root.querySelector('.trace-say.is-final')?.textContent).toBe('You are on Billing.');
  });

  it('summarises the finished run with status, turns, and token totals', () => {
    runEvents().forEach((event) => view.push(event));
    expect(root.querySelector('.trace-run-head .trace-chip')?.textContent).toBe('completed');
    expect(root.querySelector('.trace-run-meta')?.textContent).toMatch(/2 turns.*1\.2k in.*34 out/);
    expect(root.querySelector('.is-live')).toBeNull();
  });

  it('marks failed steps and opens their result', () => {
    view.push({ type: 'run_start', userMessage: 'save', plan: [] });
    view.push({ type: 'tool_call', turn: 1, call: click });
    view.push({ type: 'tool_result', turn: 1, call: click, result: failure });

    expect(root.querySelector('.trace-step.is-error')).not.toBeNull();
    expect(root.querySelector('.trace-step-outcome')?.textContent).toContain('ELEMENT_DISABLED');
    const resultFold = [...root.querySelectorAll<HTMLDetailsElement>('.trace-fold')].find(
      (fold) => fold.querySelector('summary')?.textContent === 'Result',
    );
    expect(resultFold?.open).toBe(true);
  });

  it('clears back to the empty state', () => {
    runEvents().forEach((event) => view.push(event));
    view.clear();
    expect(root.querySelectorAll('.trace-run')).toHaveLength(0);
    expect(root.querySelector('.trace-empty')).not.toBeNull();
  });
});
