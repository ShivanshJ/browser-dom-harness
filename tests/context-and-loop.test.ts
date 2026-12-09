import { describe, expect, it, vi } from 'vitest';
import {
  BrowserDomHarness,
  type HarnessConfig,
} from '../src/core/loop.js';
import {
  detectStuckLoop,
  pruneStaleSnapshots,
} from '../src/core/context.js';
import type {
  AppMap,
  BrowserToolName,
  ChatMessage,
  DomSnapshot,
  HarnessEvent,
  LlmClient,
  LlmResponse,
  PlanStep,
  ToolResult,
  ToolSchema,
  ToolTransport,
} from '../src/core/types.js';

const TEST_APP_MAP: AppMap = {
  appName: 'Acme Cloud',
  pages: [
    {
      path: '/dashboard',
      title: 'Dashboard',
      description: 'Main workspace dashboard with top profile bar',
      surfaces: [
        {
          name: 'Header',
          description: 'Global user bar',
          elements: ['Profile button', 'Dark mode switch'],
        },
      ],
    },
    {
      path: '/account',
      title: 'Account Settings',
      description: 'User profile email and account actions',
      actions: ['delete_account'],
    },
  ],
  actions: [
    {
      name: 'delete_account',
      description: 'Permanently delete the user account',
      destructive: true,
    },
  ],
};

function makeSnapshot(url: string, content: string, hash: string): DomSnapshot {
  return {
    url,
    title: 'Acme Cloud',
    header: 'Page info',
    content,
    footer: '[End of page]',
    hash,
    timestamp: 1_700_000_000_000,
  };
}

function createScriptedLlm(
  steps: Array<
    (input: {
      messages: ChatMessage[];
      tools: ToolSchema[];
      parallelToolCalls: boolean;
      signal?: AbortSignal;
    }) => LlmResponse | Promise<LlmResponse>
  >,
): {
  llm: LlmClient;
  calls: Array<{
    messages: ChatMessage[];
    tools: ToolSchema[];
    parallelToolCalls: boolean;
  }>;
} {
  const calls: Array<{
    messages: ChatMessage[];
    tools: ToolSchema[];
    parallelToolCalls: boolean;
  }> = [];
  let index = 0;

  const llm: LlmClient = {
    async complete(input) {
      calls.push({
        messages: input.messages.map((m) => ({ ...m })),
        tools: input.tools,
        parallelToolCalls: input.parallelToolCalls,
      });
      const handler = steps[index++];
      if (!handler) {
        throw new Error(`Unexpected LLM call #${index}`);
      }
      return handler(input);
    },
  };

  return { llm, calls };
}

function createHarness(
  overrides: Partial<HarnessConfig> & {
    llm: LlmClient;
    transport: ToolTransport;
  },
): BrowserDomHarness {
  return new BrowserDomHarness({
    appMap: TEST_APP_MAP,
    ...overrides,
  });
}

describe('context utilities', () => {
  it('pruneStaleSnapshots collapses older tool snapshots while preserving the latest and system prompt', () => {
    const snap1 = makeSnapshot('https://app.test/a', 'OLD SNAPSHOT CONTENT', 'h1');
    const snap2 = makeSnapshot('https://app.test/b', 'LATEST SNAPSHOT CONTENT', 'h2');

    const original: ChatMessage[] = [
      { role: 'system', content: 'STATIC SYSTEM PROMPT' },
      { role: 'user', content: 'Turn on dark mode' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'c1', name: 'inspect_dom', arguments: {} }],
      },
      {
        role: 'tool',
        toolCallId: 'c1',
        toolName: 'inspect_dom',
        content: JSON.stringify({
          ok: true,
          result: { url: 'https://app.test/a', title: 'A' },
          snapshot: snap1,
        }),
      },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'c2', name: 'dom_action', arguments: { op: 'click', index: 10, target: 'Button' } }],
      },
      {
        role: 'tool',
        toolCallId: 'c2',
        toolName: 'dom_action',
        content: JSON.stringify({
          ok: true,
          result: { op: 'click', message: 'Clicked' },
          snapshot: snap2,
          changed: true,
        }),
      },
    ];

    const originalSnap1Content = original[3].content;
    const pruned = pruneStaleSnapshots(original);

    expect(pruned).not.toBe(original);
    // Input messages remain untouched (immutable)
    expect(original[3].content).toBe(originalSnap1Content);
    expect(JSON.parse(original[3].content).snapshot.content).toBe('OLD SNAPSHOT CONTENT');

    // Static system prompt untouched
    expect(pruned[0]).toEqual({ role: 'system', content: 'STATIC SYSTEM PROMPT' });

    // Older snapshot content collapsed
    const prunedOld = JSON.parse(pruned[3].content);
    expect(prunedOld.snapshot.content).toBe(
      '[previous DOM snapshot omitted — use latest snapshot]',
    );
    expect(prunedOld.snapshot.url).toBe('https://app.test/a');

    // Latest snapshot intact
    const prunedLatest = JSON.parse(pruned[5].content);
    expect(prunedLatest.snapshot.content).toBe('LATEST SNAPSHOT CONTENT');
  });

  it('detectStuckLoop nudges only after 2 consecutive identical failing or no-change calls', () => {
    const target = { name: 'dom_action', argsKey: '{"index":7,"op":"click"}' };

    expect(detectStuckLoop([], target)).toBeNull();
    expect(
      detectStuckLoop([{ ...target, ok: false }], target),
    ).toBeNull();
    expect(
      detectStuckLoop(
        [
          { ...target, ok: true, changed: true },
          { ...target, ok: false },
        ],
        target,
      ),
    ).toBeNull();

    const failNudge = detectStuckLoop(
      [
        { ...target, ok: false },
        { ...target, ok: false },
      ],
      target,
    );
    expect(failNudge).toBeTypeOf('string');
    expect(failNudge?.length).toBeGreaterThan(10);

    const noChangeNudge = detectStuckLoop(
      [
        { ...target, ok: true, changed: false },
        { ...target, ok: true, changed: false },
      ],
      target,
    );
    expect(noChangeNudge).toBeTypeOf('string');
  });
});

describe('BrowserDomHarness ReAct loop', () => {
  it('executes the multi-turn dark mode trace and stops cleanly as completed', async () => {
    const snapInitial = makeSnapshot(
      'https://app.test/dashboard',
      '[10]<button id="user-profile-button">Profile />',
      'hash-1',
    );
    const snapMenuOpen = makeSnapshot(
      'https://app.test/dashboard',
      '[10]<button id="user-profile-button">Profile />\n[12]<button role="switch" aria-checked="false">Dark />',
      'hash-2',
    );
    const snapDarkOn = makeSnapshot(
      'https://app.test/dashboard',
      '[10]<button id="user-profile-button">Profile />\n[12]<button role="switch" aria-checked="true">Dark />',
      'hash-3',
    );

    const transport: ToolTransport = {
      executeBrowserTool: vi.fn(
        async (name: BrowserToolName, args: Record<string, unknown>): Promise<ToolResult> => {
          if (name === 'inspect_dom') {
            return {
              ok: true,
              result: { url: snapInitial.url, title: snapInitial.title },
              snapshot: snapInitial,
              changed: false,
            };
          }
          if (name === 'dom_action' && args.op === 'click' && args.index === 10) {
            return {
              ok: true,
              result: { op: 'click', message: 'Opened profile menu' },
              snapshot: snapMenuOpen,
              changed: true,
            };
          }
          if (name === 'dom_action' && args.op === 'click' && args.index === 12) {
            return {
              ok: true,
              result: { op: 'click', message: 'Enabled dark mode' },
              snapshot: snapDarkOn,
              changed: true,
            };
          }
          throw new Error(`Unexpected browser tool ${name}`);
        },
      ),
    };

    const { llm, calls } = createScriptedLlm([
      () => ({
        content: '',
        toolCalls: [{ id: 'tc-1', name: 'inspect_dom', arguments: {} }],
      }),
      () => ({
        content: '',
        toolCalls: [{ id: 'tc-2', name: 'dom_action', arguments: { op: 'click', index: 10, target: 'Button' } }],
      }),
      () => ({
        content: '',
        toolCalls: [{ id: 'tc-3', name: 'dom_action', arguments: { op: 'click', index: 12, target: 'Button' } }],
      }),
      () => ({
        content: 'Switched to dark mode.',
        toolCalls: [],
      }),
    ]);

    const harness = createHarness({ llm, transport });
    const events: HarnessEvent[] = [];
    const unsubscribe = harness.subscribe((e) => events.push(e));

    const result = await harness.run('Switch to dark mode');
    unsubscribe();

    expect(result.stopReason).toBe('completed');
    expect(result.turns).toBe(4);
    expect(result.reply).toBe('Switched to dark mode.');
    expect(calls).toHaveLength(4);
    for (const call of calls) {
      expect(call.parallelToolCalls).toBe(false);
      expect(call.tools.map((t) => t.name)).toEqual([
        'search_map',
        'inspect_page',
        'call_api',
        'navigate',
        'inspect_dom',
        'dom_action',
        'highlight',
        'update_plan',
      ]);
    }
    expect(events.some((e) => e.type === 'run_start')).toBe(true);
    expect(events.some((e) => e.type === 'run_complete')).toBe(true);
    expect(events.filter((e) => e.type === 'tool_result')).toHaveLength(3);
  });

  it('passes exact ELEMENT_DISABLED failure JSON to the LLM so the agent can fill prerequisites and recover', async () => {
    const disabledSnapshot = makeSnapshot(
      'https://app.test/account',
      '[3]<input id="email" placeholder="Email" />\n[7]<button id="save" disabled=true>Save />',
      'hash-disabled',
    );
    const enabledSnapshot = makeSnapshot(
      'https://app.test/account',
      '[3]<input id="email" value="alice@acme.io" />\n[7]<button id="save">Save />',
      'hash-enabled',
    );
    const savedSnapshot = makeSnapshot(
      'https://app.test/account',
      '[3]<input id="email" value="alice@acme.io" />\n[7]<button id="save">Save />\nSaved!',
      'hash-saved',
    );

    const exactFailure: ToolResult = {
      ok: false,
      errorCode: 'ELEMENT_DISABLED',
      error: 'Cannot click element [7]: disabled',
      snapshot: disabledSnapshot,
    };

    let emailFilled = false;
    const transport: ToolTransport = {
      executeBrowserTool: vi.fn(async (_name, args): Promise<ToolResult> => {
        if (args.op === 'click' && args.index === 7 && !emailFilled) {
          return exactFailure;
        }
        if (args.op === 'input' && args.index === 3) {
          emailFilled = true;
          return {
            ok: true,
            result: { op: 'input', message: 'Typed email' },
            snapshot: enabledSnapshot,
            changed: true,
          };
        }
        if (args.op === 'click' && args.index === 7 && emailFilled) {
          return {
            ok: true,
            result: { op: 'click', message: 'Saved' },
            snapshot: savedSnapshot,
            changed: true,
          };
        }
        throw new Error('Unexpected action');
      }),
    };

    const { llm, calls } = createScriptedLlm([
      () => ({
        content: '',
        toolCalls: [{ id: 'tc-1', name: 'dom_action', arguments: { op: 'click', index: 7, target: 'Button' } }],
      }),
      () => ({
        content: '',
        toolCalls: [
          {
            id: 'tc-2',
            name: 'dom_action',
            arguments: { op: 'input', index: 3, target: 'Email', value: 'alice@acme.io' },
          },
        ],
      }),
      () => ({
        content: '',
        toolCalls: [{ id: 'tc-3', name: 'dom_action', arguments: { op: 'click', index: 7, target: 'Button' } }],
      }),
      () => ({
        content: 'Filled your email and saved the form.',
        toolCalls: [],
      }),
    ]);

    const harness = createHarness({ llm, transport });
    const result = await harness.run('Save the account form');

    expect(result.stopReason).toBe('completed');
    expect(result.reply).toBe('Filled your email and saved the form.');

    // Turn 2 received the exact failure JSON from Turn 1
    const turn2ToolMsg = calls[1].messages.find((m) => m.role === 'tool');
    expect(turn2ToolMsg).toBeDefined();
    expect(JSON.parse(turn2ToolMsg!.content)).toEqual(exactFailure);
  });

  it('keeps static system prompt immutable across turns while updating dynamic turn context and plan state', async () => {
    const initialPlan: PlanStep[] = [
      { id: '1', title: 'Open settings', status: 'pending' },
      { id: '2', title: 'Enable dark mode', status: 'pending' },
    ];

    const transport: ToolTransport = {
      executeBrowserTool: vi.fn(async (): Promise<ToolResult> => ({
        ok: true,
        result: { path: '/settings', url: 'https://app.test/settings' },
        snapshot: makeSnapshot('https://app.test/settings', '[1]<button>Dark />', 's1'),
        changed: true,
      })),
    };

    const { llm, calls } = createScriptedLlm([
      () => ({
        content: '',
        toolCalls: [
          {
            id: 'tc-1',
            name: 'update_plan',
            arguments: {
              steps: [
                { id: '1', title: 'Open settings', status: 'completed' },
                { id: '2', title: 'Enable dark mode', status: 'in_progress' },
              ],
            },
          },
        ],
      }),
      () => ({
        content: '',
        toolCalls: [{ id: 'tc-2', name: 'navigate', arguments: { path: '/settings' } }],
      }),
      () => ({
        content: '',
        toolCalls: [
          {
            id: 'tc-3',
            name: 'update_plan',
            arguments: {
              steps: [
                { id: '1', title: 'Open settings', status: 'completed' },
                { id: '2', title: 'Enable dark mode', status: 'completed' },
              ],
            },
          },
        ],
      }),
      () => ({
        content: 'All steps completed.',
        toolCalls: [],
      }),
    ]);

    const harness = createHarness({ llm, transport });
    const planEvents: PlanStep[][] = [];
    harness.subscribe((event) => {
      if (event.type === 'plan_updated') {
        planEvents.push(event.plan);
      }
    });

    const result = await harness.run('Complete dark mode setup', {
      plan: initialPlan,
      currentUrl: 'https://app.test/dashboard',
    });

    expect(result.stopReason).toBe('completed');
    expect(result.plan).toEqual([
      { id: '1', title: 'Open settings', status: 'completed' },
      { id: '2', title: 'Enable dark mode', status: 'completed' },
    ]);
    expect(harness.getPlan()).toEqual(result.plan);
    expect(planEvents).toHaveLength(2);

    // Static system prompt stays identical across every turn and contains no dynamic plan/URL
    const sysPrompts = calls.map((c) => c.messages[0].content);
    expect(new Set(sysPrompts).size).toBe(1);
    expect(sysPrompts[0]).not.toContain('Open settings');
    expect(sysPrompts[0]).not.toContain('https://app.test/dashboard');

    // Dynamic turn context message reflects current plan & URL per turn
    expect(calls[0].messages.at(-1)?.content).toContain('[pending] 1: Open settings');
    expect(calls[0].messages.at(-1)?.content).toContain('https://app.test/dashboard');
    expect(calls[1].messages.at(-1)?.content).toContain('[completed] 1: Open settings');
    expect(calls[1].messages.at(-1)?.content).toContain('[in_progress] 2: Enable dark mode');
    expect(calls[2].messages.at(-1)?.content).toContain('https://app.test/settings');
  });

  it('returns INVALID_ARGS and UNKNOWN_TOOL to the loop without throwing or calling transport', async () => {
    const transport: ToolTransport = {
      executeBrowserTool: vi.fn(async (): Promise<ToolResult> => ({
        ok: true,
        result: {},
      })),
    };

    const { llm, calls } = createScriptedLlm([
      () => ({
        content: '',
        toolCalls: [{ id: 'tc-1', name: 'dom_action', arguments: { op: 'click' } }],
      }),
      () => ({
        content: '',
        toolCalls: [{ id: 'tc-2', name: 'nonexistent_tool', arguments: {} }],
      }),
      () => ({
        content: 'Recovered after invalid tool calls.',
        toolCalls: [],
      }),
    ]);

    const harness = createHarness({ llm, transport });
    const result = await harness.run('Test validation');

    expect(result.stopReason).toBe('completed');
    expect(transport.executeBrowserTool).not.toHaveBeenCalled();

    const toolMsgs = calls[2].messages.filter((m) => m.role === 'tool');
    expect(toolMsgs).toHaveLength(2);
    expect(JSON.parse(toolMsgs[0].content).errorCode).toBe('INVALID_ARGS');
    expect(JSON.parse(toolMsgs[1].content).errorCode).toBe('UNKNOWN_TOOL');
  });

  it('appends a recovery nudge on the third identical failing call so small models pivot', async () => {
    const disabledSnapshot = makeSnapshot(
      'https://app.test/account',
      '[7]<button disabled=true>Save />',
      'same-hash',
    );
    const transport: ToolTransport = {
      executeBrowserTool: vi.fn(async (): Promise<ToolResult> => ({
        ok: false,
        errorCode: 'ELEMENT_DISABLED',
        error: 'Cannot click element [7]: disabled',
        snapshot: disabledSnapshot,
      })),
    };

    const { llm, calls } = createScriptedLlm([
      () => ({
        content: '',
        toolCalls: [{ id: 'tc-1', name: 'dom_action', arguments: { op: 'click', index: 7, target: 'Button' } }],
      }),
      () => ({
        content: '',
        toolCalls: [{ id: 'tc-2', name: 'dom_action', arguments: { op: 'click', index: 7, target: 'Button' } }],
      }),
      () => ({
        content: '',
        toolCalls: [{ id: 'tc-3', name: 'dom_action', arguments: { op: 'click', index: 7, target: 'Button' } }],
      }),
      () => ({
        content: 'Stopping because Save is disabled.',
        toolCalls: [],
      }),
    ]);

    const harness = createHarness({ llm, transport });
    const result = await harness.run('Click save');

    expect(result.stopReason).toBe('completed');
    const turn4ToolMsgs = calls[3].messages.filter((m) => m.role === 'tool');
    expect(turn4ToolMsgs).toHaveLength(3);

    const thirdPayload = JSON.parse(turn4ToolMsgs[2].content);
    expect(thirdPayload.errorCode).toBe('ELEMENT_DISABLED');
    expect(thirdPayload.error).toMatch(/attempted twice|repeat|pivot|precondition/i);
  });

  it('enforces beforeToolCall safety gate and returns BLOCKED_BY_HOOK without invoking handler', async () => {
    const deleteHandler = vi.fn(async () => ({ deleted: true }));
    const transport: ToolTransport = {
      executeBrowserTool: vi.fn(async (): Promise<ToolResult> => ({
        ok: true,
        result: {},
      })),
    };

    const { llm, calls } = createScriptedLlm([
      () => ({
        content: '',
        toolCalls: [
          {
            id: 'tc-1',
            name: 'call_api',
            arguments: { action: 'delete_account', args: { confirm: true } },
          },
        ],
      }),
      () => ({
        content: 'Account deletion was cancelled.',
        toolCalls: [],
      }),
    ]);

    const harness = createHarness({
      llm,
      transport,
      apiHandlers: { delete_account: deleteHandler },
      beforeToolCall: async (call) => {
        if (call.name === 'call_api' && call.arguments.action === 'delete_account') {
          return { allow: false, reason: 'User cancelled destructive action' };
        }
        return { allow: true };
      },
    });

    const result = await harness.run('Delete my account');

    expect(result.stopReason).toBe('completed');
    expect(deleteHandler).not.toHaveBeenCalled();

    const toolMsg = calls[1].messages.find((m) => m.role === 'tool');
    expect(JSON.parse(toolMsg!.content)).toEqual({
      ok: false,
      errorCode: 'BLOCKED_BY_HOOK',
      error: 'User cancelled destructive action',
    });
  });

  it('prunes stale snapshots in multi-turn runs by default without mutating static system prompt', async () => {
    const snap1 = makeSnapshot('https://app.test/1', 'FIRST_PAGE_DOM_MARKER', 'h1');
    const snap2 = makeSnapshot('https://app.test/2', 'SECOND_PAGE_DOM_MARKER', 'h2');

    let step = 0;
    const transport: ToolTransport = {
      executeBrowserTool: vi.fn(async (): Promise<ToolResult> => {
        step++;
        return step === 1
          ? { ok: true, result: { url: snap1.url }, snapshot: snap1 }
          : { ok: true, result: { url: snap2.url }, snapshot: snap2, changed: true };
      }),
    };

    const { llm, calls } = createScriptedLlm([
      () => ({
        content: '',
        toolCalls: [{ id: 'tc-1', name: 'inspect_dom', arguments: {} }],
      }),
      () => ({
        content: '',
        toolCalls: [{ id: 'tc-2', name: 'navigate', arguments: { path: '/2' } }],
      }),
      () => ({
        content: 'Done navigating.',
        toolCalls: [],
      }),
    ]);

    const harness = createHarness({ llm, transport });
    await harness.run('Inspect then navigate');

    const turn3ToolMsgs = calls[2].messages.filter((m) => m.role === 'tool');
    expect(turn3ToolMsgs).toHaveLength(2);
    expect(JSON.parse(turn3ToolMsgs[0].content).snapshot.content).toBe(
      '[previous DOM snapshot omitted — use latest snapshot]',
    );
    expect(JSON.parse(turn3ToolMsgs[1].content).snapshot.content).toBe(
      'SECOND_PAGE_DOM_MARKER',
    );
  });

  it('stops cleanly at maxTurns and handles pre-aborted and mid-run AbortSignal', async () => {
    const transport: ToolTransport = {
      executeBrowserTool: vi.fn(async (): Promise<ToolResult> => ({
        ok: true,
        result: { url: 'https://app.test', title: 'Test' },
        snapshot: makeSnapshot('https://app.test', '[1]<button>Go />', 'h1'),
        changed: true,
      })),
    };

    // 1. maxTurns cap
    const infiniteLlm = createScriptedLlm([
      () => ({ content: '', toolCalls: [{ id: '1', name: 'inspect_dom', arguments: {} }] }),
      () => ({ content: '', toolCalls: [{ id: '2', name: 'inspect_dom', arguments: {} }] }),
      () => ({ content: '', toolCalls: [{ id: '3', name: 'inspect_dom', arguments: {} }] }),
    ]);

    const cappedHarness = createHarness({
      llm: infiniteLlm.llm,
      transport,
      maxTurns: 3,
    });
    const maxResult = await cappedHarness.run('Keep inspecting');
    expect(maxResult.stopReason).toBe('max_turns');
    expect(maxResult.turns).toBe(3);

    // 2. Pre-aborted signal
    const preAbortedController = new AbortController();
    preAbortedController.abort();
    const neverCalledLlm: LlmClient = {
      complete: vi.fn(async () => ({ content: 'should not run', toolCalls: [] })),
    };
    const preAbortedHarness = createHarness({ llm: neverCalledLlm, transport });
    const preAbortedResult = await preAbortedHarness.run('Abort immediately', {
      signal: preAbortedController.signal,
    });
    expect(preAbortedResult.stopReason).toBe('aborted');
    expect(preAbortedResult.turns).toBe(0);
    expect(neverCalledLlm.complete).not.toHaveBeenCalled();

    // 3. Mid-run abort
    const midAbortController = new AbortController();
    const midAbortLlm = createScriptedLlm([
      () => ({
        content: '',
        toolCalls: [{ id: 'a1', name: 'inspect_dom', arguments: {} }],
      }),
      () => {
        midAbortController.abort();
        return {
          content: '',
          toolCalls: [{ id: 'a2', name: 'inspect_dom', arguments: {} }],
        };
      },
    ]);
    const midAbortHarness = createHarness({ llm: midAbortLlm.llm, transport });
    const midAbortResult = await midAbortHarness.run('Abort mid run', {
      signal: midAbortController.signal,
    });
    expect(midAbortResult.stopReason).toBe('aborted');
  });

  it('supports agent-created plans, search_map, inspect_page, and call_api through the unified registry', async () => {
    const inviteHandler = vi.fn(async (args: Record<string, unknown>) => ({
      invited: args.email,
    }));
    const transport: ToolTransport = {
      executeBrowserTool: vi.fn(async (): Promise<ToolResult> => ({
        ok: true,
        result: {},
      })),
    };

    const { llm, calls } = createScriptedLlm([
      () => ({
        content: '',
        toolCalls: [{ id: 't1', name: 'search_map', arguments: { query: 'account' } }],
      }),
      () => ({
        content: '',
        toolCalls: [{ id: 't2', name: 'inspect_page', arguments: { path: '/account' } }],
      }),
      () => ({
        content: '',
        toolCalls: [
          {
            id: 't3',
            name: 'update_plan',
            arguments: {
              steps: [
                { id: '1', title: 'Inspect account page', status: 'completed' },
                { id: '2', title: 'Invite teammate', status: 'in_progress' },
              ],
            },
          },
        ],
      }),
      () => ({
        content: '',
        toolCalls: [
          {
            id: 't4',
            name: 'call_api',
            arguments: { action: 'invite_user', args: { email: 'bob@acme.io' } },
          },
        ],
      }),
      () => ({
        content: '',
        toolCalls: [
          {
            id: 't5',
            name: 'update_plan',
            arguments: {
              steps: [
                { id: '1', title: 'Inspect account page', status: 'completed' },
                { id: '2', title: 'Invite teammate', status: 'completed' },
              ],
            },
          },
        ],
      }),
      () => ({
        content: 'Invited bob@acme.io.',
        toolCalls: [],
      }),
    ]);

    const harness = createHarness({
      llm,
      transport,
      apiHandlers: { invite_user: inviteHandler },
    });

    const result = await harness.run('Invite bob@acme.io');
    expect(result.stopReason).toBe('completed');
    expect(inviteHandler).toHaveBeenCalledWith(
      { email: 'bob@acme.io' },
      undefined,
    );
    expect(result.plan).toEqual([
      { id: '1', title: 'Inspect account page', status: 'completed' },
      { id: '2', title: 'Invite teammate', status: 'completed' },
    ]);

    // Turn 4 received the agent-created plan in turn context
    expect(calls[3].messages.at(-1)?.content).toContain('[in_progress] 2: Invite teammate');
  });

  it('nudges on repeated ok:true actions when changed === false and supports transformContext + pruneSnapshots:false', async () => {
    const snap = makeSnapshot('https://app.test/a', 'KEEP_OLD_SNAPSHOT', 'h1');
    const transport: ToolTransport = {
      executeBrowserTool: vi.fn(async (): Promise<ToolResult> => ({
        ok: true,
        result: { op: 'click', message: 'Clicked' },
        snapshot: snap,
        changed: false,
      })),
    };

    const { llm, calls } = createScriptedLlm([
      () => ({
        content: '',
        toolCalls: [{ id: '1', name: 'dom_action', arguments: { op: 'click', index: 5, target: 'Button' } }],
      }),
      () => ({
        content: '',
        toolCalls: [{ id: '2', name: 'dom_action', arguments: { index: 5, target: 'Button', op: 'click' } }],
      }),
      () => ({
        content: '',
        toolCalls: [{ id: '3', name: 'dom_action', arguments: { op: 'click', index: 5, target: 'Button' } }],
      }),
      () => ({
        content: 'Done.',
        toolCalls: [],
      }),
    ]);

    const harness = createHarness({
      llm,
      transport,
      pruneSnapshots: false,
      transformContext: (messages) => [...messages, { role: 'user', content: 'EXTRA_CONTEXT' }],
    });

    const result = await harness.run('Click toggle');
    expect(result.stopReason).toBe('completed');

    const turn4ToolMsgs = calls[3].messages.filter((m) => m.role === 'tool');
    expect(turn4ToolMsgs).toHaveLength(3);
    // Older snapshot preserved when pruneSnapshots is false
    expect(JSON.parse(turn4ToolMsgs[0].content).snapshot.content).toBe('KEEP_OLD_SNAPSHOT');
    // Recovery nudge attached to third no-change call even with key reordering on attempt 2
    expect(JSON.parse(turn4ToolMsgs[2].content).recoveryNudge).toMatch(/attempted twice/i);
    // transformContext ran
    expect(calls[3].messages.at(-1)?.content).toBe('EXTRA_CONTEXT');
  });
});
