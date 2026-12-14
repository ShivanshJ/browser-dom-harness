import { afterEach, describe, expect, it, vi } from 'vitest';
import { bootPlayground, demoApps } from '../demo/main.js';

function setupPlaygroundDom(): void {
  document.body.innerHTML = `
    <div id="playground-layout" class="playground-layout">
      <section class="workspace-column">
        <div class="demo-switcher" data-dom-harness-ignore="true">
          <label for="demo-switcher-select">Demo app</label>
          <select id="demo-switcher-select" aria-label="Select demo application"></select>
          <button id="demo-switcher-reset" type="button">Reset</button>
          <button id="demo-switcher-prompts" type="button" aria-expanded="false">Prompts</button>
          <div id="demo-switcher-prompt-list" hidden></div>
        </div>
        <main id="workspace-host" class="workspace-host"></main>
      </section>
      <aside id="chat-widget" class="chat-widget" data-dom-harness-ignore="true">
        <section id="llm-config-panel">
          <input id="llm-api-key" type="password" />
          <p id="llm-provider-status"></p>
          <input id="llm-base-url" type="url" />
          <input id="llm-model" type="text" />
        </section>
        <section class="plan-panel">
          <span id="plan-summary">No active plan</span>
          <ul id="plan-checklist"></ul>
        </section>
        <section id="chat-messages"></section>
        <form id="chat-form">
          <input id="chat-input" type="text" />
          <button id="chat-send-btn" type="submit">Send</button>
          <button id="chat-abort-btn" type="button" hidden>Stop</button>
        </form>
        <section class="trace-panel">
          <button id="clear-cache-btn" type="button"></button>
          <button id="download-trace-btn" type="button"></button>
          <button id="clear-trace-btn" type="button"></button>
          <button id="expand-trace-btn" type="button"></button>
          <div id="event-trace-log"></div>
        </section>
      </aside>
    </div>
  `;
}

describe('demo application registry and lifecycle', () => {
  const mounted: Array<{ dispose(): void }> = [];

  afterEach(() => {
    while (mounted.length) {
      mounted.pop()?.dispose();
    }
    document.body.replaceChildren();
    delete (window as Window & { __app?: unknown }).__app;
    window.history.replaceState({}, '', '/');
    vi.restoreAllMocks();
  });

  it('registers seven distinct apps with prompts and the shared mount contract', () => {
    expect(demoApps.map((app) => app.id)).toEqual([
      'ops-admin',
      'travel-booking',
      'project-board',
      'workspace-settings',
      'team-inbox',
      'analytics-dashboard',
      'storefront',
    ]);
    for (const app of demoApps) {
      expect(app.name).toBeTruthy();
      expect(app.tagline).toBeTruthy();
      expect(app.samplePrompts.length).toBeGreaterThanOrEqual(2);
      expect(typeof app.mount).toBe('function');
    }
  });

  it('mounts, resets, and disposes every app cleanly without retaining DOM nodes', () => {
    const host = document.createElement('main');
    document.body.append(host);

    for (const app of demoApps) {
      const handle = app.mount(host, { doc: document, win: window, seed: 77 });
      mounted.push(handle);
      expect(host.childElementCount).toBeGreaterThan(0);

      const initial = handle.getState() as { id: string; events?: unknown[] };
      expect(initial.id).toBe(app.id);
      expect(Array.isArray(initial.events)).toBe(true);

      handle.reset(77);
      const afterReset = handle.getState() as { id: string; events?: unknown[] };
      expect(afterReset.id).toBe(app.id);
      expect(afterReset.events).toEqual([]);

      handle.dispose();
      mounted.pop();
      expect(host.childElementCount).toBe(0);
    }
  });

  it('renders high-value edge-case DOM cues across all seven apps', () => {
    const host = document.createElement('main');
    document.body.append(host);

    const mount = (id: string) => {
      const app = demoApps.find((candidate) => candidate.id === id)!;
      const handle = app.mount(host, { doc: document, win: window });
      mounted.push(handle);
      return handle;
    };

    // 1. Ops Admin Console: virtualized table + duplicate John Smiths + Acme Corp lookalikes
    mount('ops-admin');
    expect(host.textContent).toContain('john.smith@globex.io');
    expect(host.textContent).toContain('jsmith@initech.com');
    expect(host.textContent).toContain('10000 users');
    mounted.pop()?.dispose();

    // 2. Travel Booking Wizard: multi-step wizard + combobox + one-way/return switch
    mount('travel-booking');
    expect(host.querySelector('[role="combobox"]')).not.toBeNull();
    expect(host.querySelector('[role="switch"]')).not.toBeNull();
    expect(host.textContent).toContain('Search');
    mounted.pop()?.dispose();

    // 3. Project Board: 4 Kanban columns + duplicate Fix login bug cards
    mount('project-board');
    expect(host.textContent).toContain('In Review');
    expect(host.textContent).toContain('Fix login bug');
    expect(host.textContent).toContain('API migration');
    mounted.pop()?.dispose();

    // 4. Workspace Settings: sidebar tabs + readonly email + timezone combobox
    mount('workspace-settings');
    expect(host.querySelector('[role="combobox"]')).not.toBeNull();
    expect(host.querySelector('input[readonly]')).not.toBeNull();
    expect(host.textContent).toContain('Save all changes');
    mounted.pop()?.dispose();

    // 5. Team Inbox: Northwind invoice + adversarial prompt-injection content
    mount('team-inbox');
    expect(host.textContent).toContain('billing@northwind.io');
    expect(host.textContent).toContain('Invoice #NW-2048');
    expect(host.querySelector('[aria-live="polite"]')).not.toBeNull();
    mounted.pop()?.dispose();

    // 6. Analytics Dashboard: canvas chart + table toggle + EMEA drill-down
    mount('analytics-dashboard');
    expect(host.querySelector('#bi-revenue-chart')).not.toBeNull();
    expect(host.querySelector('#bi-emea')).not.toBeNull();
    mounted.pop()?.dispose();

    // 7. Storefront: Trailrunner 2 + waterproof jackets + color swatches with aria-label
    mount('storefront');
    expect(host.textContent).toContain('Trailrunner 2');
    expect(host.textContent).toContain('StormShell Lite');
    expect(host.querySelector('[aria-label="Blue"]')).not.toBeNull();
    mounted.pop()?.dispose();
  });

  it('boots into the first demo app without leaving legacy workspace DOM behind and switches via dropdown immediately', () => {
    setupPlaygroundDom();

    bootPlayground();

    const host = document.getElementById('workspace-host')!;
    const select = document.getElementById('demo-switcher-select') as HTMLSelectElement;

    // Initial mount must not leave the legacy Acme Workspace shell above the active demo app.
    expect(host.querySelector('.workspace-shell')).toBeNull();
    expect(host.childElementCount).toBe(1);
    expect(host.textContent).toContain('Ops Admin Console');

    // Selecting any app in the dropdown must mount it immediately without clicking Reset.
    for (const expected of [
      { id: 'travel-booking', marker: 'Where would you like to go?' },
      { id: 'project-board', marker: 'Product launch' },
      { id: 'workspace-settings', marker: 'Workspace settings' },
      { id: 'team-inbox', marker: 'Team Inbox' },
      { id: 'analytics-dashboard', marker: 'Revenue overview' },
      { id: 'storefront', marker: 'Northstar Outdoor' },
      { id: 'ops-admin', marker: 'Ops Admin Console' },
    ]) {
      select.value = expected.id;
      select.dispatchEvent(new Event('change', { bubbles: true }));

      expect(host.querySelector('.workspace-shell')).toBeNull();
      expect(host.childElementCount).toBe(1);
      expect(host.textContent).toContain(expected.marker);
      expect((window as Window & { __app?: { id: string } }).__app?.id).toBe(expected.id);
    }
  });

  it('switches away from analytics-dashboard even when window.clearTimeout enforces receiver binding', () => {
    setupPlaygroundDom();

    const realClearTimeout = window.clearTimeout.bind(window);
    vi.spyOn(window, 'clearTimeout').mockImplementation(function (this: unknown, id?: number) {
      if (this !== window) {
        throw new TypeError('Illegal invocation');
      }
      realClearTimeout(id);
    });

    bootPlayground();

    const host = document.getElementById('workspace-host')!;
    const select = document.getElementById('demo-switcher-select') as HTMLSelectElement;

    select.value = 'analytics-dashboard';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect(host.textContent).toContain('Revenue overview');

    // Trigger a timer in analytics-dashboard so dispose() clears it.
    const rangeSelect = host.querySelector('#bi-range') as HTMLSelectElement;
    rangeSelect.value = '90d';
    rangeSelect.dispatchEvent(new Event('change', { bubbles: true }));

    // Switching to another app must not throw Illegal invocation.
    select.value = 'storefront';
    select.dispatchEvent(new Event('change', { bubbles: true }));

    expect(host.childElementCount).toBe(1);
    expect(host.textContent).toContain('Northstar Outdoor');
  });
});
