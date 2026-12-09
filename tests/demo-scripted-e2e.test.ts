import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BrowserDomController,
  BrowserDomHarness,
  LocalToolTransport,
  type HarnessEvent,
} from '../src/index.js';
import { DEMO_APP_MAP, createDemoApiHandlers } from '../demo/app-map.js';
import { mountDemoApp } from '../demo/main.js';
import { createScriptedDemoLlm } from '../demo/scripted-llm.js';

function isElementHidden(el: HTMLElement): boolean {
  let current: HTMLElement | null = el;
  while (current) {
    if (current.hasAttribute('hidden') || current.style.display === 'none') {
      return true;
    }
    current = current.parentElement;
  }
  return false;
}

function installLayoutBoxMocks(): void {
  const getSize = (el: HTMLElement): { width: number; height: number } => {
    if (isElementHidden(el)) {
      return { width: 0, height: 0 };
    }
    if (el.tagName === 'BODY' || el.tagName === 'HTML') {
      return { width: 1024, height: 768 };
    }
    return { width: 160, height: 36 };
  };

  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return getSize(this).width;
  });

  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return getSize(this).height;
  });

  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    const { width, height } = getSize(this);
    if (width === 0 || height === 0) {
      return {
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        width: 0,
        height: 0,
        right: 0,
        bottom: 0,
        toJSON: () => ({}),
      };
    }
    return {
      x: 16,
      y: 16,
      left: 16,
      top: 16,
      width,
      height,
      right: 16 + width,
      bottom: 16 + height,
      toJSON: () => ({}),
    };
  });
}

describe('Demo scripted E2E flows', () => {
  const controllersToDispose: BrowserDomController[] = [];

  beforeEach(() => {
    document.body.innerHTML = '';
    document.documentElement.removeAttribute('data-theme');
    document.title = 'Acme Workspace Demo';
    window.history.replaceState({}, '', '/dashboard');
    installLayoutBoxMocks();
  });

  afterEach(() => {
    while (controllersToDispose.length > 0) {
      controllersToDispose.pop()?.dispose();
    }
    vi.restoreAllMocks();
  });

  function setupDemoHarness() {
    const appMount = document.createElement('div');
    const chatWidget = document.createElement('aside');
    chatWidget.setAttribute('data-dom-harness-ignore', 'true');
    chatWidget.innerHTML = '<button id="ignored-chat-send">Send Chat</button>';
    document.body.appendChild(appMount);
    document.body.appendChild(chatWidget);

    const demoApp = mountDemoApp(appMount);
    const controller = new BrowserDomController({
      navigate: (path) => {
        demoApp.navigate(path);
      },
      settleQuietMs: 0,
    });
    controllersToDispose.push(controller);

    const harness = new BrowserDomHarness({
      llm: createScriptedDemoLlm(),
      appMap: DEMO_APP_MAP,
      transport: new LocalToolTransport(controller),
      apiHandlers: createDemoApiHandlers(),
    });

    return { demoApp, controller, harness };
  }

  it('switches to dark mode via Profile menu and excludes chat widget from snapshots', async () => {
    const { harness } = setupDemoHarness();
    const events: HarnessEvent[] = [];
    harness.subscribe((event) => events.push(event));

    const result = await harness.run('switch to dark mode', {
      currentUrl: window.location.href,
    });

    expect(result.stopReason).toBe('completed');
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');

    const darkSwitch = document.getElementById('dark-mode-switch');
    expect(darkSwitch?.getAttribute('aria-checked')).toBe('true');

    const snapshots = events
      .filter((e): e is Extract<HarnessEvent, { type: 'tool_result' }> => e.type === 'tool_result')
      .map((e) => e.result.snapshot?.content ?? '')
      .filter(Boolean);
    expect(snapshots.length).toBeGreaterThanOrEqual(2);
    for (const content of snapshots) {
      expect(content).not.toContain('ignored-chat-send');
    }
  });

  it('creates a plan, hits ELEMENT_DISABLED on Save, fills required email, and submits Account form', async () => {
    const { harness } = setupDemoHarness();
    const events: HarnessEvent[] = [];
    harness.subscribe((event) => events.push(event));

    const result = await harness.run('submit the account form', {
      currentUrl: window.location.href,
    });

    expect(result.stopReason).toBe('completed');
    expect(result.plan.length).toBeGreaterThanOrEqual(3);
    expect(result.plan.every((step) => step.status === 'completed')).toBe(true);

    const toolResults = events.filter(
      (e): e is Extract<HarnessEvent, { type: 'tool_result' }> => e.type === 'tool_result',
    );
    const disabledFailure = toolResults.find(
      (e) => !e.result.ok && e.result.errorCode === 'ELEMENT_DISABLED',
    );
    expect(disabledFailure).toBeDefined();

    const planUpdates = events.filter((e) => e.type === 'plan_updated');
    expect(planUpdates.length).toBeGreaterThanOrEqual(2);

    const emailInput = document.getElementById('account-email-input') as HTMLInputElement | null;
    const saveButton = document.getElementById('account-save-button') as HTMLButtonElement | null;
    const statusEl = document.getElementById('account-save-status');

    expect(emailInput?.value).toBe('alex@acme.dev');
    expect(saveButton?.disabled).toBe(false);
    expect(statusEl?.textContent).toContain('alex@acme.dev');
  });

  it('opens Profile menu and spotlights Dark Mode toggle via NavigatorController', async () => {
    const { controller, harness } = setupDemoHarness();

    const result = await harness.run('where is the dark mode toggle?', {
      currentUrl: window.location.href,
    });

    expect(result.stopReason).toBe('completed');
    const overlay = document.querySelector('[data-dom-harness-navigator="true"]');
    expect(overlay).not.toBeNull();
    expect(overlay?.getAttribute('data-dom-harness-ignore')).toBe('true');
    expect(overlay?.textContent?.toLowerCase()).toContain('dark mode');

    controller.dispose();
    expect(document.querySelector('[data-dom-harness-navigator="true"]')).toBeNull();
  });

  it('invokes demo API actions via call_api and updates workspace state', async () => {
    const { demoApp, harness } = setupDemoHarness();

    const billingRun = await harness.run('check billing summary', {
      currentUrl: window.location.href,
    });
    expect(billingRun.stopReason).toBe('completed');
    expect(billingRun.reply).toContain('Pro Team');
    expect(billingRun.reply).toContain('$149/mo');

    const handlers = createDemoApiHandlers(demoApp.state, () => demoApp.refresh());
    const inviteRes = await handlers.create_invite({
      email: 'jordan@acme.dev',
      role: 'admin',
    });
    expect(inviteRes).toMatchObject({
      invited: 'jordan@acme.dev',
      role: 'admin',
      status: 'sent',
      activeSeats: 7,
    });
  });
});
