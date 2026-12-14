import { afterEach, describe, expect, it, vi } from 'vitest';
import { demoApps } from '../demo/main.js';

describe('demo application registry and lifecycle', () => {
  const mounted: Array<{ dispose(): void }> = [];

  afterEach(() => {
    while (mounted.length) {
      mounted.pop()?.dispose();
    }
    document.body.replaceChildren();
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
});
