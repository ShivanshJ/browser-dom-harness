import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as harnessExports from '../src/index.js';
import {
  BrowserDomController,
  type PageControllerLike,
} from '../src/browser/dom-controller.js';
import {
  LocalToolTransport,
  RemoteToolBridge,
  createBrowserToolReceiver,
  type BrowserToolRequest,
} from '../src/transport/bridge.js';
import { OpenAiCompatibleClient } from '../src/llm/openai-client.js';
import type { ToolSchema } from '../src/core/types.js';

function createTestDomController(): {
  controller: BrowserDomController;
  mockPc: PageControllerLike;
  onNavigate: ReturnType<typeof vi.fn>;
} {
  document.body.innerHTML = `
    <input id="email" placeholder="Email" />
    <button id="save" disabled>Save</button>
    <button id="theme">Dark</button>
  `;
  const email = document.getElementById('email') as HTMLInputElement;
  const save = document.getElementById('save') as HTMLButtonElement;
  const theme = document.getElementById('theme') as HTMLButtonElement;
  let dark = false;
  theme.addEventListener('click', () => {
    dark = true;
    theme.setAttribute('aria-checked', 'true');
  });

  const elements = new Map<number, HTMLElement>([
    [1, email],
    [2, save],
    [3, theme],
  ]);

  const mockPc: PageControllerLike = {
    getElementByIndex: (index) => elements.get(index) ?? null,
    getBrowserState: vi.fn(async () => ({
      url: window.location.href,
      title: 'Test App',
      header: 'Header',
      content: `[1]<input id=email />\n[2]<button id=save disabled=true>Save />\n[3]<button id=theme aria-checked=${String(dark)}>Dark />`,
      footer: '[End]',
    })),
    clickElement: vi.fn(async (index) => {
      elements.get(index)?.click();
      return { success: true, message: `Clicked [${index}]` };
    }),
    inputText: vi.fn(async (index, text) => {
      const el = elements.get(index) as HTMLInputElement | undefined;
      if (el) el.value = text;
      return { success: true, message: `Typed "${text}"` };
    }),
    selectOption: vi.fn(async () => ({ success: true, message: 'Selected' })),
    scroll: vi.fn(async () => ({ success: true, message: 'Scrolled' })),
    dispose: vi.fn(),
  };

  const onNavigate = vi.fn(async (path: string) => {
    window.history.pushState({}, '', path);
  });

  const controller = new BrowserDomController({ snapshotFormat: 'raw',
    pageController: mockPc,
    settleQuietMs: 0,
    navigate: onNavigate,
  });

  return { controller, mockPc, onNavigate };
}

describe('LocalToolTransport and RemoteToolBridge', () => {
  const toDispose: BrowserDomController[] = [];

  beforeEach(() => {
    document.body.innerHTML = '';
    window.history.replaceState({}, '', '/');
  });

  afterEach(() => {
    while (toDispose.length > 0) {
      toDispose.pop()?.dispose();
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('LocalToolTransport forwards navigate, get_current_page, dom_action, and highlight to BrowserDomController', async () => {
    const { controller, onNavigate } = createTestDomController();
    toDispose.push(controller);
    const transport = new LocalToolTransport(controller);

    const inspected = await transport.executeBrowserTool('get_current_page', {});
    expect(inspected.ok).toBe(true);
    expect(inspected.snapshot?.content).toContain('[3]<button');

    const navigated = await transport.executeBrowserTool('navigate', { path: '/settings' });
    expect(navigated.ok).toBe(true);
    expect(onNavigate).toHaveBeenCalledWith('/settings');

    const acted = await transport.executeBrowserTool('dom_action', { op: 'click', index: 3 });
    expect(acted.ok).toBe(true);
    if (acted.ok) {
      expect(acted.changed).toBe(true);
    }

    const highlighted = await transport.executeBrowserTool('highlight', {
      index: 3,
      message: 'Toggle theme here',
    });
    expect(highlighted.ok).toBe(true);
    expect(document.body.textContent).toContain('Toggle theme here');
  });

  it('RemoteToolBridge + createBrowserToolReceiver round-trips success and ELEMENT_DISABLED failures over an async channel', async () => {
    const { controller } = createTestDomController();
    toDispose.push(controller);

    let bridge!: RemoteToolBridge;
    const receiver = createBrowserToolReceiver(controller, (res) => {
      queueMicrotask(() => bridge.resolveResponse(res));
    });
    bridge = new RemoteToolBridge((req: BrowserToolRequest) => {
      queueMicrotask(() => {
        void receiver(req);
      });
    }, 2000);

    const disabledRes = await bridge.executeBrowserTool('dom_action', {
      op: 'click',
      index: 2,
    });
    expect(disabledRes.ok).toBe(false);
    if (!disabledRes.ok) {
      expect(disabledRes.errorCode).toBe('ELEMENT_DISABLED');
      expect(disabledRes.snapshot?.content).toContain('Save');
    }

    const clickRes = await bridge.executeBrowserTool('dom_action', {
      op: 'click',
      index: 3,
    });
    expect(clickRes.ok).toBe(true);
    if (clickRes.ok) {
      expect(clickRes.changed).toBe(true);
    }
  });

  it('RemoteToolBridge rejects on timeout and rejectAll without leaving pending promises', async () => {
    vi.useFakeTimers();
    const bridge = new RemoteToolBridge(() => {
      // Simulate dropped response on the wire
    }, 150);

    const pendingTimeout = bridge.executeBrowserTool('get_current_page', {});
    const timeoutExpectation = expect(pendingTimeout).rejects.toThrow(/timed out/i);
    await vi.advanceTimersByTimeAsync(160);
    await timeoutExpectation;

    const pendingDisconnect = bridge.executeBrowserTool('get_current_page', {});
    const disconnectExpectation = expect(pendingDisconnect).rejects.toThrow('Socket closed');
    bridge.rejectAll('Socket closed');
    await disconnectExpectation;

    // AbortSignal cancellation
    const abortController = new AbortController();
    const pendingAborted = bridge.executeBrowserTool('get_current_page', {}, abortController.signal);
    const abortExpectation = expect(pendingAborted).rejects.toThrow(/aborted/i);
    abortController.abort();
    await abortExpectation;

    // Synchronous send failure rejects without hanging
    const throwingBridge = new RemoteToolBridge(() => {
      throw new Error('Transport offline');
    }, 500);
    await expect(throwingBridge.executeBrowserTool('get_current_page', {})).rejects.toThrow(
      'Transport offline',
    );
  });
});

describe('OpenAiCompatibleClient', () => {
  it('sends parallel_tool_calls: false, maps tool schemas and tool messages to OpenAI wire format, and parses responses', async () => {
    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  {
                    id: 'call_abc',
                    type: 'function',
                    function: {
                      name: 'dom_action',
                      arguments: '{"op":"click","index":12}',
                    },
                  },
                ],
              },
            },
          ],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 18,
            prompt_tokens_details: { cached_tokens: 96 },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const client = new OpenAiCompatibleClient({
      baseURL: 'https://api.example.com/v1/',
      apiKey: 'sk-test-key',
      model: 'gpt-4o-mini',
      fetchImpl: mockFetch as unknown as typeof fetch,
      headers: { 'X-Custom': 'harness' },
    });

    const tools: ToolSchema[] = [
      {
        name: 'dom_action',
        description: 'Act on a DOM element',
        parameters: { type: 'object', properties: { op: { type: 'string' } }, required: ['op'] },
      },
    ];

    const result = await client.complete({
      parallelToolCalls: false,
      tools,
      messages: [
        { role: 'system', content: 'System' },
        { role: 'user', content: 'Click 10' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'call_0', name: 'dom_action', arguments: { op: 'click', index: 10 } }],
        },
        {
          role: 'tool',
          toolCallId: 'call_0',
          toolName: 'dom_action',
          content: '{"ok":true}',
        },
      ],
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.example.com/v1/chat/completions');
    expect(init.headers).toMatchObject({
      'Content-Type': 'application/json',
      Authorization: 'Bearer sk-test-key',
      'X-Custom': 'harness',
    });

    const payload = JSON.parse(String(init.body));
    expect(payload.model).toBe('gpt-4o-mini');
    expect(payload.parallel_tool_calls).toBe(false);
    expect(payload.tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'dom_action',
          description: 'Act on a DOM element',
          parameters: tools[0].parameters,
        },
      },
    ]);
    expect(payload.messages[2]).toEqual({
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'call_0',
          type: 'function',
          function: {
            name: 'dom_action',
            arguments: '{"op":"click","index":10}',
          },
        },
      ],
    });
    expect(payload.messages[3]).toEqual({
      role: 'tool',
      tool_call_id: 'call_0',
      content: '{"ok":true}',
    });

    expect(result.toolCalls).toEqual([
      { id: 'call_abc', name: 'dom_action', arguments: { op: 'click', index: 12 } },
    ]);
    expect(result.usage).toEqual({
      promptTokens: 120,
      completionTokens: 18,
      cachedTokens: 96,
    });
  });

  it('gracefully handles malformed JSON tool arguments without throwing and surfaces HTTP errors clearly', async () => {
    const malformedFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call_bad',
                    type: 'function',
                    function: {
                      name: 'dom_action',
                      arguments: '{not-valid-json',
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const client = new OpenAiCompatibleClient({
      baseURL: 'https://api.example.com/v1',
      apiKey: 'sk-test',
      model: 'gpt-4o-mini',
      fetchImpl: malformedFetch as unknown as typeof fetch,
    });

    const res = await client.complete({
      parallelToolCalls: false,
      tools: [],
      messages: [{ role: 'user', content: 'Hi' }],
    });
    expect(res.content).toBe('');
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0].name).toBe('dom_action');
    expect(typeof res.toolCalls[0].arguments).toBe('object');

    const errorFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ error: { message: 'Invalid API key provided' } }),
        { status: 401, statusText: 'Unauthorized' },
      ),
    );

    const errorClient = new OpenAiCompatibleClient({
      baseURL: 'https://api.example.com/v1',
      apiKey: 'sk-bad',
      model: 'gpt-4o-mini',
      fetchImpl: errorFetch as unknown as typeof fetch,
    });

    await expect(
      errorClient.complete({
        parallelToolCalls: false,
        tools: [],
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    ).rejects.toThrow(/401.*Invalid API key provided/);
  });

  it('src/index.ts exports the complete public API surface', () => {
    expect(harnessExports.BrowserDomHarness).toBeDefined();
    expect(harnessExports.BrowserDomController).toBeDefined();
    expect(harnessExports.NavigatorController).toBeDefined();
    expect(harnessExports.LocalToolTransport).toBeDefined();
    expect(harnessExports.RemoteToolBridge).toBeDefined();
    expect(harnessExports.createBrowserToolReceiver).toBeDefined();
    expect(harnessExports.OpenAiCompatibleClient).toBeDefined();
    expect(harnessExports.createToolRegistry).toBeDefined();
    expect(harnessExports.executeBrowserToolValidated).toBeDefined();
    expect(harnessExports.pruneStaleSnapshots).toBeDefined();
    expect(harnessExports.detectStuckLoop).toBeDefined();
    expect(harnessExports.PlanManager).toBeDefined();
    expect(harnessExports.buildStaticSystemPrompt).toBeDefined();
    expect(harnessExports.buildTurnContextMessage).toBeDefined();
  });
});
