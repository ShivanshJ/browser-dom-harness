import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BrowserDomController,
  BrowserDomHarness,
  LocalToolTransport,
  MemoryActionCache,
  type HarnessEvent,
  type LlmClient,
} from '../src/index.js';
import { buildCachedSteps, defaultCacheKey } from '../src/core/action-cache.js';
import { createDemoApiHandlers } from './helpers/demo-api.js';
import { mountDemoApp } from '../demo/main.js';
import { createScriptedDemoLlm } from './helpers/scripted-llm.js';
import { installLayoutBoxMocks } from './helpers/layout.js';

describe('action cache (demo app, real page-controller)', () => {
  let controller: BrowserDomController;
  let store: MemoryActionCache;

  beforeEach(() => {
    document.body.innerHTML = '';
    document.documentElement.removeAttribute('data-theme');
    window.history.replaceState({}, '', '/dashboard');
    installLayoutBoxMocks();
    store = new MemoryActionCache();
  });
  afterEach(() => {
    controller?.dispose();
    vi.restoreAllMocks();
  });

  function setup(llm: LlmClient = createScriptedDemoLlm()) {
    const mount = document.createElement('div');
    document.body.appendChild(mount);
    const demo = mountDemoApp(mount);
    controller = new BrowserDomController({ navigate: (p) => demo.navigate(p), settleQuietMs: 0 });
    const complete = vi.fn(llm.complete.bind(llm));
    const harness = new BrowserDomHarness({
      llm: { complete },
      transport: new LocalToolTransport(controller),
      apiHandlers: createDemoApiHandlers(),
      actionCache: { store },
    });
    const events: HarnessEvent[] = [];
    harness.subscribe((e) => events.push(e));
    return { harness, complete, events };
  }

  const isDark = () => document.getElementById('dark-mode-switch')?.getAttribute('aria-checked') === 'true';
  const url = () => window.location.href;

  it('stores a successful run, then replays it with zero LLM calls', async () => {
    const first = setup();
    await first.harness.run('switch to dark mode', { currentUrl: url() });
    expect(isDark()).toBe(true);
    expect(first.events.some((e) => e.type === 'cache' && e.status === 'stored')).toBe(true);

    document.body.innerHTML = '';
    document.documentElement.removeAttribute('data-theme');
    controller.dispose();
    const second = setup();
    expect(isDark()).toBe(false);
    const result = await second.harness.run('Switch to dark mode!', { currentUrl: url() });

    expect(result.cacheHit).toBe(true);
    expect(second.complete).not.toHaveBeenCalled();
    expect(isDark()).toBe(true);
  });

  it('does not flip a toggle back when the replayed end state already holds', async () => {
    const first = setup();
    await first.harness.run('switch to dark mode', { currentUrl: url() });
    const again = await first.harness.run('switch to dark mode', { currentUrl: url() });
    expect(again.cacheHit).toBe(true);
    expect(isDark()).toBe(true);
  });

  it('drops a stale entry and hands over to the LLM with the replay in its history', async () => {
    store.set(defaultCacheKey('switch to dark mode', url())!, {
      reply: 'done',
      createdAt: 0,
      steps: [{ tool: 'dom_action', args: { op: 'click' }, locator: { role: 'button', name: 'Gone Button' } }],
    });
    const { harness, complete, events } = setup();
    const result = await harness.run('switch to dark mode', { currentUrl: url() });

    expect(events.some((e) => e.type === 'cache' && e.status === 'miss')).toBe(true);
    expect(complete).toHaveBeenCalled();
    expect(result.cacheHit).toBeUndefined();
    expect(isDark()).toBe(true);
    const firstPrompt = complete.mock.calls[0][0].messages;
    expect(firstPrompt.some((m) => m.role === 'tool' && m.content.includes('ELEMENT_NOT_FOUND'))).toBe(true);
  });
});

describe('buildCachedSteps', () => {
  const ok = (result: unknown, changed = true) => ({ ok: true as const, result, changed });
  it('refuses runs that called an API (answers go stale) or tripped the loop guard', () => {
    expect(buildCachedSteps([{ call: { id: '1', name: 'call_api', arguments: {} }, result: ok({}) }])).toBeNull();
    expect(
      buildCachedSteps([
        { call: { id: '1', name: 'dom_action', arguments: { op: 'click' } }, result: { ok: false, errorCode: 'LOOP_DETECTED', error: '' } },
      ]),
    ).toBeNull();
  });
  it('keeps only steps that made progress, as locators without indices', () => {
    const element = { role: 'button', name: 'Save', state: {} };
    const steps = buildCachedSteps([
      { call: { id: '1', name: 'dom_action', arguments: { op: 'click', index: 4 } }, result: ok({ element }, false) },
      { call: { id: '2', name: 'dom_action', arguments: { op: 'click', index: 4 } }, result: ok({ element }) },
    ]);
    expect(steps).toEqual([{ tool: 'dom_action', args: { op: 'click' }, locator: { role: 'button', name: 'Save' }, expectedState: {} }]);
  });

  it('refuses to cache runs with drag_and_drop, filter_view, custom tools, targeted press_key, or password inputs', () => {
    const btn = { role: 'button', name: 'Go', state: {} };
    const clickCall = { call: { id: '1', name: 'dom_action', arguments: { op: 'click', index: 1 } }, result: ok({ element: btn }) };

    expect(
      buildCachedSteps([
        clickCall,
        { call: { id: '2', name: 'dom_action', arguments: { op: 'drag_and_drop', index: 1, targetIndex: 2 } }, result: ok({}) },
      ]),
    ).toBeNull();
    expect(
      buildCachedSteps([
        clickCall,
        { call: { id: '2', name: 'filter_view', arguments: { keepIndices: [1] } }, result: ok({}) },
      ]),
    ).toBeNull();
    expect(
      buildCachedSteps([
        clickCall,
        { call: { id: '2', name: 'archive_card', arguments: { id: 'c1' } }, result: ok({}) },
      ]),
    ).toBeNull();
    expect(
      buildCachedSteps([
        clickCall,
        { call: { id: '2', name: 'dom_action', arguments: { op: 'press_key', index: 1, value: 'Enter' } }, result: ok({}) },
      ]),
    ).toBeNull();
    expect(
      buildCachedSteps([
        {
          call: { id: '1', name: 'dom_action', arguments: { op: 'input', index: 1, value: 's3cr3t' } },
          result: ok({ element: { role: 'textbox', name: 'Password', state: { value: '••••' } } }),
        },
      ]),
    ).toBeNull();
  });

  it('distinguishes negative numbers, decimals, query params, and hash routes in defaultCacheKey', () => {
    expect(defaultCacheKey('set price to -5', 'https://app.test/a')).not.toBe(
      defaultCacheKey('set price to 5', 'https://app.test/a'),
    );
    expect(defaultCacheKey('open settings', 'https://app.test/#/billing')).not.toBe(
      defaultCacheKey('open settings', 'https://app.test/#/account'),
    );
    expect(defaultCacheKey('open settings', 'https://app.test/app?tab=a')).not.toBe(
      defaultCacheKey('open settings', 'https://app.test/app?tab=b'),
    );
  });
});
