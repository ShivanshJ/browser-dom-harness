import { describe, expect, it, vi } from 'vitest';
import type { AppMap, PlanStep } from '../src/core/types.js';
import { buildStaticSystemPrompt, buildTurnContextMessage } from '../src/core/prompt.js';
import { inspectPage, searchMap } from '../src/tools/map-tools.js';
import { executeApiAction } from '../src/tools/api-tool.js';
import { PlanManager } from '../src/tools/plan-tool.js';

const SAMPLE_APP_MAP: AppMap = {
  appName: 'Acme SaaS',
  pages: [
    {
      path: '/dashboard',
      title: 'Dashboard',
      description: 'Overview metrics and recent activity',
      surfaces: [
        {
          name: 'Top Navigation',
          description: 'Global bar with user profile menu',
          elements: ['Profile button', 'Dark mode switch'],
          actions: ['toggle_theme'],
        },
      ],
      actions: ['get_metrics'],
    },
    {
      path: '/settings',
      title: 'Settings',
      description: 'Account preferences and dark appearance controls',
      surfaces: [
        {
          name: 'Appearance Panel',
          description: 'Theme and contrast settings',
          elements: ['Dark theme toggle', 'Save preferences button'],
          actions: ['update_preferences'],
        },
      ],
      actions: ['get_preferences'],
    },
  ],
  actions: [
    {
      name: 'get_metrics',
      description: 'Fetch dashboard KPI metrics',
    },
    {
      name: 'toggle_theme',
      description: 'Switch between light and dark mode',
      paramsSchema: { type: 'object', properties: { dark: { type: 'boolean' } } },
    },
    {
      name: 'get_preferences',
      description: 'Load user account preferences',
    },
    {
      name: 'update_preferences',
      description: 'Persist user preferences',
      destructive: false,
    },
  ],
};

describe('prompt builder', () => {
  it('produces a deterministic static system prompt with compact TOC and core agent guidance', () => {
    const first = buildStaticSystemPrompt(SAMPLE_APP_MAP);
    const second = buildStaticSystemPrompt(SAMPLE_APP_MAP);

    expect(first).toBe(second);
    expect(first).toContain('/dashboard');
    expect(first).toContain('/settings');
    expect(first).toContain('get_metrics');
    expect(first).toContain('toggle_theme');
    expect(first).toContain('get_preferences');
    expect(first).toContain('update_preferences');
    expect(first.toLowerCase()).toContain('browser chat agent');
    expect(first.toLowerCase()).toContain('disabled');
    expect(first.toLowerCase()).toContain('plan');
  });

  it('includes custom instructions when provided without breaking determinism', () => {
    const a = buildStaticSystemPrompt(SAMPLE_APP_MAP, { customInstructions: 'Always confirm billing changes.' });
    const b = buildStaticSystemPrompt(SAMPLE_APP_MAP, { customInstructions: 'Always confirm billing changes.' });

    expect(a).toBe(b);
    expect(a).toContain('Always confirm billing changes.');
  });

  it('returns null for empty turn context and formats plan steps + currentUrl when present', () => {
    expect(buildTurnContextMessage({ plan: [] })).toBeNull();
    expect(buildTurnContextMessage({ plan: [], currentUrl: '' })).toBeNull();

    const urlOnly = buildTurnContextMessage({ plan: [], currentUrl: 'https://app.test/settings' });
    expect(urlOnly).toContain('https://app.test/settings');

    const withPlan = buildTurnContextMessage({
      currentUrl: 'https://app.test/dashboard',
      plan: [
        { id: '1', title: 'Open profile menu', status: 'completed' },
        { id: '2', title: 'Enable dark mode', status: 'in_progress', note: 'Locate switch' },
      ],
    });

    expect(withPlan).not.toBeNull();
    expect(withPlan).toContain('https://app.test/dashboard');
    expect(withPlan).toContain('[completed] 1: Open profile menu');
    expect(withPlan).toContain('[in_progress] 2: Enable dark mode');
    expect(withPlan).toContain('Locate switch');
  });
});

describe('map tools', () => {
  it('searchMap matches pages, surfaces, elements, and actions case-insensitively', () => {
    const res = searchMap(SAMPLE_APP_MAP, 'dark');
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.result.query).toBe('dark');
    const kinds = new Set(res.result.matches.map((m) => m.kind));
    expect(kinds.has('page')).toBe(true);
    expect(kinds.has('element')).toBe(true);
    expect(kinds.has('action')).toBe(true);

    const surfaceRes = searchMap(SAMPLE_APP_MAP, 'Appearance');
    expect(surfaceRes.ok).toBe(true);
    if (!surfaceRes.ok) return;
    expect(surfaceRes.result.matches.some((m) => m.kind === 'surface' && m.name === 'Appearance Panel')).toBe(true);
  });

  it('searchMap handles empty queries, non-matching queries, and limit', () => {
    const empty = searchMap(SAMPLE_APP_MAP, '   ');
    expect(empty).toEqual({ ok: true, result: { query: '   ', matches: [] } });

    const missing = searchMap(SAMPLE_APP_MAP, 'nonexistent-xyz');
    expect(missing).toEqual({ ok: true, result: { query: 'nonexistent-xyz', matches: [] } });

    const limited = searchMap(SAMPLE_APP_MAP, 'dark', 2);
    expect(limited.ok).toBe(true);
    if (limited.ok) {
      expect(limited.result.matches.length).toBe(2);
    }
  });

  it('inspectPage returns page details with resolved actions and rejects unknown paths', () => {
    const res = inspectPage(SAMPLE_APP_MAP, '/settings');
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.result.path).toBe('/settings');
      expect(res.result.title).toBe('Settings');
      expect(res.result.resolvedActions.map((a) => a.name)).toEqual([
        'get_preferences',
        'update_preferences',
      ]);
    }

    const unknown = inspectPage(SAMPLE_APP_MAP, '/missing');
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.errorCode).toBe('INVALID_ARGS');
      expect(unknown.error).toContain('/missing');
    }
  });
});

describe('api tool', () => {
  it('executes registered handler, reports unknown action, and catches thrown errors', async () => {
    const controller = new AbortController();
    const handler = vi.fn(async (args: Record<string, unknown>, signal?: AbortSignal) => {
      expect(signal).toBe(controller.signal);
      return { saved: true, theme: args.theme };
    });

    const okRes = await executeApiAction(
      { update_theme: handler },
      'update_theme',
      { theme: 'dark' },
      controller.signal,
    );
    expect(okRes).toEqual({ ok: true, result: { saved: true, theme: 'dark' } });
    expect(handler).toHaveBeenCalledTimes(1);

    const unknownRes = await executeApiAction({ update_theme: handler }, 'delete_all');
    expect(unknownRes.ok).toBe(false);
    if (!unknownRes.ok) {
      expect(unknownRes.errorCode).toBe('UNKNOWN_TOOL');
      expect(unknownRes.error).toContain('delete_all');
    }

    const failRes = await executeApiAction(
      {
        boom: () => {
          throw new Error('Upstream 503');
        },
      },
      'boom',
    );
    expect(failRes.ok).toBe(false);
    if (!failRes.ok) {
      expect(failRes.errorCode).toBe('API_ERROR');
      expect(failRes.error).toContain('Upstream 503');
    }
  });
});

describe('PlanManager', () => {
  it('defensively clones initial steps and returned steps', () => {
    const initial: PlanStep[] = [{ id: '1', title: 'Step one', status: 'pending' }];
    const manager = new PlanManager(initial);

    initial[0].title = 'Mutated outside';
    const snapshot = manager.getSteps();
    expect(snapshot[0].title).toBe('Step one');

    snapshot[0].status = 'completed';
    expect(manager.getSteps()[0].status).toBe('pending');
  });

  it('validates step shapes in setSteps and preserves existing plan on failure', () => {
    const manager = new PlanManager([{ id: '1', title: 'Initial', status: 'pending' }]);

    const emptyId = manager.setSteps([{ id: '  ', title: 'Valid', status: 'pending' }]);
    expect(emptyId.ok).toBe(false);
    if (!emptyId.ok) expect(emptyId.errorCode).toBe('INVALID_ARGS');

    const emptyTitle = manager.setSteps([{ id: '1', title: '', status: 'pending' }]);
    expect(emptyTitle.ok).toBe(false);
    if (!emptyTitle.ok) expect(emptyTitle.errorCode).toBe('INVALID_ARGS');

    const badStatus = manager.setSteps([
      { id: '1', title: 'Valid', status: 'done' as PlanStep['status'] },
    ]);
    expect(badStatus.ok).toBe(false);
    if (!badStatus.ok) expect(badStatus.errorCode).toBe('INVALID_ARGS');

    // Original plan remains intact after invalid updates
    expect(manager.getSteps()).toEqual([{ id: '1', title: 'Initial', status: 'pending' }]);
  });

  it('updates steps cleanly and tracks isComplete()', () => {
    const manager = new PlanManager();
    expect(manager.isComplete()).toBe(false);

    const set1 = manager.setSteps([
      { id: '1', title: 'Open menu', status: 'completed' },
      { id: '2', title: 'Click dark', status: 'in_progress' },
    ]);
    expect(set1.ok).toBe(true);
    expect(manager.isComplete()).toBe(false);

    const set2 = manager.setSteps([
      { id: '1', title: 'Open menu', status: 'completed' },
      { id: '2', title: 'Click dark', status: 'skipped', note: 'Already enabled' },
    ]);
    expect(set2.ok).toBe(true);
    expect(manager.isComplete()).toBe(true);
    expect(manager.getSteps()[1].note).toBe('Already enabled');
  });
});
