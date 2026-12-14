import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BrowserDomController,
  BrowserDomHarness,
  LocalToolTransport,
  type ChatMessage,
  type LlmClient,
} from '../src/index.js';
import {
  compactSnapshotContent,
  fullSnapshotContent,
} from '../src/browser/compact-snapshot.js';
import { demoApps } from '../demo/main.js';
import { installLayoutBoxMocks } from './helpers/layout.js';

function findIndex(content: string, pattern: RegExp): number {
  for (const line of content.split('\n')) {
    if (pattern.test(line)) {
      const match = /^\s*\*?\[(\d+)\]/.exec(line);
      if (match) return Number(match[1]);
    }
  }
  throw new Error(`Pattern ${pattern} not found in snapshot:\n${content}`);
}

function getLastSnapshotContent(messages: readonly ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === 'tool') {
      const parsed = JSON.parse(msg.content) as { snapshot?: { content?: string } };
      if (parsed.snapshot?.content) return parsed.snapshot.content;
    }
  }
  throw new Error('No tool snapshot found in messages');
}

describe('Ops Admin Console edge-case prompt smoke tests', () => {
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

  function mountOpsAdmin() {
    const host = document.createElement('main');
    document.body.append(host);
    const def = demoApps.find((a) => a.id === 'ops-admin')!;
    const app = def.mount(host, { doc: document, win: window, seed: 17 });
    disposables.push(app);
    const controller = new BrowserDomController({
      navigate: (path) => app.navigate(path),
      settleQuietMs: 0,
    });
    disposables.push(controller);
    return { host, app, controller };
  }

  it('Prompt: "filter to suspended users only" -> filters via Status select and updates URL + footer total', async () => {
    const { controller } = mountOpsAdmin();
    let turn = 0;
    const llm: LlmClient = {
      async complete(input) {
        turn += 1;
        if (turn === 1) {
          return {
            content: '',
            toolCalls: [{ id: 'c1', name: 'get_current_page', arguments: {} }],
          };
        }
        if (turn === 2) {
          const snap = getLastSnapshotContent(input.messages);
          const statusIdx = findIndex(snap, /combobox "Status"/);
          return {
            content: '',
            toolCalls: [
              { id: 'c2', name: 'dom_action', arguments: { op: 'select', index: statusIdx, value: 'Suspended' } },
            ],
          };
        }
        const snap = getLastSnapshotContent(input.messages);
        const totalMatch = /Showing 1–29 of (\d+) users/.exec(snap);
        return {
          content: `Filtered to suspended users (${totalMatch?.[1] ?? 'unknown'} total).`,
          toolCalls: [],
        };
      },
    };

    const harness = new BrowserDomHarness({
      llm,
      transport: new LocalToolTransport(controller),
    });

    const result = await harness.run('filter to suspended users only', {
      currentUrl: window.location.href,
    });

    expect(result.stopReason).toBe('completed');
    expect(window.location.search).toContain('status=suspended');
    expect(result.reply).toMatch(/Filtered to suspended users \(\d+ total\)/);
    expect(document.querySelector('.ops-footer')?.textContent).toMatch(/Showing 1–29 of \d+ users/);
    expect(document.querySelector('.ops-footer')?.textContent).not.toContain('of 10000 users');
  });

  it('Prompt: "how many initech suspended users are there?" -> filters by Status=Suspended + Search="Initech" and reads exact footer count', async () => {
    const { controller } = mountOpsAdmin();
    let turn = 0;
    const llm: LlmClient = {
      async complete(input) {
        turn += 1;
        if (turn === 1) {
          return {
            content: '',
            toolCalls: [{ id: 'c1', name: 'get_current_page', arguments: {} }],
          };
        }
        if (turn === 2) {
          const snap = getLastSnapshotContent(input.messages);
          const statusIdx = findIndex(snap, /combobox "Status"/);
          return {
            content: '',
            toolCalls: [
              { id: 'c2', name: 'dom_action', arguments: { op: 'select', index: statusIdx, value: 'Suspended' } },
            ],
          };
        }
        if (turn === 3) {
          const snap = getLastSnapshotContent(input.messages);
          const searchIdx = findIndex(snap, /textbox "Search users"/);
          return {
            content: '',
            toolCalls: [
              { id: 'c3', name: 'dom_action', arguments: { op: 'input', index: searchIdx, value: 'Initech' } },
            ],
          };
        }
        const snap = getLastSnapshotContent(input.messages);
        const totalMatch = /Showing 1–29 of (\d+) users/.exec(snap);
        return {
          content: `There are ${totalMatch?.[1]} suspended Initech users.`,
          toolCalls: [],
        };
      },
    };

    const harness = new BrowserDomHarness({
      llm,
      transport: new LocalToolTransport(controller),
    });

    const result = await harness.run('how many initech suspended users are there?', {
      currentUrl: window.location.href,
    });

    expect(result.stopReason).toBe('completed');
    expect(window.location.search).toContain('status=suspended');
    expect(window.location.search).toContain('q=Initech');
    const footerCount = Number(/of (\d+) users/.exec(document.querySelector('.ops-footer')?.textContent ?? '')?.[1]);
    expect(footerCount).toBeGreaterThan(100);
    expect(result.reply).toBe(`There are ${footerCount} suspended Initech users.`);
  });

  it('Prompt: "how many total users are there" -> reads live directory total from snapshot', async () => {
    const { controller } = mountOpsAdmin();
    let turn = 0;
    const llm: LlmClient = {
      async complete(input) {
        turn += 1;
        if (turn === 1) {
          return {
            content: '',
            toolCalls: [{ id: 'c1', name: 'get_full_page', arguments: { query: 'total users' } }],
          };
        }
        const snap = getLastSnapshotContent(input.messages);
        const totalMatch = /of (\d+) users/.exec(snap);
        return {
          content: `There are ${totalMatch?.[1]} total users.`,
          toolCalls: [],
        };
      },
    };

    const harness = new BrowserDomHarness({
      llm,
      transport: new LocalToolTransport(controller),
    });

    const result = await harness.run('how many total users are there', {
      currentUrl: window.location.href,
    });

    expect(result.stopReason).toBe('completed');
    expect(result.reply).toBe('There are 10000 total users.');
  });

  it('Prompt: "how many from the US region" -> flags virtualized table, queries exact count via query_table, and preserves honesty rule', async () => {
    const { host, controller } = mountOpsAdmin();
    const seenMessages: ChatMessage[][] = [];

    // 1. Verify compact + full snapshot container output explicitly flags the virtualized ops-admin table
    const tableWrap = host.querySelector('.ops-table-wrap')!;
    const rawWithContainer = '[5]<div class="ops-table-wrap">ID Name Status Email Company /> ';
    const compactText = compactSnapshotContent(rawWithContainer, (idx) => (idx === 5 ? tableWrap : null));
    const fullText = fullSnapshotContent(rawWithContainer, (idx) => (idx === 5 ? tableWrap : null));

    expect(compactText).toContain(
      '[virtualized table: 29 data rows currently rendered in DOM; off-screen rows are not in DOM; use query_table to filter/count all rows]',
    );
    expect(fullText).toContain(
      '[virtualized table: 29 data rows currently rendered in DOM; off-screen rows are not in DOM; use query_table to filter/count all rows]',
    );

    // 2. Verify the harness executes query_table({ where: { Region: 'US' } }) and returns the exact US count
    let turn = 0;
    let observedMatchedRows: number | undefined;
    const llm: LlmClient = {
      async complete(input) {
        seenMessages.push(input.messages.map((m) => ({ ...m })));
        turn += 1;
        if (turn === 1) {
          return {
            content: '',
            toolCalls: [{ id: 'c1', name: 'query_table', arguments: { where: { Region: 'US' } } }],
          };
        }
        const toolMsg = [...input.messages].reverse().find((m) => m.role === 'tool');
        const parsed = JSON.parse(toolMsg!.content) as {
          ok: boolean;
          result?: { matchedRows: number; scannedRows: number; partial: boolean };
        };
        observedMatchedRows = parsed.result?.matchedRows;
        return {
          content: `There are ${parsed.result?.matchedRows} users from the US region (out of ${parsed.result?.scannedRows} scanned).`,
          toolCalls: [],
        };
      },
    };

    const harness = new BrowserDomHarness({
      llm,
      transport: new LocalToolTransport(controller),
    });

    window.history.replaceState({}, '', '/?status=suspended');
    const result = await harness.run('how many from the US region', {
      currentUrl: window.location.href,
    });

    expect(result.stopReason).toBe('completed');
    expect(observedMatchedRows).toBe(3334);
    expect(result.reply).toBe('There are 3334 users from the US region (out of 10000 scanned).');
    const turn2Messages = seenMessages[1];
    // System prompt carries the partial-view honesty rule
    expect(turn2Messages[0].role).toBe('system');
    expect(turn2Messages[0].content).toContain('shows only a subset of records');
    // Turn context is framed as harness browser state, not bare "Current URL:"
    const turnContext = turn2Messages[turn2Messages.length - 1];
    expect(turnContext.content).toBe(
      `[Browser state: viewing ${window.location.href} inside this tab via DOM snapshots]`,
    );
    expect(turnContext.content).not.toMatch(/^Current URL:/);

    // 3. Confirm searching "US" in the ops-admin Search box is NOT a region filter
    //    (it substring-matches "user<id>@..." emails across EU/APAC rows too: 9,997 of 10,000!)
    const snap = await controller.inspectDom();
    const searchIdx = findIndex(snap.snapshot!.content, /textbox "Search users"/);
    await controller.domAction({ op: 'input', index: searchIdx, value: 'US' });
    expect(document.querySelector('.ops-footer')?.textContent).toBe('Showing 1–29 of 9997 users');
  });
});
