import { describe, expect, it, vi } from 'vitest';
import type { PlanStep } from '../src/core/types.js';
import { buildStaticSystemPrompt, buildTurnContextMessage } from '../src/core/prompt.js';
import { executeApiAction } from '../src/tools/api-tool.js';
import { PlanManager } from '../src/tools/plan-tool.js';
import { CORE_TOOL_SCHEMAS, createToolRegistry } from '../src/tools/registry.js';

describe('prompt builder', () => {
  it('produces a deterministic, minimal static system prompt without hardcoding tool names', () => {
    const first = buildStaticSystemPrompt();
    const second = buildStaticSystemPrompt();

    expect(first).toBe(second);
    expect(first.toLowerCase()).toContain('browser tab');
    expect(first).toContain('facts and counts supported by the snapshot or a UI total after filters');
    expect(first).toContain('only a subset of records');
    expect(first).toContain('never guess or claim the page is inaccessible');
    expect(first.length).toBeLessThan(1200);
    // Tool schemas are the single source of truth; the static prompt must not drift by naming individual tools.
    for (const schema of CORE_TOOL_SCHEMAS) {
      expect(schema.description.trim().length).toBeGreaterThan(0);
      expect(first).not.toContain(schema.name);
    }
  });

  it('registers an executor for every core tool schema', async () => {
    const transport = {
      executeBrowserTool: vi.fn(async () => ({ ok: true as const, result: {} })),
    };
    const registry = createToolRegistry({
      transport,
      planManager: new PlanManager(),
    });
    expect(registry.schemas.map((s) => s.name)).toEqual(CORE_TOOL_SCHEMAS.map((s) => s.name));
    for (const schema of CORE_TOOL_SCHEMAS) {
      const res = await registry.execute({ id: `call-${schema.name}`, name: schema.name, arguments: {} });
      expect(res.ok ? 'ok' : res.errorCode).not.toBe('UNKNOWN_TOOL');
    }
  });

  it('carries no app-specific knowledge such as routes or API action names', () => {
    expect(buildStaticSystemPrompt()).not.toMatch(/App Map|call_api|\/dashboard/);
  });

  it('includes custom instructions when provided without breaking determinism', () => {
    const a = buildStaticSystemPrompt({ customInstructions: 'Always confirm billing changes.' });
    const b = buildStaticSystemPrompt({ customInstructions: 'Always confirm billing changes.' });

    expect(a).toBe(b);
    expect(a).toContain('Always confirm billing changes.');
  });

  it('returns null for empty turn context and formats plan steps + currentUrl when present', () => {
    expect(buildTurnContextMessage({ plan: [] })).toBeNull();
    expect(buildTurnContextMessage({ plan: [], currentUrl: '' })).toBeNull();

    const urlOnly = buildTurnContextMessage({ plan: [], currentUrl: 'https://app.test/settings' });
    expect(urlOnly).toBe('[Browser state: viewing https://app.test/settings inside this tab via DOM snapshots]');
    expect(urlOnly).not.toContain('Current URL:');

    const withPlan = buildTurnContextMessage({
      currentUrl: 'https://app.test/dashboard',
      plan: [
        { id: '1', title: 'Open profile menu', status: 'completed' },
        { id: '2', title: 'Enable dark mode', status: 'in_progress', note: 'Locate switch' },
      ],
    });

    expect(withPlan).not.toBeNull();
    expect(withPlan).toContain('[Browser state: viewing https://app.test/dashboard inside this tab via DOM snapshots]');
    expect(withPlan).toContain('[completed] 1: Open profile menu');
    expect(withPlan).toContain('[in_progress] 2: Enable dark mode');
    expect(withPlan).toContain('Locate switch');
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
