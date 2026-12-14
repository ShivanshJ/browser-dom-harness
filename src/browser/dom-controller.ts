import type {
  BrowserState,
  PageControllerConfig,
} from '@page-agent/page-controller';
import type {
  ActedElement,
  DomActionInput,
  ElementLocator,
  DomActionOp,
  DomSnapshot,
  ToolResult,
} from '../core/types.js';
import {
  checkActionability,
  describeElement,
  isElementDisabled,
  isElementReadOnly,
} from './actionability.js';
import {
  compactSnapshotContent,
  computeAccessibleName,
  computeRole,
} from './compact-snapshot.js';
import {
  describeEffect,
  isAlreadySelectedChoice,
  readElementLabel,
  readElementState,
} from './element-state.js';
import { NavigatorController } from './navigator-controller.js';

const DEFAULT_IGNORE_ATTRIBUTE = 'data-dom-harness-ignore';
const DEFAULT_SETTLE_QUIET_MS = 120;
const DEFAULT_SETTLE_MAX_MS = 600;
const FNV1A_OFFSET_BASIS = 0x811c9dc5;
const FNV1A_PRIME = 0x01000193;

const DEFAULT_INCLUDE_ATTRIBUTES = [
  'id',
  'title',
  'type',
  'name',
  'role',
  'aria-label',
  'aria-checked',
  'aria-expanded',
  'aria-selected',
  'aria-disabled',
  'aria-readonly',
  'disabled',
  'readonly',
  'placeholder',
  'value',
  'href',
];

const DISABLEABLE_CONTROL_SELECTOR = [
  'button',
  'input',
  'select',
  'textarea',
  'a[href]',
  '[role="button"]',
  '[role="switch"]',
  '[role="menuitem"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="tab"]',
  '[role="option"]',
].join(', ');

const DISABLED_ATTRIBUTE_KEY_PATTERN = /(?:^|\s)(?:disabled|aria-disabled)=/;
const READONLY_ATTRIBUTE_KEY_PATTERN = /(?:^|\s)(?:readonly|aria-readonly)=/;

type ToolFailure = Extract<ToolResult, { ok: false }>;

interface DomActionResult {
  op: DomActionOp;
  message: string;
  /** What happened to the target element itself, so the model can verify progress. */
  effect?: string;
  /** Who was acted on and its state afterwards; the harness records this for action caching. */
  element?: ActedElement;
}

const INDEX_IN_SNAPSHOT = /^\t*\*?\[(\d+)\]/gm;

function normalizeName(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

function describeActedElement(element: HTMLElement): ActedElement {
  const role = computeRole(element);
  const testId = element.getAttribute('data-testid') ?? undefined;
  return {
    role,
    name: computeAccessibleName(element, role),
    ...(element.id ? { id: element.id } : {}),
    ...(testId ? { testId } : {}),
    state: readElementState(element),
  };
}

function matchesLocator(element: HTMLElement, locator: ElementLocator): boolean {
  if (locator.id && element.id) return element.id === locator.id;
  if (locator.testId && element.hasAttribute('data-testid')) {
    return element.getAttribute('data-testid') === locator.testId;
  }
  const role = computeRole(element);
  return (
    role === locator.role &&
    normalizeName(computeAccessibleName(element, role)) === normalizeName(locator.name)
  );
}

const DISPOSED_ERROR = 'BrowserDomController has been disposed.';

function disposedFailure(): ToolFailure {
  return { ok: false, errorCode: 'ACTION_FAILED', error: DISPOSED_ERROR };
}

const KEY_CODE_MAP: Record<string, { code: string; keyCode: number }> = {
  Enter: { code: 'Enter', keyCode: 13 },
  Escape: { code: 'Escape', keyCode: 27 },
  Tab: { code: 'Tab', keyCode: 9 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  ' ': { code: 'Space', keyCode: 32 },
  Space: { code: 'Space', keyCode: 32 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
};

export interface PageControllerLike {
  getBrowserState(): Promise<BrowserState>;
  clickElement(index: number): Promise<{ success: boolean; message: string }>;
  inputText(
    index: number,
    text: string,
  ): Promise<{ success: boolean; message: string }>;
  selectOption(
    index: number,
    optionText: string,
  ): Promise<{ success: boolean; message: string }>;
  scroll(options: {
    down: boolean;
    numPages: number;
    pixels?: number;
    index?: number;
  }): Promise<{ success: boolean; message: string }>;
  dispose(): void;
  getElementByIndex?(index: number): HTMLElement | null | undefined;
  addEventListener?(
    type: string,
    listener: EventListenerOrEventListenerObject,
  ): void;
  removeEventListener?(
    type: string,
    listener: EventListenerOrEventListenerObject,
  ): void;
}

export interface BrowserDomControllerOptions {
  ignoreAttribute?: string;
  excludeSelectors?: string[];
  settleQuietMs?: number;
  settleMaxMs?: number;
  navigate?: (path: string) => Promise<void> | void;
  enableMask?: boolean;
  viewportExpansion?: number;
  pageController?: PageControllerLike;
  navigatorController?: NavigatorController;
  /**
   * `compact` (default) sends role + accessible name + state per element, roughly half the tokens.
   * `raw` sends page-controller's HTML-like lines with attributes.
   */
  snapshotFormat?: 'compact' | 'raw';
}

function fnv1aHash(input: string): string {
  let hash = FNV1A_OFFSET_BASIS;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, FNV1A_PRIME);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function buildIgnoreSelector(ignoreAttribute: string): string {
  return `[${ignoreAttribute}]:not([${ignoreAttribute}="false"])`;
}

function queryAllSafe(doc: Document, selector: string): Element[] {
  try {
    return Array.from(doc.querySelectorAll(selector));
  } catch {
    return [];
  }
}

function collectIgnoredElements(
  doc: Document,
  selectors: readonly string[],
): { roots: Element[]; all: Element[] } {
  const roots = new Set<Element>();
  const ignored = new Set<Element>();

  for (const selector of selectors) {
    for (const root of queryAllSafe(doc, selector)) {
      roots.add(root);
      ignored.add(root);
      for (const descendant of Array.from(root.querySelectorAll('*'))) {
        ignored.add(descendant);
      }
    }
  }

  return {
    roots: Array.from(roots),
    all: Array.from(ignored),
  };
}

function collectDisabledElements(
  doc: Document,
  ignoredSet: ReadonlySet<Element>,
): Element[] {
  const whitelisted = new Set<Element>();
  for (const candidate of queryAllSafe(doc, DISABLEABLE_CONTROL_SELECTOR)) {
    if (ignoredSet.has(candidate)) {
      continue;
    }
    if (
      candidate instanceof HTMLElement &&
      isElementDisabled(candidate).disabled
    ) {
      whitelisted.add(candidate);
    }
  }
  return Array.from(whitelisted);
}

function isNodeIgnored(
  element: Element,
  selectors: readonly string[],
): boolean {
  for (const selector of selectors) {
    try {
      if (element.closest(selector) !== null) {
        return true;
      }
    } catch {
      // Ignore malformed custom selectors.
    }
  }
  return false;
}

function resolveElementFromController(
  controller: PageControllerLike,
  index: number,
): HTMLElement | null {
  if (typeof controller.getElementByIndex === 'function') {
    try {
      const resolved = controller.getElementByIndex(index);
      return resolved instanceof HTMLElement ? resolved : null;
    } catch {
      return null;
    }
  }

  // Real PageController keeps selectorMap private; read it structurally to avoid a runtime upstream import.
  const selectorMap = (controller as { selectorMap?: unknown }).selectorMap;
  if (selectorMap instanceof Map) {
    const node: unknown = selectorMap.get(index);
    const ref = (node as { ref?: unknown } | undefined)?.ref;
    return ref instanceof HTMLElement ? ref : null;
  }

  return null;
}

function annotateBooleanControlAttributes(
  content: string,
  resolveElement: (index: number) => HTMLElement | null,
): string {
  if (!content) {
    return content;
  }

  return content
    .split('\n')
    .map((line) => {
      const match = /^(\s*\*?\[(\d+)\]<[a-zA-Z0-9_-]+)(.*)$/.exec(line);
      if (!match) {
        return line;
      }

      const prefix = match[1];
      const index = Number.parseInt(match[2], 10);
      const rest = match[3];
      const firstGt = rest.indexOf('>');
      if (firstGt === -1) {
        return line;
      }

      const element = resolveElement(index);
      if (!element) {
        return line;
      }

      const selfClosing = firstGt > 0 && rest[firstGt - 1] === '/';
      const splitPoint = selfClosing ? firstGt - 1 : firstGt;
      const attrsPart = rest.slice(0, splitPoint);
      const suffix = rest.slice(splitPoint);

      const extraAttrs: string[] = [];
      if (
        isElementDisabled(element).disabled &&
        !DISABLED_ATTRIBUTE_KEY_PATTERN.test(attrsPart)
      ) {
        extraAttrs.push('disabled=true');
      }
      if (
        isElementReadOnly(element).readOnly &&
        !READONLY_ATTRIBUTE_KEY_PATTERN.test(attrsPart)
      ) {
        extraAttrs.push('readonly=true');
      }

      if (extraAttrs.length === 0) {
        return line;
      }

      const trimmedAttrs = attrsPart.trimEnd();
      const attrSegment = trimmedAttrs
        ? `${trimmedAttrs} ${extraAttrs.join(' ')}`
        : ` ${extraAttrs.join(' ')}`;
      const spaceBeforeSelfClose =
        selfClosing && !suffix.startsWith(' ') ? ' ' : '';

      return `${prefix}${attrSegment}${spaceBeforeSelfClose}${suffix}`;
    })
    .join('\n');
}

function waitForDomSettle(
  doc: Document | null,
  quietMs: number,
  maxMs: number,
): Promise<void> {
  if (
    quietMs <= 0 ||
    maxMs <= 0 ||
    !doc?.body ||
    typeof MutationObserver === 'undefined'
  ) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve) => {
    let settled = false;
    let quietTimer: ReturnType<typeof setTimeout> | null = null;
    let maxTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      if (quietTimer !== null) {
        clearTimeout(quietTimer);
      }
      if (maxTimer !== null) {
        clearTimeout(maxTimer);
      }
      observer.disconnect();
      resolve();
    };

    const scheduleQuiet = () => {
      if (quietTimer !== null) {
        clearTimeout(quietTimer);
      }
      quietTimer = setTimeout(finish, quietMs);
    };

    const observer = new MutationObserver(() => {
      scheduleQuiet();
    });

    observer.observe(doc.body, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    });
    maxTimer = setTimeout(finish, maxMs);
    scheduleQuiet();
  });
}

function dispatchKeyEvents(target: HTMLElement, key: string): void {
  const win = target.ownerDocument?.defaultView ?? window;
  const KeyboardEventCtor = win.KeyboardEvent ?? globalThis.KeyboardEvent;
  const mapped = KEY_CODE_MAP[key];
  const init: KeyboardEventInit = {
    key,
    code: mapped?.code ?? key,
    keyCode: mapped?.keyCode ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0),
    bubbles: true,
    cancelable: true,
    composed: true,
  };

  target.dispatchEvent(new KeyboardEventCtor('keydown', init));
  target.dispatchEvent(new KeyboardEventCtor('keyup', init));
}

/**
 * Wraps @page-agent/page-controller with strict actionability checks, self-exclusion, and settle/hash tracking.
 */
export class BrowserDomController {
  private readonly ignoreSelectors: string[];
  private readonly settleQuietMs: number;
  private readonly settleMaxMs: number;
  private readonly snapshotFormat: 'compact' | 'raw';
  private readonly customNavigate?: (path: string) => Promise<void> | void;
  private readonly interactiveBlacklist: Element[] = [];
  private readonly interactiveWhitelist: Element[] = [];
  private readonly syncedPageAgentIgnore = new Set<Element>();
  private readonly navigatorController: NavigatorController;
  private readonly pageControllerConfig: PageControllerConfig;
  private pageController: PageControllerLike | null = null;
  private pageControllerLoading: Promise<PageControllerLike> | null = null;
  private readonly handleBeforeUpdate = () => {
    this.refreshFilterLists();
  };

  private lastSnapshot: DomSnapshot | null = null;
  private disposed = false;

  constructor(options: BrowserDomControllerOptions = {}) {
    const ignoreAttribute = options.ignoreAttribute ?? DEFAULT_IGNORE_ATTRIBUTE;
    this.ignoreSelectors = [
      buildIgnoreSelector(ignoreAttribute),
      ...(options.excludeSelectors ?? []),
    ];
    this.settleQuietMs = options.settleQuietMs ?? DEFAULT_SETTLE_QUIET_MS;
    this.settleMaxMs = options.settleMaxMs ?? DEFAULT_SETTLE_MAX_MS;
    this.snapshotFormat = options.snapshotFormat ?? 'compact';
    this.customNavigate = options.navigate;
    this.navigatorController =
      options.navigatorController ??
      new NavigatorController({ ignoreAttribute });

    this.pageControllerConfig = {
      interactiveBlacklist: this.interactiveBlacklist,
      interactiveWhitelist: this.interactiveWhitelist,
      includeAttributes: [...DEFAULT_INCLUDE_ATTRIBUTES],
      enableMask: options.enableMask ?? false,
      viewportExpansion: options.viewportExpansion ?? -1,
    };

    if (options.pageController) {
      this.attachPageController(options.pageController);
    }
  }

  /**
   * Refreshes interactive lists and captures a fresh DOM snapshot.
   */
  async inspectDom(): Promise<ToolResult<{ url: string; title: string }>> {
    const unavailable = await this.ensureReady();
    if (unavailable) {
      return unavailable;
    }

    const prevHash = this.lastSnapshot?.hash;
    try {
      const snapshot = await this.captureSnapshot();
      return {
        ok: true,
        result: { url: snapshot.url, title: snapshot.title },
        snapshot,
        changed: prevHash !== undefined ? snapshot.hash !== prevHash : false,
      };
    } catch (error) {
      return {
        ok: false,
        errorCode: 'ACTION_FAILED',
        error: `Failed to inspect DOM: ${toErrorMessage(error)}`,
        snapshot: this.lastSnapshot ?? undefined,
      };
    }
  }

  /**
   * Executes a validated DOM interaction (`click`, `input`, `select`, `scroll`, `press_key`).
   */
  async domAction(
    input: DomActionInput,
  ): Promise<ToolResult<DomActionResult>> {
    const unavailable = await this.ensureReady();
    if (unavailable) {
      return unavailable;
    }

    switch (input.op) {
      case 'press_key':
        return this.executePressKey(input);
      case 'scroll':
        return this.executeScroll(input);
      case 'click':
      case 'input':
      case 'select':
        return this.executeTargetedAction(input.op, input);
      default: {
        const snapshot = await this.captureSnapshotSafe();
        return {
          ok: false,
          errorCode: 'INVALID_ARGS',
          error: `Unsupported dom_action op "${String(input.op)}".`,
          snapshot,
        };
      }
    }
  }

  /**
   * Navigates to a route via the configured callback or History API fallback and returns a settled snapshot.
   */
  async navigate(
    path: string,
  ): Promise<ToolResult<{ path: string; url: string }>> {
    const unavailable = await this.ensureReady();
    if (unavailable) {
      return unavailable;
    }

    if (typeof path !== 'string' || !path.trim()) {
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        error: 'navigate requires a non-empty string "path".',
        snapshot: await this.captureSnapshotSafe(),
      };
    }

    const prevHash = this.lastSnapshot?.hash;
    this.navigatorController.clear();

    try {
      if (this.customNavigate) {
        await this.customNavigate(path);
      } else {
        const win = this.getDocument()?.defaultView ?? window;
        win.history.pushState({}, '', path);
        const PopEvent =
          win.PopStateEvent ??
          globalThis.PopStateEvent ??
          win.Event ??
          globalThis.Event;
        win.dispatchEvent(new PopEvent('popstate'));
      }
    } catch (error) {
      return {
        ok: false,
        errorCode: 'NAVIGATION_ERROR',
        error: `Failed to navigate to "${path}": ${toErrorMessage(error)}`,
        snapshot: await this.captureSnapshotSafe(),
      };
    }

    await waitForDomSettle(
      this.getDocument(),
      this.settleQuietMs,
      this.settleMaxMs,
    );
    try {
      const snapshot = await this.captureSnapshot();
      return {
        ok: true,
        result: { path, url: snapshot.url },
        snapshot,
        changed: prevHash !== undefined ? snapshot.hash !== prevHash : true,
      };
    } catch (error) {
      return {
        ok: false,
        errorCode: 'NAVIGATION_ERROR',
        error: `Failed to capture snapshot after navigating to "${path}": ${toErrorMessage(error)}`,
        snapshot: this.lastSnapshot ?? undefined,
      };
    }
  }

  /**
   * Spotlights an indexed element using NavigatorController without adding it to future DOM snapshots.
   */
  async highlight(
    index: number,
    message: string,
  ): Promise<ToolResult<{ index: number; message: string }>> {
    const unavailable = await this.ensureReady();
    if (unavailable) {
      return unavailable;
    }

    if (!Number.isInteger(index)) {
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        error: 'highlight requires an integer "index".',
        snapshot: await this.captureSnapshotSafe(),
      };
    }

    if (typeof message !== 'string' || !message.trim()) {
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        error: 'highlight requires a non-empty string "message".',
        snapshot: await this.captureSnapshotSafe(),
      };
    }

    const element = await this.resolveOrIndexElement(index);
    if (!element) {
      return {
        ok: false,
        errorCode: 'ELEMENT_NOT_FOUND',
        error: `Element [${index}] was not found in the current DOM snapshot.`,
        snapshot: await this.captureSnapshotSafe(),
      };
    }

    if (!element.isConnected) {
      return {
        ok: false,
        errorCode: 'ELEMENT_DETACHED',
        error: `Cannot highlight element [${index}] (${describeElement(element)}): element is detached from the document.`,
        snapshot: await this.captureSnapshotSafe(),
      };
    }

    this.navigatorController.highlight(element, message);
    this.refreshFilterLists();

    return {
      ok: true,
      result: { index, message },
      snapshot: this.lastSnapshot ?? (await this.captureSnapshotSafe()),
    };
  }

  /**
   * Cleans up NavigatorController overlays and disposes the underlying PageController (if one was ever created).
   */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const element of this.syncedPageAgentIgnore) {
      element.removeAttribute('data-page-agent-ignore');
    }
    this.syncedPageAgentIgnore.clear();
    this.navigatorController.dispose();
    if (this.pageController) {
      this.detachAndDisposePageController(this.pageController);
      this.pageController = null;
    }
  }

  private async ensureReady(): Promise<ToolFailure | null> {
    if (this.disposed) {
      return disposedFailure();
    }
    try {
      await this.loadPageController();
      return null;
    } catch (error) {
      if (this.disposed) {
        return disposedFailure();
      }
      return {
        ok: false,
        errorCode: 'ACTION_FAILED',
        error: `Failed to initialize PageController: ${toErrorMessage(error)}`,
      };
    }
  }

  /**
   * Resolves the active PageController, lazily importing `@page-agent/page-controller` on first use so the
   * package root stays importable in DOM-less runtimes. Concurrent callers share one in-flight load.
   */
  private loadPageController(): Promise<PageControllerLike> {
    if (this.pageController) {
      return Promise.resolve(this.pageController);
    }
    if (!this.pageControllerLoading) {
      this.pageControllerLoading = import('@page-agent/page-controller')
        .then(({ PageController }) => {
          const created = new PageController(this.pageControllerConfig);
          if (this.disposed) {
            created.dispose();
            throw new Error(DISPOSED_ERROR);
          }
          this.attachPageController(created);
          return created;
        })
        .finally(() => {
          this.pageControllerLoading = null;
        });
    }
    return this.pageControllerLoading;
  }

  private attachPageController(controller: PageControllerLike): void {
    this.pageController = controller;
    controller.addEventListener?.('beforeUpdate', this.handleBeforeUpdate);
  }

  private detachAndDisposePageController(controller: PageControllerLike): void {
    controller.removeEventListener?.('beforeUpdate', this.handleBeforeUpdate);
    controller.dispose();
  }

  private async executeTargetedAction(
    op: 'click' | 'input' | 'select',
    input: DomActionInput,
  ): Promise<ToolResult<DomActionResult>> {
    const index = input.locator ? await this.findIndexByLocator(input.locator) : input.index;
    if (input.locator && index === null) {
      return {
        ok: false,
        errorCode: 'ELEMENT_NOT_FOUND',
        error: `No element matches ${JSON.stringify(input.locator)} on this page.`,
        snapshot: this.lastSnapshot ?? undefined,
      };
    }
    if (typeof index !== 'number' || !Number.isInteger(index)) {
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        error: `dom_action "${op}" requires an integer "index".`,
        snapshot: await this.captureSnapshotSafe(),
      };
    }

    if ((op === 'input' || op === 'select') && typeof input.value !== 'string') {
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        error: `dom_action "${op}" requires a string "value".`,
        snapshot: await this.captureSnapshotSafe(),
      };
    }

    const element = await this.resolveOrIndexElement(index);
    const actionability = checkActionability(element, op, index);
    if (!actionability.actionable) {
      return {
        ok: false,
        errorCode: actionability.errorCode,
        error: actionability.error,
        snapshot: await this.captureSnapshotSafe(),
      };
    }

    const target = element!;
    const label = readElementLabel(target);

    if (input.expectedState && this.isInExpectedState(target, input.expectedState)) {
      return {
        ok: true,
        result: {
          op,
          message: 'Skipped.',
          effect: `[${index}] "${label}" is already in the recorded end state.`,
          element: describeActedElement(target),
        },
        snapshot: await this.captureSnapshotSafe(),
        changed: false,
      };
    }

    if (op === 'click' && isAlreadySelectedChoice(target)) {
      const snapshot = await this.captureSnapshotSafe();
      return {
        ok: true,
        result: {
          op,
          message: 'Not clicked.',
          effect: `[${index}] "${label}" is already selected; clicking it does nothing.`,
          element: describeActedElement(target),
        },
        snapshot,
        changed: false,
      };
    }

    const prevHash = await this.ensureBaselineHash();
    const stateBefore = readElementState(target);

    let actionResult: { success: boolean; message: string };
    try {
      const pageController = await this.loadPageController();
      if (op === 'click') {
        actionResult = await pageController.clickElement(index);
      } else if (op === 'input') {
        actionResult = await pageController.inputText(index, input.value!);
      } else {
        actionResult = await pageController.selectOption(
          index,
          input.value!,
        );
      }
    } catch (error) {
      return {
        ok: false,
        errorCode: 'ACTION_FAILED',
        error: `dom_action "${op}" failed: ${toErrorMessage(error)}`,
        snapshot: await this.captureSnapshotSafe(),
      };
    }

    const result = await this.finalizeAction(op, prevHash, actionResult, (pageChanged) =>
      describeEffect({
        index,
        label,
        before: stateBefore,
        after: target.isConnected ? readElementState(target) : null,
        pageChanged,
      }),
    );
    if (result.ok) {
      result.result.element = { ...describeActedElement(target), state: target.isConnected ? readElementState(target) : {} };
    }
    return result;
  }

  private isInExpectedState(element: HTMLElement, expected: Record<string, string>): boolean {
    const entries = Object.entries(expected);
    if (entries.length === 0) return false;
    const current = readElementState(element);
    return entries.every(([key, value]) => current[key] === value);
  }

  private async findIndexByLocator(locator: ElementLocator): Promise<number | null> {
    const snapshot = await this.captureSnapshotSafe();
    if (!snapshot) return null;
    for (const match of snapshot.content.matchAll(INDEX_IN_SNAPSHOT)) {
      const index = Number(match[1]);
      const element = this.resolveSafeElement(index);
      if (element && matchesLocator(element, locator)) return index;
    }
    return null;
  }

  private async executeScroll(
    input: DomActionInput,
  ): Promise<ToolResult<DomActionResult>> {
    const direction = input.direction ?? 'down';
    if (direction !== 'up' && direction !== 'down') {
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        error: 'dom_action "scroll" direction must be "up" or "down".',
        snapshot: await this.captureSnapshotSafe(),
      };
    }

    const numPages = input.pages ?? 1;
    if (
      typeof numPages !== 'number' ||
      !Number.isFinite(numPages) ||
      numPages <= 0
    ) {
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        error: 'dom_action "scroll" pages must be a positive number.',
        snapshot: await this.captureSnapshotSafe(),
      };
    }

    if (input.index !== undefined) {
      if (!Number.isInteger(input.index)) {
        return {
          ok: false,
          errorCode: 'INVALID_ARGS',
          error: 'dom_action "scroll" index must be an integer when provided.',
          snapshot: await this.captureSnapshotSafe(),
        };
      }
      const element = await this.resolveOrIndexElement(input.index);
      const actionability = checkActionability(element, 'scroll', input.index);
      if (!actionability.actionable) {
        return {
          ok: false,
          errorCode: actionability.errorCode,
          error: actionability.error,
          snapshot: await this.captureSnapshotSafe(),
        };
      }
    }

    const prevHash = await this.ensureBaselineHash();

    let actionResult: { success: boolean; message: string };
    try {
      const pageController = await this.loadPageController();
      actionResult = await pageController.scroll({
        down: direction === 'down',
        numPages,
        index: input.index,
      });
    } catch (error) {
      return {
        ok: false,
        errorCode: 'ACTION_FAILED',
        error: `dom_action "scroll" failed: ${toErrorMessage(error)}`,
        snapshot: await this.captureSnapshotSafe(),
      };
    }

    return this.finalizeAction('scroll', prevHash, actionResult);
  }

  private async executePressKey(
    input: DomActionInput,
  ): Promise<ToolResult<DomActionResult>> {
    if (typeof input.value !== 'string' || !input.value.trim()) {
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        error: 'dom_action "press_key" requires a non-empty string "value".',
        snapshot: await this.captureSnapshotSafe(),
      };
    }

    let target: HTMLElement | null = null;
    if (input.index !== undefined) {
      if (!Number.isInteger(input.index)) {
        return {
          ok: false,
          errorCode: 'INVALID_ARGS',
          error:
            'dom_action "press_key" index must be an integer when provided.',
          snapshot: await this.captureSnapshotSafe(),
        };
      }

      const resolved = await this.resolveOrIndexElement(input.index);
      const actionability = checkActionability(
        resolved,
        'press_key',
        input.index,
      );
      if (!actionability.actionable) {
        return {
          ok: false,
          errorCode: actionability.errorCode,
          error: actionability.error,
          snapshot: await this.captureSnapshotSafe(),
        };
      }
      target = resolved;
      try {
        target?.focus?.();
      } catch {
        // Ignore focus failures in synthetic DOM environments.
      }
    } else {
      target = this.resolveActiveKeyTarget();
    }

    if (!target) {
      return {
        ok: false,
        errorCode: 'ELEMENT_NOT_FOUND',
        error: 'No active document target available for press_key.',
        snapshot: await this.captureSnapshotSafe(),
      };
    }

    const prevHash = await this.ensureBaselineHash();

    try {
      dispatchKeyEvents(target, input.value);
    } catch (error) {
      return {
        ok: false,
        errorCode: 'ACTION_FAILED',
        error: `dom_action "press_key" failed: ${toErrorMessage(error)}`,
        snapshot: await this.captureSnapshotSafe(),
      };
    }

    return this.finalizeAction('press_key', prevHash, {
      success: true,
      message: `Pressed key "${input.value}" on ${describeElement(target)}.`,
    });
  }

  private async finalizeAction(
    op: DomActionOp,
    prevHash: string,
    outcome: { success: boolean; message: string },
    describeTargetEffect?: (pageChanged: boolean) => string,
  ): Promise<ToolResult<DomActionResult>> {
    await waitForDomSettle(
      this.getDocument(),
      this.settleQuietMs,
      this.settleMaxMs,
    );
    let snapshot: DomSnapshot;
    try {
      snapshot = await this.captureSnapshot();
    } catch (error) {
      return {
        ok: false,
        errorCode: 'ACTION_FAILED',
        error: `Failed to capture snapshot after "${op}": ${toErrorMessage(error)}`,
        snapshot: this.lastSnapshot ?? undefined,
      };
    }
    const changed = snapshot.hash !== prevHash;

    if (!outcome.success) {
      return {
        ok: false,
        errorCode: 'ACTION_FAILED',
        error: outcome.message,
        snapshot,
        changed,
      };
    }

    const effect = describeTargetEffect?.(changed);
    return {
      ok: true,
      result: effect ? { op, message: outcome.message, effect } : { op, message: outcome.message },
      snapshot,
      changed,
    };
  }

  private resolveActiveKeyTarget(): HTMLElement | null {
    const doc = this.getDocument();
    if (!doc) {
      return null;
    }

    const active = doc.activeElement;
    if (
      active instanceof HTMLElement &&
      !isNodeIgnored(active, this.ignoreSelectors)
    ) {
      return active;
    }
    return doc.body ?? null;
  }

  private async resolveOrIndexElement(index: number): Promise<HTMLElement | null> {
    let element = this.resolveSafeElement(index);
    if (!element && !this.lastSnapshot) {
      await this.captureSnapshotSafe();
      element = this.resolveSafeElement(index);
    }
    return element;
  }

  private resolveSafeElement(index: number): HTMLElement | null {
    if (!this.pageController) {
      return null;
    }
    const resolved = resolveElementFromController(this.pageController, index);
    if (!resolved) {
      return null;
    }
    if (isNodeIgnored(resolved, this.ignoreSelectors)) {
      return null;
    }
    return resolved;
  }

  private async ensureBaselineHash(): Promise<string> {
    if (this.lastSnapshot) {
      return this.lastSnapshot.hash;
    }
    const baseline = await this.captureSnapshot();
    return baseline.hash;
  }

  private refreshFilterLists(): void {
    const doc = this.getDocument();
    if (!doc) {
      return;
    }

    const { roots, all: ignored } = collectIgnoredElements(
      doc,
      this.ignoreSelectors,
    );
    const rootSet = new Set(roots);
    for (const prev of Array.from(this.syncedPageAgentIgnore)) {
      if (!rootSet.has(prev)) {
        prev.removeAttribute('data-page-agent-ignore');
        this.syncedPageAgentIgnore.delete(prev);
      }
    }
    for (const root of roots) {
      if (!root.hasAttribute('data-page-agent-ignore')) {
        root.setAttribute('data-page-agent-ignore', 'true');
        this.syncedPageAgentIgnore.add(root);
      }
    }

    const ignoredSet = new Set(ignored);
    const disabled = collectDisabledElements(doc, ignoredSet);

    this.interactiveBlacklist.length = 0;
    this.interactiveBlacklist.push(...ignored);

    this.interactiveWhitelist.length = 0;
    this.interactiveWhitelist.push(...disabled);
  }

  private async captureSnapshot(): Promise<DomSnapshot> {
    const pageController = await this.loadPageController();
    this.refreshFilterLists();
    const state = await pageController.getBrowserState();
    const resolve = (idx: number) => this.resolveSafeElement(idx);
    const content =
      this.snapshotFormat === 'compact'
        ? compactSnapshotContent(state.content, resolve)
        : annotateBooleanControlAttributes(state.content, resolve);
    const snapshot: DomSnapshot = {
      url: state.url,
      title: state.title,
      header: state.header,
      content,
      footer: state.footer,
      hash: fnv1aHash(`${state.url}\n${content}`),
      timestamp: Date.now(),
    };
    this.lastSnapshot = snapshot;
    return snapshot;
  }

  private async captureSnapshotSafe(): Promise<DomSnapshot | undefined> {
    try {
      return await this.captureSnapshot();
    } catch {
      return this.lastSnapshot ?? undefined;
    }
  }

  private getDocument(): Document | null {
    return typeof document !== 'undefined' ? document : null;
  }
}
