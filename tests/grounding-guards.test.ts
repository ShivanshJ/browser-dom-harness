import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BrowserDomController,
  type PageControllerLike,
} from '../src/browser/dom-controller.js';
import { detectLoopBlock, type ToolCallOutcome } from '../src/core/context.js';
import { BrowserDomHarness } from '../src/core/loop.js';
import type {
  LlmClient,
  LlmResponse,
  ToolResult,
  ToolTransport,
} from '../src/core/types.js';

function mockPageController(
  elements: Map<number, HTMLElement>,
  buildContent: () => string,
): PageControllerLike & { clickElement: ReturnType<typeof vi.fn> } {
  return {
    getElementByIndex: (index) => elements.get(index) ?? null,
    getBrowserState: vi.fn(async () => ({
      url: window.location.href,
      title: 'Test',
      header: '',
      content: buildContent(),
      footer: '',
    })),
    clickElement: vi.fn(async (index: number) => {
      elements.get(index)?.click();
      return { success: true, message: `Clicked [${index}]` };
    }),
    inputText: vi.fn(async () => ({ success: true, message: 'typed' })),
    selectOption: vi.fn(async () => ({ success: true, message: 'selected' })),
    scroll: vi.fn(async () => ({ success: true, message: 'scrolled' })),
    dispose: vi.fn(),
  };
}

function renderThemeRadios(): {
  controller: BrowserDomController;
  pc: ReturnType<typeof mockPageController>;
} {
  document.body.innerHTML = `
    <button id="github">Connect your Github</button>
    <button id="light" role="radio" aria-checked="true">Light</button>
    <button id="dark" role="radio" aria-checked="false">Dark</button>
  `;
  const [github, light, dark] = ['github', 'light', 'dark'].map(
    (id) => document.getElementById(id) as HTMLElement,
  );
  for (const [self, other] of [
    [light, dark],
    [dark, light],
  ]) {
    self.addEventListener('click', () => {
      self.setAttribute('aria-checked', 'true');
      other.setAttribute('aria-checked', 'false');
    });
  }
  const pc = mockPageController(
    new Map([
      [1, github],
      [12, light],
      [13, dark],
    ]),
    () =>
      [github, light, dark]
        .map((el, i) => `[${[1, 12, 13][i]}]<button aria-checked=${el.getAttribute('aria-checked')}>${el.textContent} />`)
        .join('\n'),
  );
  const controller = new BrowserDomController({ pageController: pc, settleQuietMs: 0 });
  return { controller, pc };
}

describe('DOM grounding guards', () => {
  let controller: BrowserDomController;
  let pc: ReturnType<typeof mockPageController>;

  beforeEach(() => {
    ({ controller, pc } = renderThemeRadios());
  });
  afterEach(() => {
    controller.dispose();
    vi.restoreAllMocks();
  });

  it('reports the concrete state change of the clicked element', async () => {
    const res = await controller.domAction({ op: 'click', index: 13 });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect((res.result as { effect: string }).effect).toMatch(/aria-checked: false → true/);
    }
  });

  it('does not click a radio that is already selected and says the goal may be met', async () => {
    const res = await controller.domAction({ op: 'click', index: 12 });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.changed).toBe(false);
      expect((res.result as { effect: string }).effect).toMatch(/already selected/);
    }
    expect(pc.clickElement).not.toHaveBeenCalled();
  });
});

describe('detectLoopBlock', () => {
  const click = (index: number, changed = true): ToolCallOutcome => ({
    name: 'dom_action',
    argsKey: JSON.stringify({ index, op: 'click' }),
    ok: true,
    changed,
  });
  const next = (index: number) => ({ name: 'dom_action', argsKey: JSON.stringify({ index, op: 'click' }) });
  const inspect: ToolCallOutcome = { name: 'get_current_page', argsKey: '{}', ok: true };

  it('blocks the 4th call of a Dark/Light flip-flop even when every click changed the DOM', () => {
    expect(detectLoopBlock([click(13), click(12)], next(13))).toBeNull();
    expect(detectLoopBlock([click(13), click(12), click(13)], next(12))?.reason).toMatch(/A→B→A→B/);
  });

  it('sees through interleaved read-only calls', () => {
    expect(detectLoopBlock([click(13), inspect, click(12), inspect, click(13), inspect], next(12))).not.toBeNull();
  });

  it('blocks an identical no-progress call after three attempts, not before', () => {
    expect(detectLoopBlock([click(13, false), click(13, false)], next(13))).toBeNull();
    expect(
      detectLoopBlock([click(13, false), click(13, false), click(13, false)], next(13))?.reason,
    ).toMatch(/3 times/);
  });

  it('never blocks read-only tools', () => {
    expect(detectLoopBlock([inspect, inspect, inspect], { name: 'get_current_page', argsKey: '{}' })).toBeNull();
  });

  it('allows repeating A→B→A→B sequences when each step advances to a new DOM hash', () => {
    const step = (index: number, snapshotHash: string): ToolCallOutcome => ({
      name: 'dom_action',
      argsKey: JSON.stringify({ index, op: 'click' }),
      ok: true,
      changed: true,
      snapshotHash,
    });
    // Deleting row [5] -> confirming [20] -> deleting next row [5] -> confirming [20]
    expect(
      detectLoopBlock([step(5, 'h1'), step(20, 'h2'), step(5, 'h3')], next(20)),
    ).toBeNull();
    // True oscillation back to h1 IS still blocked
    expect(
      detectLoopBlock([step(13, 'h1'), step(12, 'h2'), step(13, 'h1')], next(12))?.reason,
    ).toMatch(/A→B→A→B/);
  });
});

describe('harness loop', () => {
  it('stops the toggle oscillation from the field log without executing the 4th click', async () => {
    const transport: ToolTransport = {
      executeBrowserTool: vi.fn(async (): Promise<ToolResult> => ({ ok: true, result: {}, changed: true })),
    };
    const clicks = [13, 12, 13, 12];
    let turn = 0;
    const llm: LlmClient = {
      complete: async (): Promise<LlmResponse> => {
        const index = clicks[turn];
        turn++;
        return index === undefined
          ? { content: 'Dark mode is on.', toolCalls: [] }
          : {
              content: '',
              toolCalls: [{ id: `c${turn}`, name: 'dom_action', arguments: { op: 'click', index } }],
            };
      },
    };
    const harness = new BrowserDomHarness({ llm, transport });
    const result = await harness.run('dark mode');

    expect(transport.executeBrowserTool).toHaveBeenCalledTimes(3);
    const last = JSON.parse(result.messages.filter((m) => m.role === 'tool').at(-1)!.content);
    expect(last.errorCode).toBe('LOOP_DETECTED');
  });
});

describe('llm_request event', () => {
  it('emits the exact messages and tools passed to the LLM each turn', async () => {
    const seen: unknown[] = [];
    const llm: LlmClient = {
      complete: async (input) => {
        seen.push(input.messages);
        return { content: 'hi', toolCalls: [], usage: { promptTokens: 10 } };
      },
    };
    const transport: ToolTransport = { executeBrowserTool: vi.fn() };
    const harness = new BrowserDomHarness({ llm, transport });
    const events: Array<{ type: string; messages?: unknown; usage?: unknown }> = [];
    harness.subscribe((e) => events.push(e as never));
    await harness.run('hello', { currentUrl: 'https://app.test/' });

    const request = events.find((e) => e.type === 'llm_request');
    expect(request?.messages).toBe(seen[0]);
    expect(events.find((e) => e.type === 'assistant_message')?.usage).toEqual({ promptTokens: 10 });
  });
});
