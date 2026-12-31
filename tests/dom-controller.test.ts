import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BrowserDomController,
  type PageControllerLike,
} from '../src/browser/dom-controller.js';
import { NavigatorController } from '../src/browser/navigator-controller.js';

function setLayoutBox(el: HTMLElement, width = 100, height = 32): void {
  Object.defineProperty(el, 'offsetWidth', { configurable: true, value: width });
  Object.defineProperty(el, 'offsetHeight', { configurable: true, value: height });
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    x: 10,
    y: 10,
    left: 10,
    top: 10,
    width,
    height,
    right: 10 + width,
    bottom: 10 + height,
    toJSON: () => ({}),
  });
}

function findSnapshotLine(content: string, id: string): string | undefined {
  return content.split('\n').find((line) => line.includes(`id=${id}`));
}

function findSnapshotIndex(content: string, id: string): number | undefined {
  const line = findSnapshotLine(content, id);
  const match = line ? /\[(\d+)\]/.exec(line) : null;
  return match ? Number.parseInt(match[1], 10) : undefined;
}

function createMockPageController(
  elements: Map<number, HTMLElement>,
  buildContent: () => string,
): PageControllerLike & {
  clickElement: ReturnType<typeof vi.fn>;
  inputText: ReturnType<typeof vi.fn>;
  selectOption: ReturnType<typeof vi.fn>;
  scroll: ReturnType<typeof vi.fn>;
  getBrowserState: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
} {
  return {
    getElementByIndex: (index: number) => elements.get(index) ?? null,
    getBrowserState: vi.fn(async () => ({
      url: window.location.href,
      title: document.title || 'Test App',
      header: 'Page info',
      content: buildContent(),
      footer: '[End of page]',
    })),
    clickElement: vi.fn(async (index: number) => {
      const el = elements.get(index);
      el?.click();
      return { success: true, message: `Clicked [${index}]` };
    }),
    inputText: vi.fn(async (index: number, text: string) => {
      const el = elements.get(index) as HTMLInputElement | undefined;
      if (el) {
        el.value = text;
      }
      return { success: true, message: `Typed "${text}"` };
    }),
    selectOption: vi.fn(async (index: number, optionText: string) => {
      return { success: true, message: `Selected "${optionText}" on [${index}]` };
    }),
    scroll: vi.fn(async () => ({ success: true, message: 'Scrolled' })),
    dispose: vi.fn(),
  };
}

describe('BrowserDomController and NavigatorController', () => {
  const controllersToDispose: BrowserDomController[] = [];

  beforeEach(() => {
    document.body.innerHTML = '';
    document.title = 'Acme Test';
    window.history.replaceState({}, '', '/dashboard');
  });

  afterEach(() => {
    while (controllersToDispose.length > 0) {
      controllersToDispose.pop()?.dispose();
    }
    vi.restoreAllMocks();
  });

  it('refuses disabled buttons and aria-disabled controls without invoking clickElement', async () => {
    document.body.innerHTML = `
      <button id="save" disabled>Save</button>
      <button id="submit" aria-disabled="true">Submit</button>
    `;
    const save = document.getElementById('save') as HTMLButtonElement;
    const submit = document.getElementById('submit') as HTMLButtonElement;
    const mockPc = createMockPageController(
      new Map([
        [0, save],
        [1, submit],
      ]),
      () => '[0]<button id=save disabled=true>Save />\n[1]<button id=submit aria-disabled=true>Submit />',
    );

    const controller = new BrowserDomController({
      pageController: mockPc,
      settleQuietMs: 0,
    });
    controllersToDispose.push(controller);

    const res1 = await controller.domAction({ op: 'click', index: 0 });
    expect(res1.ok).toBe(false);
    if (!res1.ok) {
      expect(res1.errorCode).toBe('ELEMENT_DISABLED');
      expect(res1.snapshot?.content).toContain('Save');
    }

    const res2 = await controller.domAction({ op: 'click', index: 1 });
    expect(res2.ok).toBe(false);
    if (!res2.ok) {
      expect(res2.errorCode).toBe('ELEMENT_DISABLED');
    }

    expect(mockPc.clickElement).not.toHaveBeenCalled();
  });

  it('clicks enabled button, waits for settle, and tracks changed boolean accurately', async () => {
    document.body.innerHTML = '<button id="toggle">Off</button><div id="status">light</div>';
    const toggle = document.getElementById('toggle') as HTMLButtonElement;
    const status = document.getElementById('status') as HTMLDivElement;

    let clickedOnce = false;
    toggle.addEventListener('click', () => {
      if (!clickedOnce) {
        clickedOnce = true;
        setTimeout(() => {
          toggle.textContent = 'On';
          status.textContent = 'dark';
        }, 15);
      }
    });

    const mockPc = createMockPageController(
      new Map([[0, toggle]]),
      () => `[0]<button id=toggle>${toggle.textContent} />\n${status.textContent}`,
    );

    const controller = new BrowserDomController({
      pageController: mockPc,
      settleQuietMs: 30,
      settleMaxMs: 250,
    });
    controllersToDispose.push(controller);

    const initial = await controller.inspectDom();
    expect(initial.ok).toBe(true);

    const firstClick = await controller.domAction({ op: 'click', index: 0 });
    expect(firstClick.ok).toBe(true);
    if (firstClick.ok) {
      expect(firstClick.changed).toBe(true);
      expect(firstClick.snapshot?.content).toContain('dark');
    }

    const secondClick = await controller.domAction({ op: 'click', index: 0 });
    expect(secondClick.ok).toBe(true);
    if (secondClick.ok) {
      expect(secondClick.changed).toBe(false);
    }
    expect(mockPc.clickElement).toHaveBeenCalledTimes(2);
  });

  it('returns ELEMENT_NOT_FOUND for out-of-range indices without throwing', async () => {
    document.body.innerHTML = '<button id="only">Only</button>';
    const only = document.getElementById('only') as HTMLButtonElement;
    const mockPc = createMockPageController(
      new Map([[0, only]]),
      () => '[0]<button id=only>Only />',
    );

    const controller = new BrowserDomController({
      pageController: mockPc,
      settleQuietMs: 0,
    });
    controllersToDispose.push(controller);

    await controller.inspectDom();
    const res = await controller.domAction({ op: 'click', index: 99 });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errorCode).toBe('ELEMENT_NOT_FOUND');
      expect(res.snapshot?.content).toContain('Only');
    }
    expect(mockPc.clickElement).not.toHaveBeenCalled();
  });

  it('excludes [data-dom-harness-ignore] containers, excludeSelectors, and NavigatorController overlays from indexing', async () => {
    document.body.innerHTML = `
      <main>
        <button id="primary-btn">App Action</button>
      </main>
      <aside id="chat-widget" data-dom-harness-ignore="true">
        <p>Chat Assistant Ready</p>
        <input id="chat-input" placeholder="Ask..." />
        <button id="chat-send">Send</button>
      </aside>
      <div class="debug-panel">
        <button id="debug-btn">Debug</button>
      </div>
    `;
    for (const el of document.querySelectorAll<HTMLElement>('button, input, aside, main, .debug-panel, p')) {
      setLayoutBox(el);
    }

    const controller = new BrowserDomController({
      excludeSelectors: ['.debug-panel'],
      snapshotFormat: 'raw',
      settleQuietMs: 0,
    });
    controllersToDispose.push(controller);

    const snap1 = await controller.inspectDom();
    expect(snap1.ok).toBe(true);
    if (snap1.ok) {
      expect(snap1.snapshot?.content).toContain('[0]<button id=primary-btn>App Action');
      expect(snap1.snapshot?.content).not.toContain('Send');
      expect(snap1.snapshot?.content).not.toContain('Chat Assistant Ready');
      expect(snap1.snapshot?.content).not.toContain('Debug');
    }

    const hl = await controller.highlight(0, 'Click here');
    expect(hl.ok).toBe(true);

    const snap2 = await controller.inspectDom();
    expect(snap2.ok).toBe(true);
    if (snap2.ok) {
      expect(snap2.snapshot?.content).toContain('App Action');
      expect(snap2.snapshot?.content).not.toContain('Click here');
    }

    const outOfRange = await controller.domAction({ op: 'click', index: 1 });
    expect(outOfRange.ok).toBe(false);
    if (!outOfRange.ok) {
      expect(outOfRange.errorCode).toBe('ELEMENT_NOT_FOUND');
    }
  });

  it('includes non-ignored disabled controls in snapshots via interactiveWhitelist', async () => {
    document.body.innerHTML = `
      <button id="save-btn" disabled>Save</button>
      <button id="aria-btn" aria-disabled="true">Submit</button>
      <div data-dom-harness-ignore="true">
        <button id="ignored-disabled" disabled>Hidden</button>
      </div>
    `;
    for (const el of document.querySelectorAll<HTMLElement>('button, div')) {
      setLayoutBox(el);
    }

    const controller = new BrowserDomController({ settleQuietMs: 0, snapshotFormat: 'raw' });
    controllersToDispose.push(controller);

    const snap = await controller.inspectDom();
    expect(snap.ok).toBe(true);
    if (snap.ok) {
      expect(snap.snapshot?.content).toContain('id=save-btn');
      expect(snap.snapshot?.content).toContain('disabled');
      expect(snap.snapshot?.content).toContain('id=aria-btn');
      expect(snap.snapshot?.content).toContain('aria-disabled=true');
      expect(snap.snapshot?.content).not.toContain('ignored-disabled');
    }

    const clickDisabled = await controller.domAction({ op: 'click', index: 0 });
    expect(clickDisabled.ok).toBe(false);
    if (!clickDisabled.ok) {
      expect(clickDisabled.errorCode).toBe('ELEMENT_DISABLED');
    }
  });

  describe('real PageController disabled-control visibility', () => {
    const disabledFixtures: Array<{ name: string; html: string }> = [
      {
        name: 'button inside <fieldset disabled>',
        html: '<fieldset disabled><button id="target">Fieldset Save</button></fieldset>',
      },
      {
        name: '<button inert>',
        html: '<button id="target" inert>Inert Save</button>',
      },
      {
        name: 'button inside <div inert>',
        html: '<div inert><button id="target">Inert Child Save</button></div>',
      },
      {
        name: 'button with pointer-events: none; cursor: not-allowed',
        html: '<button id="target" style="pointer-events: none; cursor: not-allowed">Blocked Save</button>',
      },
    ];

    for (const fixture of disabledFixtures) {
      it(`shows ${fixture.name} in the snapshot and refuses clicks with ELEMENT_DISABLED`, async () => {
        document.body.innerHTML = `<main>${fixture.html}</main>`;
        for (const el of document.querySelectorAll<HTMLElement>('main, main *')) {
          setLayoutBox(el);
        }
        const target = document.getElementById('target') as HTMLButtonElement;
        const clickSpy = vi.fn();
        target.addEventListener('click', clickSpy);

        const controller = new BrowserDomController({ settleQuietMs: 0, snapshotFormat: 'raw' });
        controllersToDispose.push(controller);

        const snap = await controller.inspectDom();
        const content = snap.ok ? (snap.snapshot?.content ?? '') : '';
        const index = findSnapshotIndex(content, 'target');
        expect(index, `snapshot content:\n${content}`).toBeTypeOf('number');

        const click = await controller.domAction({ op: 'click', index });
        expect(click).toMatchObject({ ok: false, errorCode: 'ELEMENT_DISABLED' });
        expect(clickSpy).not.toHaveBeenCalled();
      });
    }

    it('does not annotate an enabled control whose id merely contains "disabled"', async () => {
      document.body.innerHTML = '<main><button id="disabled-btn">Go</button></main>';
      for (const el of document.querySelectorAll<HTMLElement>('main, main *')) {
        setLayoutBox(el);
      }
      const controller = new BrowserDomController({ settleQuietMs: 0, snapshotFormat: 'raw' });
      controllersToDispose.push(controller);

      const snap = await controller.inspectDom();
      const line = snap.ok ? findSnapshotLine(snap.snapshot?.content ?? '', 'disabled-btn') : undefined;
      expect(line).toBeDefined();
      expect(line).not.toMatch(/\sdisabled=/);
    });

    it('annotates disabled=true on a disabled control whose id contains "disabled"', async () => {
      document.body.innerHTML = '<main><button id="disabled-btn" disabled>Go</button></main>';
      for (const el of document.querySelectorAll<HTMLElement>('main, main *')) {
        setLayoutBox(el);
      }
      const controller = new BrowserDomController({ settleQuietMs: 0, snapshotFormat: 'raw' });
      controllersToDispose.push(controller);

      const snap = await controller.inspectDom();
      const line = snap.ok ? findSnapshotLine(snap.snapshot?.content ?? '', 'disabled-btn') : undefined;
      expect(line).toMatch(/\sdisabled=true/);
    });
  });

  it('dispatches keydown and keyup on press_key and avoids ignored activeElement', async () => {
    document.body.innerHTML = `
      <div id="modal" role="dialog">Open Modal</div>
      <div data-dom-harness-ignore="true"><button id="chat-focus">Chat</button></div>
    `;
    const events: string[] = [];
    document.body.addEventListener('keydown', (e) => {
      events.push(`down:${e.key}`);
      if (e.key === 'Escape') {
        document.getElementById('modal')?.remove();
      }
    });
    document.body.addEventListener('keyup', (e) => {
      events.push(`up:${e.key}`);
    });

    const chatFocus = document.getElementById('chat-focus') as HTMLButtonElement;
    chatFocus.focus();

    const mockPc = createMockPageController(
      new Map(),
      () => document.getElementById('modal')?.textContent ?? 'Closed',
    );
    const controller = new BrowserDomController({
      pageController: mockPc,
      settleQuietMs: 0,
    });
    controllersToDispose.push(controller);

    await controller.inspectDom();
    const res = await controller.domAction({ op: 'press_key', value: 'Escape' });
    expect(res.ok).toBe(true);
    expect(events).toEqual(['down:Escape', 'up:Escape']);
    if (res.ok) {
      expect(res.changed).toBe(true);
      expect(res.snapshot?.content).toBe('Closed');
    }
  });

  it('navigates via custom callback or history.pushState + popstate fallback', async () => {
    const customNav = vi.fn(async (path: string) => {
      window.history.pushState({}, '', path);
      document.body.innerHTML = '<h1>Custom Settings</h1>';
    });
    const mockPc1 = createMockPageController(new Map(), () => document.body.textContent ?? '');
    const c1 = new BrowserDomController({
      pageController: mockPc1,
      navigate: customNav,
      settleQuietMs: 0,
    });
    controllersToDispose.push(c1);

    const res1 = await c1.navigate('/settings');
    expect(customNav).toHaveBeenCalledWith('/settings');
    expect(res1.ok).toBe(true);
    if (res1.ok) {
      expect(res1.result.path).toBe('/settings');
      expect(res1.result.url).toContain('/settings');
      expect(res1.snapshot?.content).toContain('Custom Settings');
    }

    const popSpy = vi.fn();
    window.addEventListener('popstate', popSpy);
    const mockPc2 = createMockPageController(new Map(), () => 'Fallback');
    const c2 = new BrowserDomController({
      pageController: mockPc2,
      settleQuietMs: 0,
    });
    controllersToDispose.push(c2);

    const res2 = await c2.navigate('/billing');
    expect(res2.ok).toBe(true);
    expect(popSpy).toHaveBeenCalled();
    if (res2.ok) {
      expect(res2.result.url).toContain('/billing');
    }
  });

  it('renders NavigatorController highlight overlay with data-dom-harness-ignore and disposes cleanly', async () => {
    document.body.innerHTML = '<button id="dark-btn">Dark Mode</button>';
    const btn = document.getElementById('dark-btn') as HTMLButtonElement;
    setLayoutBox(btn);

    const nav = new NavigatorController();
    const mockPc = createMockPageController(
      new Map([[0, btn]]),
      () => '[0]<button id=dark-btn>Dark Mode />',
    );
    const controller = new BrowserDomController({
      pageController: mockPc,
      navigatorController: nav,
      settleQuietMs: 0,
    });

    const res = await controller.highlight(0, 'Click here <script>alert(1)</script>');
    expect(res.ok).toBe(true);

    const ignoredNodes = document.querySelectorAll('[data-dom-harness-ignore="true"]');
    expect(ignoredNodes.length).toBeGreaterThan(0);
    const rootOverlay = ignoredNodes[0] as HTMLElement;
    expect(rootOverlay.textContent).toContain('Click here <script>alert(1)</script>');
    expect(rootOverlay.querySelector('script')).toBeNull();

    for (const node of [rootOverlay, ...rootOverlay.querySelectorAll('*')]) {
      expect(node.getAttribute('data-dom-harness-ignore')).toBe('true');
    }

    controller.dispose();
    expect(document.querySelectorAll('[data-dom-harness-ignore="true"]').length).toBe(0);
  });

  it('guards readonly input, disabled select, scroll, and navigation errors cleanly', async () => {
    document.body.innerHTML = `
      <input id="ro" readonly value="locked" />
      <select id="plan" disabled><option>Free</option><option>Pro</option></select>
      <div data-dom-harness-ignore="true"><button id="chat-btn">Chat</button></div>
    `;
    const ro = document.getElementById('ro') as HTMLInputElement;
    const plan = document.getElementById('plan') as HTMLSelectElement;
    const chatBtn = document.getElementById('chat-btn') as HTMLButtonElement;

    const mockPc = createMockPageController(
      new Map<number, HTMLElement>([
        [0, ro],
        [1, plan],
        [2, chatBtn],
      ]),
      () => '[0]<input id=ro readonly=true />\n[1]<select id=plan disabled=true />',
    );
    const controller = new BrowserDomController({
      pageController: mockPc,
      navigate: async () => {
        throw new Error('Route blocked');
      },
      settleQuietMs: 0,
    });
    controllersToDispose.push(controller);

    const roRes = await controller.domAction({ op: 'input', index: 0, value: 'new' });
    expect(roRes.ok).toBe(false);
    if (!roRes.ok) {
      expect(roRes.errorCode).toBe('ELEMENT_READONLY');
    }
    expect(mockPc.inputText).not.toHaveBeenCalled();

    const selectRes = await controller.domAction({ op: 'select', index: 1, value: 'Pro' });
    expect(selectRes.ok).toBe(false);
    if (!selectRes.ok) {
      expect(selectRes.errorCode).toBe('ELEMENT_DISABLED');
    }
    expect(mockPc.selectOption).not.toHaveBeenCalled();

    const ignoredClick = await controller.domAction({ op: 'click', index: 2 });
    expect(ignoredClick.ok).toBe(false);
    if (!ignoredClick.ok) {
      expect(ignoredClick.errorCode).toBe('ELEMENT_NOT_FOUND');
    }
    expect(mockPc.clickElement).not.toHaveBeenCalled();

    const scrollRes = await controller.domAction({ op: 'scroll', direction: 'down', pages: 2 });
    expect(scrollRes.ok).toBe(true);
    expect(mockPc.scroll).toHaveBeenCalledWith({ down: true, numPages: 2, index: undefined });

    const navErr = await controller.navigate('/broken');
    expect(navErr.ok).toBe(false);
    if (!navErr.ok) {
      expect(navErr.errorCode).toBe('NAVIGATION_ERROR');
      expect(navErr.error).toContain('Route blocked');
    }
  });

  it('replaces prior NavigatorController overlays and supports durationMs auto-clear', () => {
    vi.useFakeTimers();
    try {
      document.body.innerHTML = '<button id="a">A</button><button id="b">B</button>';
      const a = document.getElementById('a') as HTMLButtonElement;
      const b = document.getElementById('b') as HTMLButtonElement;
      setLayoutBox(a);
      setLayoutBox(b);

      const nav = new NavigatorController();
      nav.highlight(a, 'First', { durationMs: 200 });
      nav.highlight(b, 'Second', { durationMs: 200 });

      const overlays = document.querySelectorAll('[data-dom-harness-navigator="true"]');
      expect(overlays.length).toBe(1);
      expect(overlays[0].textContent).toBe('Second');

      vi.advanceTimersByTime(200);
      expect(document.querySelectorAll('[data-dom-harness-navigator="true"]').length).toBe(0);
      nav.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps DOM settle at settleMaxMs under continuous mutations and validates bad args', async () => {
    document.body.innerHTML = '<button id="go">Go</button><div id="tick">0</div>';
    const go = document.getElementById('go') as HTMLButtonElement;
    const tick = document.getElementById('tick') as HTMLDivElement;

    let timer: ReturnType<typeof setInterval> | null = null;
    go.addEventListener('click', () => {
      let count = 0;
      timer = setInterval(() => {
        count += 1;
        tick.textContent = String(count);
      }, 10);
    });

    const mockPc = createMockPageController(
      new Map([[0, go]]),
      () => `[0]<button id=go>Go />\n${tick.textContent}`,
    );
    const controller = new BrowserDomController({
      pageController: mockPc,
      settleQuietMs: 40,
      settleMaxMs: 75,
    });
    controllersToDispose.push(controller);

    const start = Date.now();
    const res = await controller.domAction({ op: 'click', index: 0 });
    if (timer) clearInterval(timer);
    const elapsed = Date.now() - start;

    expect(res.ok).toBe(true);
    expect(elapsed).toBeLessThan(250);

    const missingIdx = await controller.domAction({ op: 'click' });
    expect(missingIdx).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });

    const missingVal = await controller.domAction({ op: 'input', index: 0 });
    expect(missingVal).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
  });

  it('re-matches replaced DOM nodes after click instead of falsely reporting "is gone from the page"', async () => {
    const nav = document.createElement('nav');
    document.body.append(nav);

    const elements = new Map<number, HTMLElement>();
    let activeTab = 'Profile';

    const renderNav = () => {
      nav.replaceChildren();
      ['Profile', 'Notifications'].forEach((name, idx) => {
        const btn = document.createElement('button');
        btn.textContent = name;
        if (name === activeTab) btn.className = 'active';
        btn.addEventListener('click', () => {
          activeTab = name;
          renderNav();
        });
        nav.append(btn);
        elements.set(idx, btn);
      });
    };
    renderNav();

    const mockPc = createMockPageController(
      elements,
      () => `[0]<button>Profile />\n[1]<button>Notifications />`,
    );
    const controller = new BrowserDomController({
      pageController: mockPc,
      settleQuietMs: 10,
      settleMaxMs: 50,
    });
    controllersToDispose.push(controller);

    await controller.inspectDom();
    const res = await controller.domAction({ op: 'click', index: 1 });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.result.effect).toContain('changed: active: ∅ → true');
      expect(res.result.effect).not.toContain('gone from the page');
      expect(res.result.element?.state).toMatchObject({ active: 'true' });
    }
  });

  it('masks password values in readElementState and reports changed=false when only "*" markers disappear', async () => {
    const pw = document.createElement('input');
    pw.type = 'password';
    pw.setAttribute('aria-label', 'Password');
    pw.value = 'super-secret-123';
    document.body.append(pw);

    let captureCount = 0;
    const mockPc = createMockPageController(
      new Map([[0, pw]]),
      () => (captureCount++ === 0 ? '*[0]<input type=password />' : '[0]<input type=password />'),
    );
    const controller = new BrowserDomController({
      pageController: mockPc,
      settleQuietMs: 0,
      settleMaxMs: 0,
    });
    controllersToDispose.push(controller);

    const first = await controller.inspectDom();
    expect(first.ok).toBe(true);

    // Clicking the password input without changing DOM should not leak value or report changed=true
    const clicked = await controller.domAction({ op: 'click', index: 0 });
    expect(clicked.ok).toBe(true);
    if (clicked.ok) {
      expect(clicked.changed).toBe(false);
      expect(clicked.result.effect).not.toContain('super-secret-123');
      expect(clicked.result.element?.state.value).toBe('••••');
    }
  });
});
