import { describe, expect, it, vi } from 'vitest';
import { filterSnapshotContent } from '../src/core/snapshot-filter.js';
import { createToolRegistry } from '../src/tools/registry.js';
import { PlanManager } from '../src/tools/plan-tool.js';
import type { ToolResult, ToolTransport } from '../src/core/types.js';

const SHORT_PAGE = [
  'navigation "Main"',
  '  [1] link "Dashboard" →/dashboard',
  '  [2] link "Billing" →/billing',
  'main',
  '  Active Plan',
  '  Pro Team',
  '  [3] heading "Welcome"',
  '  [4] button "Pay invoice"',
].join('\n');

const LARGE_PAGE = [
  'navigation "Main"',
  '  [1] link "Dashboard" →/dashboard',
  '  [2] link "Billing" →/billing',
  ...Array.from({ length: 45 }, (_, i) => `  item ${i + 1}`),
  'main',
  '  Active Plan',
  '  Pro Team',
  '  Seats Used',
  '  6 / 10',
  ...Array.from({ length: 10 }, (_, i) => `  footer-link ${i + 1}`),
  '  [50] button "Pay invoice"',
].join('\n');

describe('filterSnapshotContent', () => {
  it('keeps matching lines together with their ancestors and neighboring value lines', () => {
    const outcome = filterSnapshotContent(LARGE_PAGE, 'usage plan');
    expect(outcome?.matched).toBe(1);
    expect(outcome?.content).toContain('main');
    expect(outcome?.content).toContain('Active Plan');
    expect(outcome?.content).toContain('Pro Team');
    expect(outcome?.content).not.toContain('[50] button "Pay invoice"');
  });

  it('matches any of several synonyms, case-insensitively, with gap markers between distant hits', () => {
    const outcome = filterSnapshotContent(LARGE_PAGE, 'PAY, invoice billing');
    expect(outcome?.matched).toBe(2);
    expect(outcome?.content).toContain('[2] link "Billing"');
    expect(outcome?.content).toContain('[50] button "Pay invoice"');
    expect(outcome?.content).toContain('...');
  });

  it('keeps original element indices and supports custom contextLines', () => {
    const tight = filterSnapshotContent(SHORT_PAGE, 'billing', { contextLines: 0 });
    expect(tight?.content).toBe('navigation "Main"\n...\n  [2] link "Billing" →/billing');
  });

  it('returns null when nothing matches or the query is empty', () => {
    expect(filterSnapshotContent(LARGE_PAGE, 'nonexistent')).toBeNull();
    expect(filterSnapshotContent(LARGE_PAGE, '  ,| ')).toBeNull();
  });
});

function pageTransport(content: string): ToolTransport {
  const result: ToolResult = {
    ok: true,
    result: { url: 'https://app.test/', title: 'App' },
    snapshot: {
      url: 'https://app.test/',
      title: 'App',
      header: '',
      content,
      footer: '',
      hash: 'h',
      timestamp: 0,
    },
  };
  return { executeBrowserTool: vi.fn(async () => result) };
}

describe('tool registry', () => {
  it('offers call_api only when API handlers are registered, listing their names', () => {
    const base = { transport: pageTransport(SHORT_PAGE), planManager: new PlanManager() };
    expect(createToolRegistry(base).schemas.map((s) => s.name)).not.toContain('call_api');

    const withApi = createToolRegistry({ ...base, apiHandlers: { get_billing: () => ({}) } });
    const apiSchema = withApi.schemas.find((s) => s.name === 'call_api');
    expect(JSON.stringify(apiSchema?.parameters)).toContain('get_billing');
  });

  it('returns the full page untouched when the page is already short', async () => {
    const registry = createToolRegistry({
      transport: pageTransport(SHORT_PAGE),
      planManager: new PlanManager(),
    });
    const res = await registry.execute({
      id: '1',
      name: 'get_current_page',
      arguments: { query: 'plan' },
    });
    expect(res.ok && res.snapshot?.content).toBe(SHORT_PAGE);
    expect(res.ok && res.result).toMatchObject({ filter: { skipped: true } });
  });

  it('trims get_current_page on large pages and keeps surrounding context lines', async () => {
    const registry = createToolRegistry({
      transport: pageTransport(LARGE_PAGE),
      planManager: new PlanManager(),
    });
    const res = await registry.execute({
      id: '1',
      name: 'get_current_page',
      arguments: { query: 'usage plan' },
    });
    expect(res.ok && res.snapshot?.content).toContain('Active Plan');
    expect(res.ok && res.snapshot?.content).toContain('Pro Team');
    expect(res.ok && res.snapshot?.content).not.toContain('item 10');
    expect(res.ok && res.result).toMatchObject({ filter: { matchedLines: 1 } });
  });

  it('falls back to the full page when the query matches nothing', async () => {
    const registry = createToolRegistry({
      transport: pageTransport(LARGE_PAGE),
      planManager: new PlanManager(),
    });
    const res = await registry.execute({
      id: '1',
      name: 'get_current_page',
      arguments: { query: 'zzz' },
    });
    expect(res.ok && res.snapshot?.content).toBe(LARGE_PAGE);
    expect(res.ok && res.result).toMatchObject({ filter: { matchedLines: 0 } });
  });

  it('rejects unknown tools such as the removed app-map tools', async () => {
    const registry = createToolRegistry({
      transport: pageTransport(SHORT_PAGE),
      planManager: new PlanManager(),
    });
    const res = await registry.execute({ id: '1', name: 'search_map', arguments: { query: 'x' } });
    expect(res.ok).toBe(false);
  });
});
