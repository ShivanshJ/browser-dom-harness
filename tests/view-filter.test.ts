import { afterEach, describe, expect, it } from 'vitest';
import {
  createFilterViewTool,
  createToolRegistry,
  filterViewInDocument,
  PlanManager,
  pruneStaleSnapshots,
  resetFilteredView,
  type ChatMessage,
  type DomSnapshot,
  type ToolTransport,
} from '../src/index.js';
import { findElementsByText } from '../src/browser/view-filter.js';

function makeSnapshot(content: string, hash: string): DomSnapshot {
  return {
    url: 'https://example.test/experiences',
    title: 'Experiences',
    header: '',
    content,
    footer: '',
    hash,
    timestamp: Date.now(),
  };
}

describe('filterViewInDocument & resetFilteredView', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it('filters a CSS-grid card layout down to kept cards (including single-card filter) and restores cleanly', () => {
    document.body.innerHTML = `
      <main>
        <h1>Experiences</h1>
        <div class="grid">
          <div class="card"><a href="/1">Kayak Tour</a><span>4.92</span></div>
          <div class="card"><a href="/2">Bioluminescent Bay</a><span>4.99</span></div>
          <div class="card"><a href="/3">Food Walk</a><span>4.81</span></div>
          <div class="card"><a href="/4">Sunset Sail</a><span>5.0</span></div>
        </div>
      </main>
    `;

    const links = Array.from(document.querySelectorAll('.card a'));
    const cards = Array.from(document.querySelectorAll('.card')) as HTMLElement[];

    // Keep the 2 cards >= 4.98
    const res1 = filterViewInDocument(document, [links[1], links[3]]);
    expect(res1.keptCount).toBe(2);
    expect(res1.hiddenCount).toBe(2);
    expect(res1.totalItems).toBe(4);
    expect(cards[0].style.display).toBe('none');
    expect(cards[1].style.display).toBe('');
    expect(cards[2].style.display).toBe('none');
    expect(cards[3].style.display).toBe('');

    // Re-filter down to just 1 card (resets first, then keeps only card[3])
    const res2 = filterViewInDocument(document, [links[3]]);
    expect(res2.keptCount).toBe(1);
    expect(res2.hiddenCount).toBe(3);
    expect(cards[1].style.display).toBe('none');
    expect(cards[3].style.display).toBe('');

    // Reset restores all 3 hidden cards
    const restored = resetFilteredView(document);
    expect(restored).toBe(3);
    expect(cards.every((c) => c.style.display === '')).toBe(true);
  });

  it('filters HTML table body rows while preserving the table header row', () => {
    document.body.innerHTML = `
      <table>
        <thead>
          <tr><th>Name</th><th>Rating</th></tr>
        </thead>
        <tbody>
          <tr><td><button>Tour A</button></td><td>4.70</td></tr>
          <tr><td><button>Tour B</button></td><td>4.99</td></tr>
          <tr><td><button>Tour C</button></td><td>5.00</td></tr>
        </tbody>
      </table>
    `;

    const buttons = Array.from(document.querySelectorAll('tbody button'));
    const headerRow = document.querySelector('thead tr') as HTMLElement;
    const bodyRows = Array.from(document.querySelectorAll('tbody tr')) as HTMLElement[];

    const res = filterViewInDocument(document, [buttons[1], buttons[2]]);
    expect(res.keptCount).toBe(2);
    expect(res.hiddenCount).toBe(1);
    expect(headerRow.style.display).toBe('');
    expect(bodyRows[0].style.display).toBe('none');
    expect(bodyRows[1].style.display).toBe('');
    expect(bodyRows[2].style.display).toBe('');

    expect(resetFilteredView(document)).toBe(1);
    expect(bodyRows[0].style.display).toBe('');
  });

  it('finds unindexed cards via pure findElementsByText and filters them cleanly', () => {
    document.body.innerHTML = `
      <div class="results-grid">
        <div class="card"><h3>Kayak Tour</h3><p>4.82 out of 5</p></div>
        <div class="card"><h3>Sunset Sail</h3><p>5.0 out of 5</p></div>
        <div class="card"><h3>Food Walk</h3><p>4.99 out of 5</p></div>
      </div>
    `;

    const matched = findElementsByText(document, ['Sunset Sail', 'Food Walk']);
    expect(matched).toHaveLength(2);

    const res = filterViewInDocument(document, matched);
    expect(res.keptCount).toBe(2);
    expect(res.hiddenCount).toBe(1);

    const cards = Array.from(document.querySelectorAll('.card')) as HTMLElement[];
    expect(cards[0].style.display).toBe('none');
    expect(cards[1].style.display).toBe('');
    expect(cards[2].style.display).toBe('');
  });

  it('matches all cards sharing a text snippet and preserves prior filter if a later filter fails', () => {
    document.body.innerHTML = `
      <main>
        <div class="solo-banner">No siblings here</div>
        <div class="results-grid">
          <div class="card"><h3>Kayak Tour</h3><p>4.82 out of 5</p></div>
          <div class="card"><h3>Sunset Sail</h3><p>5.0 out of 5</p></div>
          <div class="card"><h3>Night Paddle</h3><p>5.0 out of 5</p></div>
        </div>
      </main>
    `;

    // Shared snippet matches BOTH 5.0 cards
    const fiveStarEls = findElementsByText(document, ['5.0 out of 5']);
    expect(fiveStarEls).toHaveLength(2);
    const res = filterViewInDocument(document, fiveStarEls);
    expect(res.keptCount).toBe(2);
    expect(res.hiddenCount).toBe(1);

    const cards = Array.from(document.querySelectorAll('.card')) as HTMLElement[];
    expect(cards[0].style.display).toBe('none');

    // A failing filter on a non-repeating element must NOT wipe out the active filter
    const banner = document.querySelector('.solo-banner')!;
    expect(() => filterViewInDocument(document, [banner])).toThrow();
    expect(cards[0].style.display).toBe('none');
  });

  it('exposes filter_view as an opt-in custom tool via createFilterViewTool', async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const transport: ToolTransport = {
      executeBrowserTool: async (name, args) => {
        calls.push({ name, args });
        return { ok: true, result: { keptCount: 2, hiddenCount: 1, totalItems: 3, message: 'ok' } };
      },
    };

    const defaultRegistry = createToolRegistry({ transport, planManager: new PlanManager() });
    expect(defaultRegistry.schemas.map((s) => s.name)).not.toContain('filter_view');

    const optInRegistry = createToolRegistry({
      transport,
      planManager: new PlanManager(),
      customTools: [createFilterViewTool(transport)],
    });
    expect(optInRegistry.schemas.map((s) => s.name)).toContain('filter_view');

    const res = await optInRegistry.execute({
      id: 'fv-1',
      name: 'filter_view',
      arguments: { keepTexts: ['Sunset Sail'] },
    });
    expect(res.ok).toBe(true);
    expect(calls).toEqual([{ name: 'filter_view', args: { keepTexts: ['Sunset Sail'] } }]);
  });
});

describe('pruneStaleSnapshots unchanged-page preservation', () => {
  it('preserves an earlier full snapshot across a different-hash narrower snapshot when no mutating tool ran', () => {
    const fullContent = 'FULL PAGE WITH ALL 20 CARDS\n'.repeat(10);
    const narrowedContent = 'NARROWED QUERY SNAPSHOT';
    const messages: ChatMessage[] = [
      { role: 'system', content: 'SYSTEM' },
      { role: 'user', content: 'Filter > 4.98' },
      {
        role: 'tool',
        toolCallId: 't1',
        toolName: 'get_full_page',
        content: JSON.stringify({ ok: true, result: {}, snapshot: makeSnapshot(fullContent, 'hash-full') }),
      },
      {
        role: 'tool',
        toolCallId: 't2',
        toolName: 'query_table',
        content: JSON.stringify({ ok: false, errorCode: 'ACTION_FAILED', error: 'No table' }),
      },
      {
        role: 'tool',
        toolCallId: 't3',
        toolName: 'get_current_page',
        content: JSON.stringify({ ok: true, result: {}, snapshot: makeSnapshot(narrowedContent, 'hash-compact') }),
      },
    ];

    const pruned = pruneStaleSnapshots(messages);
    expect(JSON.parse(pruned[2].content).snapshot.content).toBe(fullContent);
    expect(JSON.parse(pruned[4].content).snapshot.content).toBe(narrowedContent);
  });

  it('prunes the earlier full snapshot once a mutating tool runs in between', () => {
    const fullContent = 'FULL PAGE WITH ALL 20 CARDS\n'.repeat(10);
    const afterMutationContent = 'FILTERED SNAPSHOT';
    const messages: ChatMessage[] = [
      { role: 'system', content: 'SYSTEM' },
      { role: 'user', content: 'Filter > 4.98' },
      {
        role: 'tool',
        toolCallId: 't1',
        toolName: 'get_full_page',
        content: JSON.stringify({ ok: true, result: {}, snapshot: makeSnapshot(fullContent, 'hash-full') }),
      },
      {
        role: 'tool',
        toolCallId: 't2',
        toolName: 'filter_view',
        content: JSON.stringify({ ok: true, result: {}, snapshot: makeSnapshot(afterMutationContent, 'hash-filtered') }),
      },
    ];

    const pruned = pruneStaleSnapshots(messages);
    expect(JSON.parse(pruned[2].content).snapshot.content).toBe(
      '[previous DOM snapshot omitted — use latest snapshot]',
    );
    expect(JSON.parse(pruned[3].content).snapshot.content).toBe(afterMutationContent);
  });
});
