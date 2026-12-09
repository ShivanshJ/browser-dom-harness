// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  BrowserDomController,
  BrowserDomHarness,
  OpenAiCompatibleClient,
  RemoteToolBridge,
  type AppMap,
  type BrowserToolRequest,
  type LlmClient,
  type LlmResponse,
  type ToolResult,
} from '../src/index.js';

const APP_MAP: AppMap = {
  appName: 'Server Test App',
  pages: [{ path: '/', title: 'Home', description: 'Landing page' }],
  actions: [],
};

const CANNED_INSPECT_RESULT: ToolResult = {
  ok: true,
  result: { url: 'https://app.test/', title: 'Home' },
  snapshot: {
    url: 'https://app.test/',
    title: 'Home',
    header: 'Page info',
    content: '[0]<button id=save>Save />',
    footer: '[End of page]',
    hash: 'deadbeef',
    timestamp: 0,
  },
};

function createScriptedLlm(responses: LlmResponse[]): LlmClient {
  let call = 0;
  return {
    async complete() {
      const response = responses[Math.min(call, responses.length - 1)];
      call += 1;
      return response;
    },
  };
}

describe('Node server-side import of the package root', () => {
  it('loads every root export without DOM globals', () => {
    expect(typeof globalThis.window).toBe('undefined');
    expect(typeof globalThis.document).toBe('undefined');
    expect(typeof BrowserDomHarness).toBe('function');
    expect(typeof OpenAiCompatibleClient).toBe('function');
    expect(typeof RemoteToolBridge).toBe('function');
    expect(typeof BrowserDomController).toBe('function');
  });

  it('constructs and disposes a BrowserDomController without touching DOM globals', async () => {
    const controller = new BrowserDomController();
    controller.dispose();

    await expect(controller.inspectDom()).resolves.toMatchObject({
      ok: false,
      errorCode: 'ACTION_FAILED',
    });
  });

  it('runs a BrowserDomHarness turn over a loopback RemoteToolBridge', async () => {
    const sentRequests: BrowserToolRequest[] = [];
    const bridge: RemoteToolBridge = new RemoteToolBridge((req) => {
      sentRequests.push(req);
      queueMicrotask(() =>
        bridge.resolveResponse({ requestId: req.requestId, result: CANNED_INSPECT_RESULT }),
      );
    });
    const llm = createScriptedLlm([
      {
        content: '',
        toolCalls: [{ id: 'call-1', name: 'inspect_dom', arguments: {} }],
      },
      { content: 'The page has a Save button.', toolCalls: [] },
    ]);

    const harness = new BrowserDomHarness({ llm, appMap: APP_MAP, transport: bridge });
    const result = await harness.run('What is on the page?');

    expect(sentRequests.map((req) => req.name)).toEqual(['inspect_dom']);
    expect(result).toMatchObject({
      stopReason: 'completed',
      reply: 'The page has a Save button.',
    });
  });
});
