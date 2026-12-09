import {
  BrowserDomController,
  BrowserDomHarness,
  LocalToolTransport,
  OpenAiCompatibleClient,
  type ChatMessage,
  type HarnessEvent,
  type LlmClient,
  type PlanStep,
} from '../src/index.js';
import {
  DEMO_APP_MAP,
  createDemoApiHandlers,
  createInitialDemoState,
  type DemoWorkspaceState,
} from './app-map.js';
import { createScriptedDemoLlm } from './scripted-llm.js';
import { renderPromptInspector } from './prompt-inspector.js';

export type DemoRoute = '/dashboard' | '/account' | '/billing';

export interface DemoAppHandle {
  readonly state: DemoWorkspaceState;
  getRoute(): DemoRoute;
  isDarkMode(): boolean;
  navigate(path: string): void;
  refresh(): void;
  dispose(): void;
}

const VALID_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeRoute(path: string): DemoRoute {
  const cleaned = path.split('?')[0].split('#')[0].trim().toLowerCase();
  if (cleaned === '/account') {
    return '/account';
  }
  if (cleaned === '/billing') {
    return '/billing';
  }
  return '/dashboard';
}

function isValidEmail(value: string): boolean {
  return VALID_EMAIL_REGEX.test(value.trim());
}

/**
 * Mounts the interactive Acme Workspace mock SPA into `container`.
 * Shared by both `demo/index.html` and `tests/demo-scripted-e2e.test.ts`.
 */
export function mountDemoApp(
  container: HTMLElement,
  options?: { initialPath?: string },
): DemoAppHandle {
  const doc = container.ownerDocument;
  const win = doc.defaultView ?? window;
  const state = createInitialDemoState();

  let currentRoute: DemoRoute = normalizeRoute(
    options?.initialPath ?? win.location.pathname,
  );
  let darkMode = doc.documentElement.getAttribute('data-theme') === 'dark';
  let profileMenuOpen = false;
  let accountName = 'Alex Rivera';
  let accountEmail = '';
  let accountRole: 'member' | 'admin' | 'owner' = 'member';
  let accountSaveMessage = '';
  let inviteStatusMessage = '';

  const shell = doc.createElement('div');
  shell.className = 'workspace-shell';
  container.replaceChildren(shell);

  const syncThemeAttribute = () => {
    doc.documentElement.setAttribute('data-theme', darkMode ? 'dark' : 'light');
  };

  const renderRouteView = (contentHost: HTMLElement) => {
    contentHost.replaceChildren();

    if (currentRoute === '/dashboard') {
      const header = doc.createElement('div');
      header.className = 'page-header';
      const h1 = doc.createElement('h1');
      h1.textContent = 'Workspace Dashboard';
      const p = doc.createElement('p');
      p.textContent = 'Monitor seats, appearance settings, and jump to workspace tools.';
      header.append(h1, p);

      const grid = doc.createElement('div');
      grid.className = 'stats-grid';

      const stats: Array<{ label: string; value: string; id?: string }> = [
        { label: 'Active Plan', value: state.planName },
        { label: 'Seats Used', value: `${state.activeSeats} / ${state.includedSeats}` },
        { label: 'Monthly Spend', value: `$${state.monthlyTotalUsd}` },
        {
          label: 'Theme Mode',
          value: darkMode ? 'Dark' : 'Light',
          id: 'dashboard-theme-value',
        },
      ];

      for (const stat of stats) {
        const card = doc.createElement('div');
        card.className = 'card';
        const label = doc.createElement('div');
        label.className = 'stat-label';
        label.textContent = stat.label;
        const val = doc.createElement('div');
        val.className = 'stat-value';
        if (stat.id) {
          val.id = stat.id;
        }
        val.textContent = stat.value;
        card.append(label, val);
        grid.append(card);
      }

      const actionsCard = doc.createElement('div');
      actionsCard.className = 'card';
      const cardTitle = doc.createElement('strong');
      cardTitle.textContent = 'Quick Shortcuts';
      const hint = doc.createElement('p');
      hint.className = 'field-hint';
      hint.textContent =
        'Use the top Profile menu to toggle Dark Mode, or open Account / Billing below.';
      const btnRow = doc.createElement('div');
      btnRow.className = 'quick-actions';

      const goAccount = doc.createElement('button');
      goAccount.id = 'dash-go-account-btn';
      goAccount.type = 'button';
      goAccount.className = 'btn-secondary';
      goAccount.textContent = 'Open Account Settings';
      goAccount.addEventListener('click', () => navigate('/account'));

      const goBilling = doc.createElement('button');
      goBilling.id = 'dash-go-billing-btn';
      goBilling.type = 'button';
      goBilling.className = 'btn-secondary';
      goBilling.textContent = 'Open Billing & Team';
      goBilling.addEventListener('click', () => navigate('/billing'));

      btnRow.append(goAccount, goBilling);
      actionsCard.append(cardTitle, hint, btnRow);
      contentHost.append(header, grid, actionsCard);
      return;
    }

    if (currentRoute === '/account') {
      const header = doc.createElement('div');
      header.className = 'page-header';
      const h1 = doc.createElement('h1');
      h1.textContent = 'Account Settings';
      const p = doc.createElement('p');
      p.textContent =
        'Save Changes remains disabled until a valid contact email address is filled in.';
      header.append(h1, p);

      const card = doc.createElement('div');
      card.className = 'card';

      const form = doc.createElement('form');
      form.id = 'account-settings-form';
      form.className = 'form-stack';

      const nameField = doc.createElement('label');
      nameField.className = 'field';
      nameField.textContent = 'Display Name';
      const nameInput = doc.createElement('input');
      nameInput.id = 'account-name-input';
      nameInput.type = 'text';
      nameInput.value = accountName;
      nameInput.placeholder = 'Alex Rivera';
      nameField.append(nameInput);

      const emailField = doc.createElement('label');
      emailField.className = 'field';
      emailField.textContent = 'Contact Email (required)';
      const emailInput = doc.createElement('input');
      emailInput.id = 'account-email-input';
      emailInput.type = 'email';
      emailInput.required = true;
      emailInput.value = accountEmail;
      emailInput.placeholder = 'alex@acme.dev';
      const emailHint = doc.createElement('span');
      emailHint.className = 'field-hint';
      emailHint.textContent = 'Save Changes unlocks once this email is valid.';
      emailField.append(emailInput, emailHint);

      const roleField = doc.createElement('label');
      roleField.className = 'field';
      roleField.textContent = 'Workspace Role';
      const roleSelect = doc.createElement('select');
      roleSelect.id = 'account-role-select';
      for (const opt of ['member', 'admin', 'owner'] as const) {
        const option = doc.createElement('option');
        option.value = opt;
        option.textContent = opt.charAt(0).toUpperCase() + opt.slice(1);
        option.selected = accountRole === opt;
        roleSelect.append(option);
      }
      roleField.append(roleSelect);

      const saveBtn = doc.createElement('button');
      saveBtn.id = 'account-save-button';
      saveBtn.type = 'submit';
      saveBtn.className = 'btn-primary';
      saveBtn.textContent = 'Save Changes';
      saveBtn.disabled = !isValidEmail(accountEmail);

      const statusBanner = doc.createElement('div');
      statusBanner.id = 'account-save-status';
      statusBanner.className = 'status-banner';
      statusBanner.hidden = !accountSaveMessage;
      statusBanner.textContent = accountSaveMessage;

      const syncSaveValidity = () => {
        accountName = nameInput.value;
        accountEmail = emailInput.value;
        saveBtn.disabled = !isValidEmail(accountEmail);
      };

      nameInput.addEventListener('input', () => {
        accountName = nameInput.value;
      });
      emailInput.addEventListener('input', syncSaveValidity);
      emailInput.addEventListener('change', syncSaveValidity);
      roleSelect.addEventListener('change', () => {
        const value = roleSelect.value;
        if (value === 'member' || value === 'admin' || value === 'owner') {
          accountRole = value;
        }
      });

      form.addEventListener('submit', (event) => {
        event.preventDefault();
        syncSaveValidity();
        if (saveBtn.disabled) {
          return;
        }
        accountSaveMessage = `Account settings saved for ${accountEmail.trim()}.`;
        statusBanner.textContent = accountSaveMessage;
        statusBanner.hidden = false;
      });

      form.append(nameField, emailField, roleField, saveBtn, statusBanner);
      card.append(form);
      contentHost.append(header, card);
      return;
    }

    // /billing route
    const header = doc.createElement('div');
    header.className = 'page-header';
    const h1 = doc.createElement('h1');
    h1.textContent = 'Billing & Team';
    const p = doc.createElement('p');
    p.textContent = 'View subscription spend and manage workspace invitations.';
    header.append(h1, p);

    const summaryCard = doc.createElement('div');
    summaryCard.id = 'billing-summary-panel';
    summaryCard.className = 'card';
    summaryCard.style.marginBottom = '16px';

    const summaryTitle = doc.createElement('strong');
    summaryTitle.textContent = `${state.planName} — $${state.monthlyTotalUsd}/month`;
    const summaryMeta = doc.createElement('p');
    summaryMeta.className = 'field-hint';
    summaryMeta.textContent = `${state.activeSeats} of ${state.includedSeats} seats active · Next invoice ${state.nextInvoiceDate}`;

    const refreshBtn = doc.createElement('button');
    refreshBtn.id = 'refresh-billing-button';
    refreshBtn.type = 'button';
    refreshBtn.className = 'btn-secondary';
    refreshBtn.textContent = 'Refresh Summary';
    refreshBtn.addEventListener('click', () => {
      render();
    });

    const inviteList = doc.createElement('ul');
    inviteList.className = 'invite-list';
    for (const inv of state.invites.slice(0, 5)) {
      const li = doc.createElement('li');
      li.className = 'invite-row';
      const emailSpan = doc.createElement('span');
      emailSpan.textContent = inv.email;
      const roleSpan = doc.createElement('span');
      roleSpan.textContent = `${inv.role} · ${inv.sentAt}`;
      li.append(emailSpan, roleSpan);
      inviteList.append(li);
    }

    summaryCard.append(summaryTitle, summaryMeta, refreshBtn, inviteList);

    const inviteCard = doc.createElement('div');
    inviteCard.className = 'card';
    const inviteForm = doc.createElement('form');
    inviteForm.id = 'invite-form';
    inviteForm.className = 'form-stack';

    const inviteField = doc.createElement('label');
    inviteField.className = 'field';
    inviteField.textContent = 'Invite Teammate';
    const inviteEmail = doc.createElement('input');
    inviteEmail.id = 'invite-email-input';
    inviteEmail.type = 'email';
    inviteEmail.placeholder = 'jordan@acme.dev';
    inviteField.append(inviteEmail);

    const inviteRoleField = doc.createElement('label');
    inviteRoleField.className = 'field';
    inviteRoleField.textContent = 'Role';
    const inviteRole = doc.createElement('select');
    inviteRole.id = 'invite-role-select';
    for (const r of ['member', 'admin'] as const) {
      const opt = doc.createElement('option');
      opt.value = r;
      opt.textContent = r;
      inviteRole.append(opt);
    }
    inviteRoleField.append(inviteRole);

    const sendInviteBtn = doc.createElement('button');
    sendInviteBtn.id = 'send-invite-button';
    sendInviteBtn.type = 'submit';
    sendInviteBtn.className = 'btn-primary';
    sendInviteBtn.textContent = 'Send Invite';

    const inviteBanner = doc.createElement('div');
    inviteBanner.id = 'invite-status';
    inviteBanner.className = 'status-banner';
    inviteBanner.hidden = !inviteStatusMessage;
    inviteBanner.textContent = inviteStatusMessage;

    inviteForm.addEventListener('submit', (event) => {
      event.preventDefault();
      const email = inviteEmail.value.trim();
      if (!isValidEmail(email)) {
        return;
      }
      const role = inviteRole.value === 'admin' ? 'admin' : 'member';
      state.invites.unshift({
        email,
        role,
        sentAt: new Date().toISOString().slice(0, 10),
      });
      state.activeSeats += 1;
      inviteStatusMessage = `Invitation sent to ${email} (${role}).`;
      render();
    });

    inviteForm.append(inviteField, inviteRoleField, sendInviteBtn, inviteBanner);
    inviteCard.append(inviteForm);
    contentHost.append(header, summaryCard, inviteCard);
  };

  const render = () => {
    syncThemeAttribute();
    shell.replaceChildren();

    const header = doc.createElement('header');
    header.className = 'workspace-header';

    const brandGroup = doc.createElement('div');
    brandGroup.className = 'brand-group';
    const logo = doc.createElement('div');
    logo.className = 'brand-logo';
    logo.textContent = 'A';
    const brandName = doc.createElement('span');
    brandName.className = 'brand-name';
    brandName.textContent = 'Acme Workspace';
    const routePill = doc.createElement('span');
    routePill.className = 'route-pill';
    routePill.textContent = currentRoute;
    brandGroup.append(logo, brandName, routePill);

    const nav = doc.createElement('nav');
    nav.className = 'nav-tabs';
    nav.setAttribute('aria-label', 'Workspace Routes');

    const routes: Array<{ id: string; path: DemoRoute; label: string }> = [
      { id: 'nav-dashboard', path: '/dashboard', label: 'Dashboard' },
      { id: 'nav-account', path: '/account', label: 'Account' },
      { id: 'nav-billing', path: '/billing', label: 'Billing' },
    ];

    for (const r of routes) {
      const btn = doc.createElement('button');
      btn.id = r.id;
      btn.type = 'button';
      btn.className = `nav-tab${currentRoute === r.path ? ' is-active' : ''}`;
      btn.textContent = r.label;
      btn.addEventListener('click', () => navigate(r.path));
      nav.append(btn);
    }

    const profileWrap = doc.createElement('div');
    profileWrap.className = 'profile-menu-wrap';

    const profileBtn = doc.createElement('button');
    profileBtn.id = 'user-profile-button';
    profileBtn.type = 'button';
    profileBtn.className = 'profile-button';
    profileBtn.setAttribute('aria-haspopup', 'menu');
    profileBtn.setAttribute('aria-expanded', String(profileMenuOpen));
    profileBtn.textContent = 'Profile ▾';

    const menu = doc.createElement('div');
    menu.id = 'user-profile-menu';
    menu.className = 'profile-dropdown';
    menu.setAttribute('role', 'menu');
    menu.hidden = !profileMenuOpen;

    const darkSwitch = doc.createElement('button');
    darkSwitch.id = 'dark-mode-switch';
    darkSwitch.type = 'button';
    darkSwitch.className = 'dropdown-item';
    darkSwitch.setAttribute('role', 'switch');
    darkSwitch.setAttribute('aria-checked', String(darkMode));
    const darkLabel = doc.createElement('span');
    darkLabel.textContent = 'Dark Mode';
    const darkPill = doc.createElement('span');
    darkPill.className = 'switch-pill';
    darkPill.textContent = darkMode ? 'ON' : 'OFF';
    darkSwitch.append(darkLabel, darkPill);

    darkSwitch.addEventListener('click', () => {
      darkMode = !darkMode;
      syncThemeAttribute();
      darkSwitch.setAttribute('aria-checked', String(darkMode));
      darkPill.textContent = darkMode ? 'ON' : 'OFF';
      const dashTheme = doc.getElementById('dashboard-theme-value');
      if (dashTheme) {
        dashTheme.textContent = darkMode ? 'Dark' : 'Light';
      }
    });

    const menuAccount = doc.createElement('button');
    menuAccount.id = 'menu-account-link';
    menuAccount.type = 'button';
    menuAccount.className = 'dropdown-item';
    menuAccount.setAttribute('role', 'menuitem');
    menuAccount.textContent = 'Account Settings';
    menuAccount.addEventListener('click', () => {
      profileMenuOpen = false;
      navigate('/account');
    });

    const menuBilling = doc.createElement('button');
    menuBilling.id = 'menu-billing-link';
    menuBilling.type = 'button';
    menuBilling.className = 'dropdown-item';
    menuBilling.setAttribute('role', 'menuitem');
    menuBilling.textContent = 'Billing & Team';
    menuBilling.addEventListener('click', () => {
      profileMenuOpen = false;
      navigate('/billing');
    });

    profileBtn.addEventListener('click', () => {
      profileMenuOpen = !profileMenuOpen;
      profileBtn.setAttribute('aria-expanded', String(profileMenuOpen));
      menu.hidden = !profileMenuOpen;
    });

    menu.append(darkSwitch, menuAccount, menuBilling);
    profileWrap.append(profileBtn, menu);

    header.append(brandGroup, nav, profileWrap);

    const content = doc.createElement('section');
    content.className = 'workspace-content';
    renderRouteView(content);

    shell.append(header, content);
  };

  const navigate = (path: string) => {
    const nextRoute = normalizeRoute(path);
    currentRoute = nextRoute;
    profileMenuOpen = false;
    if (win.location.pathname !== nextRoute) {
      win.history.pushState({}, '', nextRoute);
    }
    render();
  };

  const onPopState = () => {
    currentRoute = normalizeRoute(win.location.pathname);
    profileMenuOpen = false;
    render();
  };

  win.addEventListener('popstate', onPopState);
  render();

  return {
    state,
    getRoute: () => currentRoute,
    isDarkMode: () => darkMode,
    navigate,
    refresh: () => render(),
    dispose: () => {
      win.removeEventListener('popstate', onPopState);
    },
  };
}

function formatTraceEntry(event: HarnessEvent): { text: string; tone: 'neutral' | 'ok' | 'error' } {
  switch (event.type) {
    case 'run_start':
      return { text: `[run_start] "${event.userMessage}"`, tone: 'neutral' };
    case 'turn_start':
      return { text: `[turn ${event.turn}] calling LLM...`, tone: 'neutral' };
    case 'llm_request':
      return { text: `[turn ${event.turn}] prompt: ${event.messages.length} messages`, tone: 'neutral' };
    case 'tool_call':
      return {
        text: `[turn ${event.turn}] -> ${event.call.name}(${JSON.stringify(event.call.arguments)})`,
        tone: 'neutral',
      };
    case 'tool_result': {
      const res = event.result;
      if (!res.ok) {
        return {
          text: `[turn ${event.turn}] <- ${event.call.name} FAILED [${res.errorCode}]: ${res.error}`,
          tone: 'error',
        };
      }
      const changedTag =
        res.changed !== undefined ? ` changed=${String(res.changed)}` : '';
      return {
        text: `[turn ${event.turn}] <- ${event.call.name} OK${changedTag}`,
        tone: 'ok',
      };
    }
    case 'plan_updated':
      return {
        text: `[turn ${event.turn}] plan updated (${event.plan.length} steps)`,
        tone: 'ok',
      };
    case 'assistant_message': {
      const usage = event.usage
        ? ` (in ${event.usage.promptTokens ?? '?'} tok, cached ${event.usage.cachedTokens ?? 0}, out ${event.usage.completionTokens ?? '?'})`
        : '';
      return {
        text: event.content
          ? `[turn ${event.turn}] assistant${usage}: ${event.content}`
          : `[turn ${event.turn}] assistant requested ${event.toolCalls.length} tool(s)${usage}`,
        tone: 'neutral',
      };
    }
    case 'run_complete':
      return {
        text: `[run_complete] stopReason=${event.result.stopReason} turns=${event.result.turns}`,
        tone: 'ok',
      };
  }
}

function renderPlanList(
  listEl: HTMLElement,
  summaryEl: HTMLElement,
  plan: readonly PlanStep[],
): void {
  listEl.replaceChildren();
  if (plan.length === 0) {
    summaryEl.textContent = 'No active plan';
    const empty = document.createElement('li');
    empty.className = 'plan-empty';
    empty.textContent = 'Plans created via update_plan appear here.';
    listEl.append(empty);
    return;
  }

  const completed = plan.filter((s) => s.status === 'completed').length;
  summaryEl.textContent = `${completed}/${plan.length} completed`;

  for (const step of plan) {
    const li = document.createElement('li');
    li.className = 'plan-step';

    const badge = docElementWithText('span', `plan-status plan-status-${step.status}`, step.status);
    const body = document.createElement('div');
    const title = document.createElement('span');
    title.textContent = step.title;
    body.append(title);

    if (step.note) {
      const note = document.createElement('span');
      note.className = 'plan-note';
      note.textContent = step.note;
      body.append(note);
    }

    li.append(badge, body);
    listEl.append(li);
  }
}

function docElementWithText(tag: string, className: string, text: string): HTMLElement {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = text;
  return el;
}

function bootPlayground(): void {
  const workspaceHost = document.getElementById('workspace-host');
  const chatWidget = document.getElementById('chat-widget');
  if (!workspaceHost || !chatWidget) {
    return;
  }

  const demoApp = mountDemoApp(workspaceHost);
  const controller = new BrowserDomController({
    navigate: (path) => {
      demoApp.navigate(path);
    },
  });
  const transport = new LocalToolTransport(controller);
  const apiHandlers = createDemoApiHandlers(demoApp.state, () => demoApp.refresh());
  const scriptedLlm = createScriptedDemoLlm();

  let llmMode: 'scripted' | 'openai' = 'scripted';
  let activeAbort: AbortController | null = null;
  const conversationHistory: ChatMessage[] = [];

  const modeScriptedBtn = document.getElementById('mode-scripted-btn') as HTMLButtonElement;
  const modeOpenAiBtn = document.getElementById('mode-openai-btn') as HTMLButtonElement;
  const openAiPanel = document.getElementById('openai-config-panel') as HTMLElement;
  const baseUrlInput = document.getElementById('openai-base-url') as HTMLInputElement;
  const modelInput = document.getElementById('openai-model') as HTMLInputElement;
  const apiKeyInput = document.getElementById('openai-api-key') as HTMLInputElement;

  const planChecklist = document.getElementById('plan-checklist') as HTMLElement;
  const planSummary = document.getElementById('plan-summary') as HTMLElement;
  const chatMessages = document.getElementById('chat-messages') as HTMLElement;
  const chatForm = document.getElementById('chat-form') as HTMLFormElement;
  const chatInput = document.getElementById('chat-input') as HTMLInputElement;
  const chatSendBtn = document.getElementById('chat-send-btn') as HTMLButtonElement;
  const chatAbortBtn = document.getElementById('chat-abort-btn') as HTMLButtonElement;
  const traceLog = document.getElementById('event-trace-log') as HTMLElement;
  const clearTraceBtn = document.getElementById('clear-trace-btn') as HTMLButtonElement;

  const appendMessage = (
    kind: 'user' | 'assistant' | 'error',
    text: string,
  ) => {
    const bubble = docElementWithText('div', `chat-msg chat-msg-${kind}`, text);
    chatMessages.append(bubble);
    chatMessages.scrollTop = chatMessages.scrollHeight;
  };

  const traceEvents: HarnessEvent[] = [];
  const appendTrace = (event: HarnessEvent) => {
    traceEvents.push(event);
    if (event.type === 'llm_request') {
      console.debug(`[dom-harness] turn ${event.turn} prompt`, event.messages, event.tools);
      traceLog.append(renderPromptInspector(event));
      traceLog.scrollTop = traceLog.scrollHeight;
      return;
    }
    const formatted = formatTraceEntry(event);
    const toneClass =
      formatted.tone === 'error'
        ? ' is-error'
        : formatted.tone === 'ok'
          ? ' is-ok'
          : '';
    const line = docElementWithText('div', `trace-entry${toneClass}`, formatted.text);
    traceLog.append(line);
    traceLog.scrollTop = traceLog.scrollHeight;
  };

  const setMode = (nextMode: 'scripted' | 'openai') => {
    llmMode = nextMode;
    const isScripted = nextMode === 'scripted';
    modeScriptedBtn.classList.toggle('is-active', isScripted);
    modeScriptedBtn.setAttribute('aria-pressed', String(isScripted));
    modeOpenAiBtn.classList.toggle('is-active', !isScripted);
    modeOpenAiBtn.setAttribute('aria-pressed', String(!isScripted));
    openAiPanel.hidden = isScripted;
  };

  modeScriptedBtn.addEventListener('click', () => setMode('scripted'));
  modeOpenAiBtn.addEventListener('click', () => setMode('openai'));
  clearTraceBtn.addEventListener('click', () => {
    traceLog.replaceChildren();
    traceEvents.length = 0;
  });
  const downloadTraceBtn = document.getElementById('download-trace-btn') as HTMLButtonElement;
  downloadTraceBtn.addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(traceEvents, null, 2)], { type: 'application/json' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `dom-harness-trace-${Date.now()}.json`;
    link.click();
    URL.revokeObjectURL(link.href);
  });

  const resolveLlmClient = (): LlmClient | null => {
    if (llmMode === 'scripted') {
      return scriptedLlm;
    }
    const apiKey = apiKeyInput.value.trim();
    if (!apiKey) {
      appendMessage('error', 'Enter an OpenAI API key in the Live OpenAI panel to send live requests.');
      return null;
    }
    return new OpenAiCompatibleClient({
      baseURL: baseUrlInput.value.trim() || 'https://api.openai.com/v1',
      apiKey,
      model: modelInput.value.trim() || 'gpt-4o-mini',
    });
  };

  const setRunning = (running: boolean) => {
    chatInput.disabled = running;
    chatSendBtn.disabled = running;
    chatAbortBtn.hidden = !running;
  };

  const runPrompt = async (prompt: string) => {
    const trimmed = prompt.trim();
    if (!trimmed || activeAbort) {
      return;
    }

    const llm = resolveLlmClient();
    if (!llm) {
      return;
    }

    appendMessage('user', trimmed);
    chatInput.value = '';
    activeAbort = new AbortController();
    setRunning(true);

    const harness = new BrowserDomHarness({
      llm,
      appMap: DEMO_APP_MAP,
      transport,
      apiHandlers,
      maxTurns: 10,
    });

    const unsubscribe = harness.subscribe((event) => {
      appendTrace(event);
      if (event.type === 'run_start' || event.type === 'plan_updated') {
        renderPlanList(planChecklist, planSummary, event.plan);
      }
    });

    try {
      const result = await harness.run(trimmed, {
        currentUrl: window.location.href,
        history: conversationHistory,
        signal: activeAbort.signal,
      });

      renderPlanList(planChecklist, planSummary, result.plan);

      if (result.stopReason === 'aborted') {
        appendMessage('error', 'Run aborted by user.');
      } else {
        // Preserve non-system messages only when the run wasn't aborted mid-tool-call
        conversationHistory.splice(0, conversationHistory.length, ...result.messages.slice(1));
        if (result.reply) {
          appendMessage('assistant', result.reply);
        } else {
          appendMessage('assistant', `Finished (${result.stopReason}).`);
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      appendMessage('error', `Agent error: ${message}`);
    } finally {
      unsubscribe();
      activeAbort = null;
      setRunning(false);
    }
  };

  chatForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void runPrompt(chatInput.value);
  });

  chatAbortBtn.addEventListener('click', () => {
    activeAbort?.abort();
  });

  for (const chip of Array.from(document.querySelectorAll<HTMLButtonElement>('.prompt-chip'))) {
    chip.addEventListener('click', () => {
      const prompt = chip.dataset.prompt ?? '';
      if (prompt) {
        void runPrompt(prompt);
      }
    });
  }
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootPlayground, { once: true });
  } else {
    bootPlayground();
  }
}
