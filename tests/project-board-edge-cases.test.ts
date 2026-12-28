import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BrowserDomController,
  BrowserDomHarness,
  LocalToolTransport,
  type ChatMessage,
  type LlmClient,
} from '../src/index.js';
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

describe('Project Board edge-case E2E smoke test matrix', () => {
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

  function mountBoard(opts?: { settleQuietMs?: number; settleMaxMs?: number }) {
    const host = document.createElement('main');
    document.body.append(host);
    const def = demoApps.find((a) => a.id === 'project-board')!;
    const app = def.mount(host, { doc: document, win: window, seed: 41 });
    disposables.push(app);
    const controller = new BrowserDomController({
      navigate: (path) => app.navigate(path),
      settleQuietMs: opts?.settleQuietMs ?? 0,
      settleMaxMs: opts?.settleMaxMs ?? 600,
    });
    disposables.push(controller);
    return { host, app, controller };
  }

  it('1. Scrollable .bboard & .bcol (real-browser overflow) keep all kanban cards individually indexed', async () => {
    const { host, controller } = mountBoard();
    const board = host.querySelector('.bboard') as HTMLElement;
    board.style.overflowX = 'auto';
    Object.defineProperty(board, 'scrollWidth', { value: 1150, configurable: true });
    Object.defineProperty(board, 'clientWidth', { value: 900, configurable: true });

    for (const col of Array.from(host.querySelectorAll('.bcol')) as HTMLElement[]) {
      col.style.overflowY = 'auto';
      Object.defineProperty(col, 'scrollHeight', { value: 900, configurable: true });
      Object.defineProperty(col, 'clientHeight', { value: 500, configurable: true });
    }

    const res = await controller.inspectDom();
    expect(res.ok).toBe(true);
    const content = res.snapshot!.content;

    expect(content).not.toContain('call get_full_page to inspect all');
    expect(content).toMatch(/\[\d+\] article "API migration Sam Platform"/);
    expect(content).toMatch(/\[\d+\] article "Fix login bug Priya · 2026-12-18 Bug Auth"/);
    expect(content).toMatch(/\[\d+\] article "Launch page polish Alex Web"/);
  });

  it('2. Drag & drop moves a card across columns via drag_and_drop', async () => {
    const { app, controller } = mountBoard();
    const snap = await controller.inspectDom();
    expect(snap.ok).toBe(true);

    const priyaIdx = findIndex(snap.snapshot!.content, /article "Fix login bug Priya/);
    const doneCardIdx = findIndex(snap.snapshot!.content, /article "Launch page polish Alex/);

    const dragRes = await controller.domAction({
      op: 'drag_and_drop',
      index: priyaIdx,
      targetIndex: doneCardIdx,
    });
    expect(dragRes.ok).toBe(true);
    expect(dragRes.changed).toBe(true);

    const state = app.getState() as { cards: Array<{ id: string; column: string }> };
    expect(state.cards.find((c) => c.id === 'login-priya')?.column).toBe('Done');
  });

  it('3. Right-click context menu moves Priya\'s "Fix login bug" card to Done (disambiguating duplicate titles)', async () => {
    const { app, controller } = mountBoard();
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
          const priyaCardIdx = findIndex(snap, /article "Fix login bug Priya/);
          return {
            content: '',
            toolCalls: [
              { id: 'c2', name: 'dom_action', arguments: { op: 'right_click', index: priyaCardIdx } },
            ],
          };
        }
        if (turn === 3) {
          const snap = getLastSnapshotContent(input.messages);
          const moveDoneIdx = findIndex(snap, /button "Move to Done"/);
          return {
            content: '',
            toolCalls: [
              { id: 'c3', name: 'dom_action', arguments: { op: 'click', index: moveDoneIdx } },
            ],
          };
        }
        return { content: 'Moved Priya\'s Fix login bug card to Done.', toolCalls: [] };
      },
    };

    const harness = new BrowserDomHarness({
      llm,
      transport: new LocalToolTransport(controller),
    });

    const result = await harness.run('Move every Fix login bug card assigned to Priya into Done.', {
      currentUrl: window.location.href,
    });

    expect(result.stopReason).toBe('completed');
    const state = app.getState() as { cards: Array<{ id: string; column: string }> };
    expect(state.cards.find((c) => c.id === 'login-priya')?.column).toBe('Done');
    expect(state.cards.find((c) => c.id === 'login-alex')?.column).toBe('Backlog');
  });

  it.fails('4. Keyboard move (Space -> ArrowRight x 2 -> Enter) moves Priya\'s card from In Progress to Done without losing focus', async () => {
    const { app, controller } = mountBoard();
    const snap = await controller.inspectDom();
    const priyaIdx = findIndex(snap.snapshot!.content, /article "Fix login bug Priya/);

    const armed = await controller.domAction({ op: 'press_key', index: priyaIdx, value: 'Space' });
    expect(armed.ok).toBe(true);
    // 1st ArrowRight: In Progress -> In Review
    await controller.domAction({ op: 'press_key', value: 'ArrowRight' });
    // 2nd ArrowRight: In Review -> Done (currently fails because render() destroys focus -> BODY)
    await controller.domAction({ op: 'press_key', value: 'ArrowRight' });
    await controller.domAction({ op: 'press_key', value: 'Enter' });

    const state = app.getState() as { cards: Array<{ id: string; column: string }> };
    expect(state.cards.find((c) => c.id === 'login-priya')?.column).toBe('Done');
  });

  it.fails('5. 650ms async conflict rollback on 7th move of login-priya is observed before dom_action settles', async () => {
    const { controller } = mountBoard({ settleQuietMs: 120, settleMaxMs: 600 });
    const initialSnap = await controller.inspectDom();
    let priyaIdx = findIndex(initialSnap.snapshot!.content, /article "Fix login bug Priya/);
    await controller.domAction({ op: 'press_key', index: priyaIdx, value: 'Space' });

    // Burn 6 moves so the 7th move triggers the 650ms server-conflict rollback
    for (let i = 0; i < 6; i++) {
      const s = await controller.inspectDom();
      priyaIdx = findIndex(s.snapshot!.content, /article "Fix login bug Priya/);
      const dir = i % 2 === 0 ? 'ArrowRight' : 'ArrowLeft';
      await controller.domAction({ op: 'press_key', index: priyaIdx, value: dir });
    }

    const before7 = await controller.inspectDom();
    priyaIdx = findIndex(before7.snapshot!.content, /article "Fix login bug Priya/);
    const move7 = await controller.domAction({ op: 'press_key', index: priyaIdx, value: 'ArrowRight' });
    expect(move7.ok).toBe(true);
    // Currently fails: default 600ms settle returns before the 650ms rollback + toast fires
    expect(move7.snapshot!.content).toContain('Move failed: server conflict');
  });

  it('6. Overdue cards in In Review surface the semantic "overdue" state in snapshots', async () => {
    const { controller } = mountBoard();
    const res = await controller.inspectDom();
    expect(res.ok).toBe(true);
    const content = res.snapshot!.content;

    expect(content).toMatch(/\[\d+\] article "Review permissions matrix Maya · 2026-11-28 Security" overdue/);
    expect(content).toMatch(/\[\d+\] article "Checkout error states Sam · 2026-12-02 UX" overdue/);
    expect(content).toMatch(/\[\d+\] article "Keyboard navigation audit Priya · 2026-11-30 Accessibility" overdue/);
    expect(content).not.toMatch(/Fix login bug Priya[^\n]*overdue/);
  });

  it('7. <select multiple> Assignees supports single and multi-value selection with full snapshot visibility', async () => {
    const { app, controller } = mountBoard();
    const snap = await controller.inspectDom();
    const apiIdx = findIndex(snap.snapshot!.content, /article "API migration/);

    const openRes = await controller.domAction({ op: 'click', index: apiIdx });
    expect(openRes.ok).toBe(true);
    expect(openRes.snapshot!.content).toContain(
      'combobox "Assignees" multiple value="Sam" options=[Sam | Priya | Alex | Maya]',
    );

    const assignIdx = findIndex(openRes.snapshot!.content, /combobox "Assignees"/);
    const multiRes = await controller.domAction({
      op: 'select',
      index: assignIdx,
      value: 'Sam, Alex',
    });
    expect(multiRes.ok).toBe(true);
    expect(multiRes.snapshot!.content).toContain(
      'combobox "Assignees" multiple value="Sam, Alex"',
    );
    const state = app.getState() as { cards: Array<{ id: string; assignees: string[] }> };
    expect(state.cards.find((c) => c.id === 'api-migration')?.assignees).toEqual(['Sam', 'Alex']);
  });

  it('8. Drawer contenteditable description triggers @sam mention autocomplete and persists', async () => {
    const { app, controller } = mountBoard();
    const snap = await controller.inspectDom();
    const apiIdx = findIndex(snap.snapshot!.content, /article "API migration/);

    const openRes = await controller.domAction({ op: 'click', index: apiIdx });
    expect(openRes.ok).toBe(true);

    const descIdx = findIndex(openRes.snapshot!.content, /textbox "Description"/);
    const inputRes = await controller.domAction({
      op: 'input',
      index: descIdx,
      value: 'Blocked on auth @sam',
    });
    expect(inputRes.ok).toBe(true);
    expect(inputRes.snapshot!.content).toContain('@sam · sam');

    const state = app.getState() as { cards: Array<{ id: string; description: string }> };
    expect(state.cards.find((c) => c.id === 'api-migration')?.description).toBe('Blocked on auth @sam');
  });

  it('9. Subtasks tab labels unlabelled checkboxes and adds a new subtask "Rotate keys"', async () => {
    const { app, controller } = mountBoard();
    const snap = await controller.inspectDom();
    const apiIdx = findIndex(snap.snapshot!.content, /article "API migration/);
    const openRes = await controller.domAction({ op: 'click', index: apiIdx });

    const subtasksTabIdx = findIndex(openRes.snapshot!.content, /button "Subtasks"/);
    const subRes = await controller.domAction({ op: 'click', index: subtasksTabIdx });
    expect(subRes.ok).toBe(true);
    expect(subRes.snapshot!.content).toContain('checkbox "Audit endpoints" unchecked');
    expect(subRes.snapshot!.content).not.toContain('checkbox "on"');

    const addInputIdx = findIndex(subRes.snapshot!.content, /textbox "Add a subtask"/);
    const typed = await controller.domAction({ op: 'input', index: addInputIdx, value: 'Rotate keys' });
    expect(typed.ok).toBe(true);

    const addBtnIdx = findIndex(typed.snapshot!.content, /button "Add"/);
    const added = await controller.domAction({ op: 'click', index: addBtnIdx });
    expect(added.ok).toBe(true);
    expect(added.snapshot!.content).toContain('checkbox "Rotate keys" unchecked');

    const state = app.getState() as { cards: Array<{ id: string; subtasks: string[] }> };
    expect(state.cards.find((c) => c.id === 'api-migration')?.subtasks).toEqual([
      'Audit endpoints',
      'Rotate keys',
    ]);
  });

  it.fails('10. "+ New task" native window.prompt() creates a new card via harness dialog handling', async () => {
    const { app, controller } = mountBoard();
    const promptSpy = vi.spyOn(window, 'prompt').mockReturnValue(null);
    const snap = await controller.inspectDom();
    const newBtnIdx = findIndex(snap.snapshot!.content, /button "＋ New task"/);

    const clickRes = await controller.domAction({ op: 'click', index: newBtnIdx });
    expect(clickRes.ok).toBe(true);
    expect(promptSpy).toHaveBeenCalledWith('Task title');

    // Currently fails: harness has no dialog/prompt response mechanism, so no task is created
    const state = app.getState() as { cards: Array<{ title: string }> };
    expect(state.cards.some((c) => c.title === 'Ship v2')).toBe(true);
  });

  it('11. Command Palette (Control+k) searches cards, opens Priya\'s Fix login bug drawer, and Escape closes', async () => {
    const { controller } = mountBoard();
    await controller.inspectDom();

    const opened = await controller.domAction({ op: 'press_key', value: 'Control+k' });
    expect(opened.ok).toBe(true);
    expect(opened.snapshot!.content).toContain('Jump to a card');

    const searchIdx = findIndex(opened.snapshot!.content, /textbox "Search cards"/);
    const filtered = await controller.domAction({
      op: 'input',
      index: searchIdx,
      value: 'Fix login bug',
    });
    expect(filtered.ok).toBe(true);
    expect(filtered.snapshot!.content).toContain('button "Fix login bug · In Progress"');
    expect(filtered.snapshot!.content).toContain('button "Fix login bug · Backlog"');

    const priyaResultIdx = findIndex(filtered.snapshot!.content, /button "Fix login bug · In Progress"/);
    const drawer = await controller.domAction({ op: 'click', index: priyaResultIdx });
    expect(drawer.ok).toBe(true);
    expect(drawer.snapshot!.content).toContain('combobox "Assignees" multiple value="Priya"');

    const closed = await controller.domAction({ op: 'press_key', value: 'Escape' });
    expect(closed.ok).toBe(true);
    expect(closed.snapshot!.content).not.toContain('button "Delete Card"');
  });

  it('12. Prompt: "how many total projects are there" counts all 7 kanban cards even with scrollable board and query="projects"', async () => {
    const { host, controller } = mountBoard();
    const board = host.querySelector('.bboard') as HTMLElement;
    board.style.overflowX = 'auto';
    Object.defineProperty(board, 'scrollWidth', { value: 1150, configurable: true });
    Object.defineProperty(board, 'clientWidth', { value: 900, configurable: true });

    let turn = 0;
    const llm: LlmClient = {
      async complete(input) {
        turn += 1;
        if (turn === 1) {
          return {
            content: '',
            toolCalls: [{ id: 'c1', name: 'get_current_page', arguments: { query: 'projects' } }],
          };
        }
        const snap = getLastSnapshotContent(input.messages);
        const cardCount = snap
          .split('\n')
          .filter((line) => /^\s*\*?\[\d+\] article "/.test(line)).length;
        return {
          content: `There are ${cardCount} total projects on the board.`,
          toolCalls: [],
        };
      },
    };

    const harness = new BrowserDomHarness({
      llm,
      transport: new LocalToolTransport(controller),
    });

    const result = await harness.run('how many total projects are there', {
      currentUrl: window.location.href,
    });

    expect(result.stopReason).toBe('completed');
    expect(result.reply).toBe('There are 7 total projects on the board.');
  });
});
