import { afterEach, describe, expect, it, vi } from 'vitest';
import { bootPlayground } from '../demo/main.js';
import { normalizeTargetUrl } from '../demo/url-utils.js';

function setupPlaygroundWithUrlBar(): void {
  document.body.innerHTML = `
    <div id="playground-layout" class="playground-layout">
      <section class="workspace-column">
        <div class="demo-switcher" data-dom-harness-ignore="true">
          <form id="url-loader-form" class="url-loader-form">
            <input id="url-loader-input" type="text" />
            <button id="url-loader-go" type="submit">Open</button>
          </form>
          <span id="url-loader-status" class="url-loader-status" hidden></span>
          <select id="demo-switcher-select"></select>
          <button id="demo-switcher-reset" type="button">Reset</button>
          <button id="demo-switcher-prompts" type="button" aria-expanded="false">Prompts</button>
          <div id="demo-switcher-prompt-list" hidden></div>
        </div>
        <main id="workspace-host" class="workspace-host"></main>
      </section>
      <aside id="chat-widget" class="chat-widget" data-dom-harness-ignore="true">
        <section id="llm-config-panel">
          <input id="llm-api-key" type="password" />
          <p id="llm-provider-status"></p>
          <input id="llm-base-url" type="url" />
          <input id="llm-model" type="text" />
        </section>
        <section class="plan-panel">
          <span id="plan-summary">No active plan</span>
          <ul id="plan-checklist"></ul>
        </section>
        <section id="chat-messages"></section>
        <form id="chat-form">
          <input id="chat-input" type="text" />
          <button id="chat-send-btn" type="submit">Send</button>
          <button id="chat-abort-btn" type="button" hidden>Stop</button>
        </form>
        <section class="trace-panel">
          <button id="clear-cache-btn" type="button"></button>
          <button id="download-trace-btn" type="button"></button>
          <button id="clear-trace-btn" type="button"></button>
          <button id="expand-trace-btn" type="button"></button>
          <div id="event-trace-log"></div>
        </section>
      </aside>
    </div>
  `;
}

describe('target URL normalization', () => {
  it('normalizes bare domains, localhost, and rejects unsafe schemes', () => {
    expect(normalizeTargetUrl('example.com')).toBe('https://example.com/');
    expect(normalizeTargetUrl('https://news.ycombinator.com/newest')).toBe(
      'https://news.ycombinator.com/newest',
    );
    expect(normalizeTargetUrl('localhost:3000/app')).toBe('http://localhost:3000/app');
    expect(normalizeTargetUrl('127.0.0.1:8080')).toBe('http://127.0.0.1:8080/');
    expect(normalizeTargetUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeTargetUrl('file:///etc/passwd')).toBeNull();
    expect(normalizeTargetUrl('   ')).toBeNull();
  });
});

describe('playground URL paste box', () => {
  afterEach(() => {
    document.body.replaceChildren();
    delete (window as Window & { __app?: unknown }).__app;
    vi.restoreAllMocks();
  });

  it('opens an external website in the live browser viewer and switches cleanly back to a demo app', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/__live/open') {
        return new Response(
          JSON.stringify({ connected: true, url: 'https://example.com/', title: 'Example Domain' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    setupPlaygroundWithUrlBar();
    bootPlayground();

    const host = document.getElementById('workspace-host')!;
    const form = document.getElementById('url-loader-form') as HTMLFormElement;
    const input = document.getElementById('url-loader-input') as HTMLInputElement;
    const status = document.getElementById('url-loader-status') as HTMLElement;
    const select = document.getElementById('demo-switcher-select') as HTMLSelectElement;

    // Starts in demo app mode.
    expect(host.querySelector('#live-browser-viewer')).toBeNull();
    expect(select.value).toBe('ops-admin');

    // Submit a bare domain in the top-left URL box.
    input.value = 'example.com';
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    const viewer = host.querySelector('#live-browser-viewer');
    expect(viewer).not.toBeNull();
    expect(host.querySelector('#live-browser-screen')).not.toBeNull();
    expect(input.value).toBe('https://example.com/');
    expect(status.hidden).toBe(false);
    expect(select.selectedIndex).toBe(-1);

    await vi.waitFor(() => {
      expect(status.textContent).toBe('Live Chrome');
    });

    // Switching back to the first demo app tears down the live viewer and restores demo mode.
    select.value = 'ops-admin';
    select.dispatchEvent(new Event('change', { bubbles: true }));

    expect(host.querySelector('#live-browser-viewer')).toBeNull();
    expect(status.hidden).toBe(true);
    expect(host.childElementCount).toBeGreaterThan(0);
    expect(fetchMock).toHaveBeenCalledWith(
      '/__live/close',
      expect.objectContaining({ method: 'POST' }),
    );
  });
});
