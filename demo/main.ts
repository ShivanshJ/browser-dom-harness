import {
  BrowserDomController,
  BrowserDomHarness,
  LocalStorageActionCache,
  LocalToolTransport,
  OpenAiCompatibleClient,
  createFilterViewTool,
  type ChatMessage,
  type HarnessEvent,
  type LlmClient,
  type PlanStep,
} from '../src/index.js';
import { createInitialDemoState, type DemoWorkspaceState } from './workspace-state.js';
import { hydrateIcons, setButtonIcon } from './icons.js';
import { bindLlmConfigForm } from './llm-config.js';
import { renderMarkdown } from './markdown.js';
import { TraceView } from './trace-view.js';
import {
  mountLiveBrowser,
  normalizeTargetUrl,
  type LiveBrowserSession,
} from './live-browser-viewer.js';
import type { DemoAppDefinition, MountedDemoApp } from './apps/types.js';
import opsAdmin from './apps/ops-admin.js';
import travelBooking from './apps/travel-booking.js';
import projectBoard from './apps/project-board.js';
import workspaceSettings from './apps/workspace-settings.js';
import teamInbox from './apps/team-inbox.js';
import analyticsDashboard from './apps/analytics-dashboard.js';
import storefront from './apps/storefront.js';

export const demoApps: DemoAppDefinition[] = [opsAdmin, travelBooking, projectBoard, workspaceSettings, teamInbox, analyticsDashboard, storefront];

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
      shell.remove();
    },
  };
}

const ACTION_CACHE_PREFIX = 'dom-harness-demo:cache:';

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

function populateDemoSwitcher(select: HTMLSelectElement): void {
  select.replaceChildren();
  for (const app of demoApps) {
    const option = document.createElement('option');
    option.value = app.id;
    option.textContent = app.name;
    select.append(option);
  }
}

function renderSamplePrompts(
  list: HTMLElement,
  prompts: readonly string[],
  input: HTMLInputElement,
  toggle: HTMLButtonElement | null,
): void {
  list.replaceChildren();
  list.hidden = true;
  toggle?.setAttribute('aria-expanded', 'false');

  for (const prompt of prompts) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = prompt;
    button.className = 'dropdown-item';
    button.addEventListener('click', () => {
      input.value = prompt;
      input.focus();
      list.hidden = true;
      toggle?.setAttribute('aria-expanded', 'false');
    });
    list.append(button);
  }
}

export function bootPlayground(): void {
  const workspaceHost = document.getElementById('workspace-host');
  const chatWidget = document.getElementById('chat-widget');
  if (!workspaceHost || !chatWidget) {
    return;
  }

  let mountedDemo: MountedDemoApp | null = null;
  let activeDefinition: DemoAppDefinition | null = null;
  let externalSession: LiveBrowserSession | null = null;
  let navigateApp: (path: string) => void = () => {};
  const urlLoaderForm = document.getElementById('url-loader-form') as HTMLFormElement | null;
  const urlLoaderInput = document.getElementById('url-loader-input') as HTMLInputElement | null;
  const urlLoaderStatus = document.getElementById('url-loader-status') as HTMLElement | null;
  const switchSelect = document.getElementById('demo-switcher-select') as HTMLSelectElement | null;
  const resetSwitch = document.getElementById('demo-switcher-reset') as HTMLButtonElement | null;
  const promptsSwitch = document.getElementById('demo-switcher-prompts') as HTMLButtonElement | null;
  const promptsList = document.getElementById('demo-switcher-prompt-list') as HTMLElement | null;

  const EXTERNAL_URL_PROMPTS = [
    'Inspect this page and summarize its main headings, links, and controls.',
    'Find the primary search box or navigation menu on this page.',
  ];

  const setActiveExposure = (definition: DemoAppDefinition | null) => {
    if (!definition || !mountedDemo) {
      delete (window as Window & { __app?: unknown }).__app;
      return;
    }
    const exposed: { id: string; getState: () => unknown; reset: (seed?: number) => void; events: unknown[] } = {
      id: definition.id,
      getState: () => mountedDemo?.getState(),
      reset: (seed?: number) => mountedDemo?.reset(seed),
      get events() {
        return ((mountedDemo?.getState() as { events?: unknown[] } | undefined)?.events ?? []);
      },
      set events(_value: unknown[]) {
        /* readonly view; app owns its event log */
      },
    };
    (window as Window & { __app?: unknown }).__app = exposed;
  };

  const controller = new BrowserDomController({
    navigate: (path) => {
      navigateApp(path);
    },
  });
  const transport = new LocalToolTransport(controller);
  let activeAbort: AbortController | null = null;
  const conversationHistory: ChatMessage[] = [];

  const baseUrlInput = document.getElementById('llm-base-url') as HTMLInputElement;
  const modelInput = document.getElementById('llm-model') as HTMLInputElement;
  const apiKeyInput = document.getElementById('llm-api-key') as HTMLInputElement;
  const providerStatus = document.getElementById('llm-provider-status') as HTMLElement;

  const planChecklist = document.getElementById('plan-checklist') as HTMLElement;
  const planSummary = document.getElementById('plan-summary') as HTMLElement;
  const chatMessages = document.getElementById('chat-messages') as HTMLElement;
  const chatForm = document.getElementById('chat-form') as HTMLFormElement;
  const chatInput = document.getElementById('chat-input') as HTMLInputElement;
  const chatSendBtn = document.getElementById('chat-send-btn') as HTMLButtonElement;
  const chatAbortBtn = document.getElementById('chat-abort-btn') as HTMLButtonElement;
  const traceLog = document.getElementById('event-trace-log') as HTMLElement;
  const clearTraceBtn = document.getElementById('clear-trace-btn') as HTMLButtonElement;

  const setUrlStatus = (state: 'hidden' | 'loading' | 'ready', customText?: string) => {
    if (!urlLoaderStatus) {
      return;
    }
    if (state === 'hidden') {
      urlLoaderStatus.hidden = true;
      urlLoaderStatus.removeAttribute('data-state');
      urlLoaderStatus.textContent = '';
      return;
    }
    urlLoaderStatus.hidden = false;
    urlLoaderStatus.setAttribute('data-state', state);
    urlLoaderStatus.textContent = customText ?? (state === 'ready' ? 'Connected' : 'Loading…');
  };

  const resetChatForWorkspace = (systemMessage: string) => {
    conversationHistory.length = 0;
    chatMessages.replaceChildren(
      docElementWithText('div', 'chat-msg chat-msg-system', systemMessage),
    );
    chatInput.value = '';
    planChecklist.replaceChildren(
      docElementWithText('li', 'plan-empty', 'Plans created via update_plan appear here.'),
    );
    planSummary.textContent = 'No active plan';
  };

  const openExternalUrl = (rawUrl: string) => {
    const normalized = normalizeTargetUrl(rawUrl);
    if (!normalized) {
      const bubble = docElementWithText(
        'div',
        'chat-msg chat-msg-error',
        'Please enter a valid http:// or https:// website URL.',
      );
      chatMessages.append(bubble);
      chatMessages.scrollTop = chatMessages.scrollHeight;
      urlLoaderInput?.focus();
      return;
    }

    activeAbort?.abort();
    mountedDemo?.dispose();
    mountedDemo = null;
    activeDefinition = null;
    setActiveExposure(null);
    if (switchSelect) {
      switchSelect.selectedIndex = -1;
    }
    if (urlLoaderInput) {
      urlLoaderInput.value = normalized;
    }

    if (externalSession) {
      void externalSession.load(normalized);
    } else {
      externalSession = mountLiveBrowser(workspaceHost, normalized, {
        onStatusChange: (status, info) => {
          if (status === 'error') {
            setUrlStatus('loading', 'Error');
            if (info.error) {
              const bubble = docElementWithText('div', 'chat-msg chat-msg-error', info.error);
              chatMessages.append(bubble);
              chatMessages.scrollTop = chatMessages.scrollHeight;
            }
            return;
          }
          setUrlStatus(status, status === 'ready' ? 'Live Chrome' : 'Loading…');
          if (status === 'ready' && urlLoaderInput && document.activeElement !== urlLoaderInput) {
            urlLoaderInput.value = info.url;
          }
        },
      });
    }

    resetChatForWorkspace(
      `Opening ${normalized} in live headless Chrome. You can click/type directly in the viewport or ask the agent to act on it.`,
    );
    if (promptsList) {
      renderSamplePrompts(promptsList, EXTERNAL_URL_PROMPTS, chatInput, promptsSwitch);
    }
  };

  const isStaticProdBuild = Boolean(
    (import.meta as { env?: { PROD?: boolean } }).env?.PROD,
  );
  if (isStaticProdBuild && urlLoaderForm) {
    urlLoaderForm.hidden = true;
    const divider = urlLoaderForm.parentElement?.querySelector('.switcher-divider') as HTMLElement | null;
    if (divider) divider.hidden = true;
    const homeLink = document.createElement('a');
    homeLink.href = '../';
    homeLink.textContent = '← Home';
    homeLink.style.cssText = 'font-size:12px;font-weight:600;color:var(--text-muted);text-decoration:none;margin-right:4px;';
    urlLoaderForm.parentElement?.prepend(homeLink);
  }

  urlLoaderForm?.addEventListener('submit', (event) => {
    event.preventDefault();
    openExternalUrl(urlLoaderInput?.value ?? '');
  });

  if (switchSelect) {
    populateDemoSwitcher(switchSelect);

    const switchTo = (id: string) => {
      const definition = demoApps.find((app) => app.id === id);
      if (!definition) {
        return;
      }
      activeAbort?.abort();
      externalSession?.dispose();
      externalSession = null;
      setUrlStatus('hidden');
      mountedDemo?.dispose();
      workspaceHost.replaceChildren();
      mountedDemo = definition.mount(workspaceHost, { doc: document, win: window });
      activeDefinition = definition;
      navigateApp = (path: string) => mountedDemo?.navigate(path);
      switchSelect.value = id;
      resetChatForWorkspace(`${definition.name} is ready. Try one of its sample prompts.`);
      if (promptsList) {
        renderSamplePrompts(promptsList, definition.samplePrompts, chatInput, promptsSwitch);
      }
      setActiveExposure(definition);
      workspaceHost.scrollTop = 0;
      window.scrollTo?.(0, 0);
    };

    switchSelect.addEventListener('change', () => switchTo(switchSelect.value));
    resetSwitch?.addEventListener('click', () => {
      if (externalSession) {
        activeAbort?.abort();
        void externalSession.reload();
        resetChatForWorkspace(`Reloaded ${externalSession.getCurrentUrl()}.`);
        return;
      }
      if (activeDefinition?.id !== switchSelect.value) {
        switchTo(switchSelect.value);
      } else {
        mountedDemo?.reset();
      }
    });
    promptsSwitch?.addEventListener('click', () => {
      if (promptsList) {
        promptsList.hidden = !promptsList.hidden;
        promptsSwitch.setAttribute('aria-expanded', String(!promptsList.hidden));
      }
    });
    switchTo(demoApps[0]!.id);
  } else {
    const legacyDemoApp = mountDemoApp(workspaceHost);
    navigateApp = (path: string) => legacyDemoApp.navigate(path);
  }

  const appendMessage = (
    kind: 'user' | 'assistant' | 'error',
    text: string,
  ) => {
    const bubble = document.createElement('div');
    bubble.className = `chat-msg chat-msg-${kind}`;
    if (kind === 'assistant') {
      bubble.append(renderMarkdown(document, text));
    } else {
      bubble.textContent = text;
    }
    chatMessages.append(bubble);
    chatMessages.scrollTop = chatMessages.scrollHeight;
  };

  const traceEvents: HarnessEvent[] = [];
  const traceView = new TraceView(traceLog);
  const appendTrace = (event: HarnessEvent) => {
    traceEvents.push(event);
    traceView.push(event);
  };

  const llmConfig = bindLlmConfigForm({
    apiKeyInput,
    baseUrlInput,
    modelInput,
    statusEl: providerStatus,
  });
  hydrateIcons(document);
  clearTraceBtn.addEventListener('click', () => {
    traceView.clear();
    traceEvents.length = 0;
  });
  const tracePanel = traceLog.closest('.trace-panel') as HTMLElement;
  const tracePanelPlaceholder = document.createComment('trace-panel');
  const traceBackdrop = document.createElement('div');
  traceBackdrop.className = 'trace-backdrop';
  traceBackdrop.setAttribute('data-dom-harness-ignore', 'true');
  traceBackdrop.hidden = true;
  document.body.append(traceBackdrop);
  const expandTraceBtn = document.getElementById('expand-trace-btn') as HTMLButtonElement;
  const setTraceExpanded = (expanded: boolean) => {
    if (expanded && tracePanel.parentElement !== document.body) {
      tracePanel.parentElement?.insertBefore(tracePanelPlaceholder, tracePanel);
      tracePanel.setAttribute('data-dom-harness-ignore', 'true');
      document.body.append(tracePanel);
    } else if (!expanded && tracePanelPlaceholder.parentElement) {
      tracePanel.removeAttribute('data-dom-harness-ignore');
      tracePanelPlaceholder.parentElement.insertBefore(tracePanel, tracePanelPlaceholder);
      tracePanelPlaceholder.remove();
    }
    traceBackdrop.hidden = !expanded;
    tracePanel.classList.toggle('is-expanded', expanded);
    setButtonIcon(expandTraceBtn, expanded ? 'x' : 'maximize');
    const label = expanded ? 'Close trace' : 'Expand trace';
    expandTraceBtn.title = label;
    expandTraceBtn.setAttribute('aria-label', label);
    expandTraceBtn.setAttribute('aria-expanded', String(expanded));
    traceLog.scrollTop = traceLog.scrollHeight;
  };
  expandTraceBtn.addEventListener('click', () =>
    setTraceExpanded(!tracePanel.classList.contains('is-expanded')),
  );
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && tracePanel.classList.contains('is-expanded')) {
      setTraceExpanded(false);
    }
  });
  document.addEventListener('mousedown', (event) => {
    const target = event.target as Node;
    if (tracePanel.classList.contains('is-expanded') && traceBackdrop.contains(target)) {
      setTraceExpanded(false);
    }
  });
  const actionCacheStore = new LocalStorageActionCache(ACTION_CACHE_PREFIX);
  const clearCacheBtn = document.getElementById('clear-cache-btn') as HTMLButtonElement;
  clearCacheBtn.addEventListener('click', () => {
    try {
      Object.keys(localStorage)
        .filter((key) => key.startsWith(ACTION_CACHE_PREFIX))
        .forEach((key) => localStorage.removeItem(key));
    } catch {
      // Storage may be blocked; nothing cached in that case.
    }
    appendTrace({ type: 'cache', status: 'miss', key: '*', steps: 0, reason: 'cache cleared' });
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
    const problem = llmConfig.validate();
    if (problem) {
      appendMessage('error', problem);
      return null;
    }
    return new OpenAiCompatibleClient(llmConfig.read());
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

    const activeTransport = externalSession?.transport ?? transport;
    const harness = new BrowserDomHarness({
      llm,
      transport: activeTransport,
      maxTurns: 10,
      actionCache: { store: actionCacheStore },
      customTools: externalSession ? [createFilterViewTool(activeTransport)] : [],
    });

    const unsubscribe = harness.subscribe((event) => {
      appendTrace(event);
      if (event.type === 'run_start' || event.type === 'plan_updated') {
        renderPlanList(planChecklist, planSummary, event.plan);
      }
    });

    try {
      const result = await harness.run(trimmed, {
        currentUrl: externalSession?.getCurrentUrl() ?? window.location.href,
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

}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootPlayground, { once: true });
  } else {
    bootPlayground();
  }
}
