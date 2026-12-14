import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BrowserDomController,
  BrowserDomHarness,
  LocalToolTransport,
  MemoryActionCache,
  type HarnessEvent,
  type LlmClient,
} from '../src/index.js';
import { buildCachedSteps } from '../src/core/action-cache.js';
import {
  compactSnapshotContent,
  describeCompactElement,
  fullSnapshotContent,
} from '../src/browser/compact-snapshot.js';
import { demoApps } from '../demo/main.js';
import { installLayoutBoxMocks } from './helpers/layout.js';

function findIndexInSnapshot(content: string, pattern: RegExp): number {
  for (const line of content.split('\n')) {
    if (pattern.test(line)) {
      const m = /^\s*\*?\[(\d+)\]/.exec(line);
      if (m) return Number(m[1]);
    }
  }
  throw new Error(`Pattern ${pattern} not found in snapshot:\n${content}`);
}

describe('Harness hillclimb smoke & E2E tests across the 7 demo apps', () => {
  const disposables: Array<{ dispose(): void }> = [];

  beforeEach(() => {
    document.body.innerHTML = '';
    window.history.replaceState({}, '', '/');
    installLayoutBoxMocks();
  });

  afterEach(() => {
    while (disposables.length) {
      disposables.pop()?.dispose();
    }
    vi.restoreAllMocks();
  });

  function mountDemo(id: string) {
    const host = document.createElement('main');
    document.body.append(host);
    const def = demoApps.find((a) => a.id === id)!;
    const app = def.mount(host, { doc: document, win: window, seed: 17 });
    disposables.push(app);
    const controller = new BrowserDomController({
      navigate: (path) => app.navigate(path),
      settleQuietMs: 0,
    });
    disposables.push(controller);
    return { host, app, controller };
  }

  it('smoke-snapshots all 7 demo apps with real BrowserDomController without errors', async () => {
    for (const def of demoApps) {
      document.body.innerHTML = '';
      const { controller, app } = mountDemo(def.id);
      const res = await controller.inspectDom();
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.snapshot?.content.length).toBeGreaterThan(20);
        // Should contain indexed interactive elements on every app
        expect(res.snapshot?.content).toMatch(/\[\d+\]/);
      }
      controller.dispose();
      app.dispose();
      disposables.length = 0;
    }
  });

  it('aborts remaining index-targeted calls in a batch once an earlier action mutates the page (trace log bug)', async () => {
    const { controller } = mountDemo('workspace-settings');
    const events: HarnessEvent[] = [];
    let turn = 0;
    const llm: LlmClient = {
      async complete() {
        turn += 1;
        if (turn === 1) {
          return {
            content: '',
            toolCalls: [{ id: 'c1', name: 'get_current_page', arguments: {} }],
          };
        }
        if (turn === 2) {
          // Mimic the trace log: model batches clicking Security, Permissions, Danger Zone in one turn!
          return {
            content: '',
            toolCalls: [
              { id: 'c2', name: 'dom_action', arguments: { op: 'click', index: 2 } },
              { id: 'c3', name: 'dom_action', arguments: { op: 'click', index: 3 } },
              { id: 'c4', name: 'dom_action', arguments: { op: 'click', index: 5 } },
            ],
          };
        }
        return { content: 'Stopped cleanly after batch invalidation.', toolCalls: [] };
      },
    };

    const store = new MemoryActionCache();
    const harness = new BrowserDomHarness({
      llm,
      transport: new LocalToolTransport(controller),
      actionCache: { store },
    });
    harness.subscribe((e) => events.push(e));

    const result = await harness.run('open security settings', {
      currentUrl: window.location.href,
    });

    expect(result.stopReason).toBe('completed');
    const toolResults = events.filter(
      (e): e is Extract<HarnessEvent, { type: 'tool_result' }> => e.type === 'tool_result',
    );
    const staleSkips = toolResults.filter(
      (e) => !e.result.ok && e.result.errorCode === 'STALE_SNAPSHOT',
    );
    // Calls c3 and c4 must be skipped with STALE_SNAPSHOT instead of blindly clicking Permissions/Danger Zone!
    expect(staleSkips.length).toBe(2);
    // And the run must NOT be cached because the batch had unrecovered failures!
    expect(events.some((e) => e.type === 'cache' && e.status === 'stored')).toBe(false);
  });

  it('allows batched in-place switch toggles to all complete in one turn when indices do not shift', async () => {
    const { controller } = mountDemo('workspace-settings');
    // Open Notifications tab and wait for its 200ms lazy panel render
    const initialSnap = await controller.inspectDom();
    const notifIdx = findIndexInSnapshot(initialSnap.snapshot!.content, /button "Notifications"/);
    await controller.domAction({ op: 'click', index: notifIdx });
    await controller.domAction({ op: 'wait', ms: 260 });

    const events: HarnessEvent[] = [];
    let turn = 0;
    const llm: LlmClient = {
      async complete(input) {
        turn += 1;
        if (turn === 1) {
          return {
            content: '',
            toolCalls: [{ id: 't1', name: 'get_current_page', arguments: {} }],
          };
        }
        if (turn === 2) {
          const lastTool = [...input.messages].reverse().find((m) => m.role === 'tool');
          const snapContent = JSON.parse(lastTool!.content).snapshot.content as string;
          const idxSec = findIndexInSnapshot(snapContent, /switch "Email Security alerts" checked/);
          const idxMen = findIndexInSnapshot(snapContent, /switch "Email Mentions" checked/);
          const idxDig = findIndexInSnapshot(snapContent, /switch "Email Weekly digest" checked/);
          return {
            content: '',
            toolCalls: [
              { id: 't2', name: 'dom_action', arguments: { op: 'click', index: idxSec } },
              { id: 't3', name: 'dom_action', arguments: { op: 'click', index: idxMen } },
              { id: 't4', name: 'dom_action', arguments: { op: 'click', index: idxDig } },
            ],
          };
        }
        return { content: 'Turned off all email alerts.', toolCalls: [] };
      },
    };

    const harness = new BrowserDomHarness({
      llm,
      transport: new LocalToolTransport(controller),
    });
    harness.subscribe((e) => events.push(e));

    const result = await harness.run('can we turn all email events off', {
      currentUrl: window.location.href,
    });

    expect(result.stopReason).toBe('completed');
    const toolResults = events.filter(
      (e): e is Extract<HarnessEvent, { type: 'tool_result' }> => e.type === 'tool_result',
    );
    expect(toolResults.every((e) => e.result.ok)).toBe(true);

    const finalSnap = await controller.inspectDom();
    expect(finalSnap.snapshot?.content).toContain('switch "Email Security alerts" unchecked');
    expect(finalSnap.snapshot?.content).toContain('switch "Email Mentions" unchecked');
    expect(finalSnap.snapshot?.content).toContain('switch "Email Weekly digest" unchecked');
  });

  it('shows select options inline, previews table data shapes in compact mode, and exposes all rows in get_full_page', async () => {
    const { host, controller } = mountDemo('ops-admin');

    // Compact snapshot shows select options inline
    const compact = await controller.inspectDom();
    expect(compact.ok).toBe(true);
    expect(compact.snapshot!.content).toContain(
      'combobox "Status" value="All statuses" options=[All statuses | Active | Suspended | Invited]',
    );

    // When a real browser indexes a scrollable table wrapper as a single container line,
    // compactSnapshotContent preserves a concise shape preview while fullSnapshotContent expands all rows.
    const tableWrap = host.querySelector('.ops-table-wrap')!;
    const rawWithContainer = '[5]<div class="ops-table-wrap">ID Name Status Email Company /> ';
    const compactText = compactSnapshotContent(rawWithContainer, (idx) =>
      idx === 5 ? tableWrap : null,
    );
    expect(compactText).toContain('ID | Name | Status | Email | Company');
    expect(compactText).toContain('call get_full_page to inspect all');

    const fullText = fullSnapshotContent(rawWithContainer, (idx) =>
      idx === 5 ? tableWrap : null,
    );
    expect(fullText).toContain('john.smith@globex.io');
    expect(fullText).toContain('jsmith@initech.com');
    expect(fullText).not.toContain('call get_full_page to inspect all');
  });

  it('ignores data-dom-harness-ignore overlays during occlusion checks', async () => {
    const input = document.createElement('input');
    input.id = 'search-users-input';
    input.setAttribute('aria-label', 'Search users');
    const backdrop = document.createElement('div');
    backdrop.className = 'trace-backdrop';
    backdrop.setAttribute('data-dom-harness-ignore', 'true');
    document.body.append(input, backdrop);

    vi.spyOn(document, 'elementFromPoint').mockImplementation(() => backdrop);

    const controller = new BrowserDomController({ settleQuietMs: 0 });
    disposables.push(controller);
    const snap = await controller.inspectDom();
    const idx = findIndexInSnapshot(snap.snapshot!.content, /textbox "Search users"/);
    const res = await controller.domAction({ op: 'input', index: idx, value: 'Initech' });
    expect(res.ok).toBe(true);
    expect(input.value).toBe('Initech');
  });

  it('auto-scrolls an element occluded by a sticky bar into view before failing with ELEMENT_OCCLUDED', async () => {
    const button = document.createElement('button');
    button.id = 'find-flights-btn';
    button.textContent = 'Find flights';
    const stickyBar = document.createElement('aside');
    stickyBar.className = 'travel-paybar';
    stickyBar.textContent = 'Trip total · $896';
    let clicked = false;
    button.addEventListener('click', () => {
      clicked = true;
    });
    document.body.append(button, stickyBar);

    let scrolledIntoView = false;
    button.scrollIntoView = vi.fn(() => {
      scrolledIntoView = true;
    });
    vi.spyOn(document, 'elementFromPoint').mockImplementation(() =>
      scrolledIntoView ? button : stickyBar,
    );

    const controller = new BrowserDomController({ settleQuietMs: 0 });
    disposables.push(controller);
    const snap = await controller.inspectDom();
    expect(snap.ok).toBe(true);
    const idx = findIndexInSnapshot(snap.snapshot!.content, /Find flights/);

    const res = await controller.domAction({ op: 'click', index: idx });
    expect(res.ok).toBe(true);
    expect(scrolledIntoView).toBe(true);
    expect(clicked).toBe(true);
  });

  it('refuses to cache runs that end with unrecovered tool failures', () => {
    const ok = (result: unknown, changed = true) => ({ ok: true as const, result, changed });
    const element = { role: 'button', name: 'Notifications', state: {} };
    const failedRun = [
      { call: { id: '1', name: 'dom_action', arguments: { op: 'click', index: 1 } }, result: ok({ element }) },
      {
        call: { id: '2', name: 'dom_action', arguments: { op: 'click', index: 46 } },
        result: { ok: false as const, errorCode: 'ELEMENT_OCCLUDED' as const, error: 'occluded' },
      },
    ];
    expect(buildCachedSteps(failedRun)).toBeNull();
  });

  it('surfaces slider aria-valuenow, contenteditable text, and disabled tooltip titles in compact snapshots', () => {
    const slider = document.createElement('div');
    slider.setAttribute('role', 'slider');
    slider.setAttribute('aria-label', 'Digest frequency');
    slider.setAttribute('aria-valuemin', '1');
    slider.setAttribute('aria-valuemax', '10');
    slider.setAttribute('aria-valuenow', '4');

    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    editor.setAttribute('aria-label', 'Description');
    editor.textContent = 'Blocked on @sam';

    const gatedBtn = document.createElement('button');
    gatedBtn.setAttribute('aria-disabled', 'true');
    gatedBtn.setAttribute('title', 'Requires Admin');
    gatedBtn.textContent = 'Impersonate';

    expect(describeCompactElement(slider)).toBe('slider "Digest frequency" value="4" (1..10)');
    expect(describeCompactElement(editor)).toContain('value="Blocked on @sam"');
    expect(describeCompactElement(gatedBtn)).toBe(
      'button "Impersonate" disabled title="Requires Admin"',
    );
  });

  it('supports SVGElement resolution, disabled SVG seats, and clicking available SVG controls', async () => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const takenSeat = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    takenSeat.setAttribute('role', 'button');
    takenSeat.setAttribute('aria-label', 'Seat 10A');
    takenSeat.setAttribute('aria-disabled', 'true');
    const openSeat = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    openSeat.setAttribute('role', 'button');
    openSeat.setAttribute('aria-label', 'Seat 10B');
    let picked = false;
    openSeat.addEventListener('click', () => {
      picked = true;
    });
    svg.append(takenSeat, openSeat);
    document.body.append(svg);

    const fakePageController = {
      async getBrowserState() {
        return {
          url: window.location.href,
          title: 'Seats',
          header: '',
          content: '[0]<rect role="button" aria-label="Seat 10A" />\n[1]<rect role="button" aria-label="Seat 10B" />',
          footer: '',
        };
      },
      getElementByIndex(index: number) {
        return index === 0 ? takenSeat : index === 1 ? openSeat : null;
      },
      async clickElement() {
        return { success: true, message: 'clicked' };
      },
      async inputText() {
        return { success: true, message: 'input' };
      },
      async selectOption() {
        return { success: true, message: 'selected' };
      },
      async scroll() {
        return { success: true, message: 'scrolled' };
      },
      dispose() {},
    };

    const controller = new BrowserDomController({
      pageController: fakePageController,
      settleQuietMs: 0,
    });
    disposables.push(controller);

    const snap = await controller.inspectDom();
    expect(snap.ok).toBe(true);
    expect(snap.snapshot?.content).toContain('[0] button "Seat 10A" disabled');
    expect(snap.snapshot?.content).toContain('[1] button "Seat 10B"');

    const blocked = await controller.domAction({ op: 'click', index: 0 });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.errorCode).toBe('ELEMENT_DISABLED');
    }

    const okClick = await controller.domAction({ op: 'click', index: 1 });
    expect(okClick.ok).toBe(true);
    expect(picked).toBe(true);
  });

  it('supports press_key modifiers (Control+k), hover, horizontal scroll, and wait', async () => {
    const { host, controller } = mountDemo('project-board');
    const snap = await controller.inspectDom();
    expect(snap.ok).toBe(true);

    // 1. Control+k opens the Project Board command palette
    const cmdRes = await controller.domAction({ op: 'press_key', value: 'Control+k' });
    expect(cmdRes.ok).toBe(true);
    expect(host.textContent).toMatch(/Command|Search cards|Jump/i);

    // 2. Escape closes the command palette
    const escRes = await controller.domAction({ op: 'press_key', value: 'Escape' });
    expect(escRes.ok).toBe(true);

    // 3. wait op succeeds cleanly
    const waitRes = await controller.domAction({ op: 'wait', ms: 10 });
    expect(waitRes.ok).toBe(true);

    // 4. horizontal scroll op succeeds cleanly
    const scrollRes = await controller.domAction({ op: 'scroll', direction: 'right', pages: 1 });
    expect(scrollRes.ok).toBe(true);

    // 5. hover op dispatches mouseover/mouseenter on an indexed element
    let hovered = false;
    const hoverTarget = document.createElement('button');
    hoverTarget.textContent = 'Hover Menu Trigger';
    hoverTarget.addEventListener('mouseenter', () => {
      hovered = true;
    });
    document.body.append(hoverTarget);
    const snap2 = await controller.inspectDom();
    const hoverIdx = findIndexInSnapshot(snap2.snapshot!.content, /Hover Menu Trigger/);
    const hoverRes = await controller.domAction({ op: 'hover', index: hoverIdx });
    expect(hoverRes.ok).toBe(true);
    expect(hovered).toBe(true);
  });

  it('infers unassociated <label> names, suppresses redundant <label> lines, and inputs into contenteditable in project-board', async () => {
    const { app, controller } = mountDemo('project-board');
    app.navigate('?card=api-migration&tab=details');

    const snap = await controller.inspectDom();
    expect(snap.ok).toBe(true);
    const content = snap.snapshot!.content;

    // Unassociated <label>Description</label> is suppressed and transferred to the contenteditable editor
    expect(content).not.toMatch(/\[\d+\]\s+label\s+"Description"/);
    expect(content).toMatch(/\[\d+\]\s+textbox\s+"Description"\s+value="Move remaining endpoints to v2\."/);
    // Active tab class is surfaced as state
    expect(content).toMatch(/\[\d+\]\s+button\s+"Details"\s+active/);

    const descIdx = findIndexInSnapshot(content, /textbox "Description"/);
    const inputRes = await controller.domAction({
      op: 'input',
      index: descIdx,
      value: 'Blocked on @sam',
    });

    expect(inputRes.ok).toBe(true);
    expect(inputRes.changed).toBe(true);
    if (inputRes.ok) {
      expect(inputRes.result.effect).toContain('Blocked on @sam');
      expect(inputRes.snapshot?.content).toContain('textbox "Description" value="Blocked on @sam"');
      expect(inputRes.snapshot?.content).toContain('@sam');
    }
    const state = app.getState() as { cards: Array<{ id: string; description: string }> };
    expect(state.cards.find((c) => c.id === 'api-migration')?.description).toBe('Blocked on @sam');
  });

  it('redirects input/select on an HTMLLabelElement to its control or returns INVALID_ARGS for standalone labels', async () => {
    document.body.innerHTML =
      '<div><label id="l1">Nickname</label><input id="nick" type="text"></div>' +
      '<div><label id="l2">Section Heading Only</label><p>Some static text</p></div>';

    const labelWithControl = document.getElementById('l1')!;
    const nickInput = document.getElementById('nick') as HTMLInputElement;
    const standaloneLabel = document.getElementById('l2')!;

    const fakePageController = {
      async getBrowserState() {
        return {
          url: window.location.href,
          title: 'Labels',
          header: '',
          content: '[0]<label id="l1">Nickname />\n[1]<input id="nick" />\n[2]<label id="l2">Section Heading Only />',
          footer: '',
        };
      },
      getElementByIndex(index: number) {
        return index === 0 ? labelWithControl : index === 1 ? nickInput : index === 2 ? standaloneLabel : null;
      },
      async clickElement() {
        return { success: true, message: 'clicked' };
      },
      async inputText(index: number, text: string) {
        const el = this.getElementByIndex(index);
        if (el instanceof HTMLInputElement) {
          el.value = text;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          return { success: true, message: 'input' };
        }
        return { success: false, message: 'not an input' };
      },
      async selectOption() {
        return { success: true, message: 'selected' };
      },
      async scroll() {
        return { success: true, message: 'scrolled' };
      },
      dispose() {},
    };

    const controller = new BrowserDomController({
      pageController: fakePageController,
      settleQuietMs: 0,
    });
    disposables.push(controller);

    const snap = await controller.inspectDom();
    expect(snap.ok).toBe(true);
    // Label with adjacent input is suppressed; standalone label is kept
    expect(snap.snapshot?.content).not.toContain('[0]');
    expect(snap.snapshot?.content).toContain('[1] textbox "Nickname" empty');
    expect(snap.snapshot?.content).toContain('[2] label "Section Heading Only"');

    // Targeting [0] (<label>Nickname</label>) automatically redirects to [1] (<input id="nick">)
    const redirected = await controller.domAction({ op: 'input', index: 0, value: 'ace' });
    expect(redirected.ok).toBe(true);
    expect(nickInput.value).toBe('ace');

    // Targeting [2] (standalone <label>) returns INVALID_ARGS
    const rejected = await controller.domAction({ op: 'input', index: 2, value: 'nope' });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.errorCode).toBe('INVALID_ARGS');
      expect(rejected.error).toContain('<label>');
    }
  });

  it('surfaces CSS/data selection state and reports state changes for travel-booking calendar & flight cards', async () => {
    const { app, controller } = mountDemo('travel-booking');

    // 1. Calendar day click updates departure date
    const searchSnap = await controller.inspectDom();
    expect(searchSnap.ok).toBe(true);
    const day15Idx = findIndexInSnapshot(searchSnap.snapshot!.content, /button "15"/);
    const dayClick = await controller.domAction({ op: 'click', index: day15Idx });
    expect(dayClick.ok).toBe(true);
    expect((app.getState() as { depart: string }).depart).toBe('2026-03-15');

    // 2. Fill From & To so we can advance to Flights step
    const fromIdx = findIndexInSnapshot(dayClick.snapshot!.content, /combobox "From"/);
    const afterFrom = await controller.domAction({ op: 'input', index: fromIdx, value: 'SFO' });
    const toIdx = findIndexInSnapshot(afterFrom.snapshot!.content, /combobox "To"/);
    const afterTo = await controller.domAction({ op: 'input', index: toIdx, value: 'LIS' });
    const nextIdx = findIndexInSnapshot(afterTo.snapshot!.content, /button "Find flights"/);
    await controller.domAction({ op: 'click', index: nextIdx });
    // Wait for the 350ms flight options skeleton to finish
    const flightsSnap = await controller.domAction({ op: 'wait', ms: 400 });
    expect(flightsSnap.ok).toBe(true);
    // Default selected flight ($684) should show `selected` state in the compact snapshot
    expect(flightsSnap.snapshot?.content).toMatch(/button "[^"]*\$684[^"]*" selected/);
    expect(flightsSnap.snapshot?.content).not.toMatch(/button "[^"]*\$512[^"]*" selected/);

    // Clicking the cheapest flight ($512) re-renders the flights list (350ms skeleton) with $512 selected
    const cheapIdx = findIndexInSnapshot(flightsSnap.snapshot!.content, /button "[^"]*\$512[^"]*"/);
    const selectFlight = await controller.domAction({ op: 'click', index: cheapIdx });
    expect(selectFlight.ok).toBe(true);
    expect(selectFlight.changed).toBe(true);
    const afterSelectWait = await controller.domAction({ op: 'wait', ms: 400 });
    expect(afterSelectWait.ok).toBe(true);
    expect(afterSelectWait.snapshot?.content).toMatch(/button "[^"]*\$512[^"]*" selected/);
    expect(afterSelectWait.snapshot?.content).not.toMatch(/button "[^"]*\$684[^"]*" selected/);

    // 3. Verify CSS/data-selected toggle on a calendar day reports `selected: ∅ → true` in effect
    const toggleDay = document.createElement('button');
    toggleDay.textContent = 'May 20';
    toggleDay.addEventListener('click', () => {
      toggleDay.classList.add('selected');
    });
    document.body.append(toggleDay);
    const withToggle = await controller.inspectDom();
    const toggleIdx = findIndexInSnapshot(withToggle.snapshot!.content, /button "May 20"/);
    const toggleRes = await controller.domAction({ op: 'click', index: toggleIdx });
    expect(toggleRes.ok).toBe(true);
    expect(toggleRes.changed).toBe(true);
    if (toggleRes.ok) {
      expect(toggleRes.result.effect).toContain('selected: ∅ → true');
      expect(toggleRes.snapshot?.content).toContain('button "May 20" selected');
    }
  }, 15_000);

  it('waits for debounced async combobox suggestions and aria-busy settle without manual wait', async () => {
    const host = document.createElement('main');
    document.body.append(host);
    const def = demoApps.find((a) => a.id === 'travel-booking')!;
    const app = def.mount(host, { doc: document, win: window, seed: 17 });
    disposables.push(app);
    // Use default settleQuietMs (non-zero) so async combobox debounce settles automatically
    const controller = new BrowserDomController({
      navigate: (path) => app.navigate(path),
    });
    disposables.push(controller);

    const initialSnap = await controller.inspectDom();
    expect(initialSnap.ok).toBe(true);
    const fromIdx = findIndexInSnapshot(initialSnap.snapshot!.content, /combobox "From"/);

    // Type "SFO" into the debounced combobox — no manual `wait` call!
    const inputRes = await controller.domAction({ op: 'input', index: fromIdx, value: 'SFO' });
    expect(inputRes.ok).toBe(true);
    expect(inputRes.snapshot?.content).toContain('SFO · San Francisco');

    // Also verify aria-busy="true" reschedules quiet settle until busy clears
    const busyRegion = document.createElement('section');
    const loadBtn = document.createElement('button');
    loadBtn.textContent = 'Load Async Panel';
    loadBtn.addEventListener('click', () => {
      busyRegion.setAttribute('aria-busy', 'true');
      setTimeout(() => {
        busyRegion.removeAttribute('aria-busy');
        const done = document.createElement('p');
        done.textContent = 'Async Panel Ready';
        busyRegion.append(done);
      }, 180);
    });
    busyRegion.append(loadBtn);
    document.body.append(busyRegion);

    const beforeBusy = await controller.inspectDom();
    const loadIdx = findIndexInSnapshot(beforeBusy.snapshot!.content, /button "Load Async Panel"/);
    const clickRes = await controller.domAction({ op: 'click', index: loadIdx });
    expect(clickRes.ok).toBe(true);
    expect(clickRes.snapshot?.content).toContain('Async Panel Ready');
  });
});
