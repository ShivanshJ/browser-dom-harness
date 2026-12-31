import type {
  BrowserState,
  PageControllerConfig,
} from '@page-agent/page-controller';
import type {
  DomActionInput,
  ElementLocator,
  DomSnapshot,
  FilterViewInput,
  FilterViewResult,
  QueryTableInput,
  QueryTableResult,
  ToolResult,
} from '../core/types.js';
import {
  describeElement,
  isElementDisabled,
  isElementReadOnly,
} from './actionability.js';
import {
  compactSnapshotContent,
  computeAccessibleName,
  computeRole,
  fullSnapshotContent,
} from './compact-snapshot.js';
import {
  executeDomAction,
  waitForDomSettle,
  type DomActionContext,
  type DomActionResult,
} from './dom-actions.js';
import { NavigatorController } from './navigator-controller.js';
import { InvalidTableQueryError, queryTableInDocument } from './table-query.js';
import { filterViewInDocument, findElementsByText, resetFilteredView } from './view-filter.js';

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

const INDEX_IN_SNAPSHOT = /^\t*\*?\[(\d+)\]/gm;

function normalizeName(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

function matchesLocator(element: Element, locator: ElementLocator): boolean {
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
  getElementByIndex?(index: number): Element | null | undefined;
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

const CUSTOM_INTERACTIVE_DESCENDANT_SELECTOR =
  '[tabindex]:not([tabindex="-1"]), [draggable="true"]';

const NATIVE_DISTINCT_TAGS = new Set([
  'A',
  'BUTTON',
  'INPUT',
  'SELECT',
  'TEXTAREA',
  'DETAILS',
  'SUMMARY',
  'LABEL',
  'OPTION',
]);

function isScrollableContainer(element: Element, win: Window | null): boolean {
  const scrollOverflowX = element.scrollWidth - element.clientWidth;
  const scrollOverflowY = element.scrollHeight - element.clientHeight;
  if (scrollOverflowX < 4 && scrollOverflowY < 4) {
    return false;
  }
  const style = win?.getComputedStyle?.(element);
  if (!style) {
    return true;
  }
  const scrollableX =
    scrollOverflowX >= 4 && (style.overflowX === 'auto' || style.overflowX === 'scroll');
  const scrollableY =
    scrollOverflowY >= 4 && (style.overflowY === 'auto' || style.overflowY === 'scroll');
  return scrollableX || scrollableY;
}

/**
 * Scrollable containers that wrap custom interactive descendants (e.g. tabindex="0" / draggable
 * kanban cards) cause page-controller to highlight the container and suppress all non-native
 * child indices. Blacklisting the scrollable wrapper lets the child cards stay individually indexed.
 */
function collectScrollableCardContainers(
  doc: Document,
  ignoredSet: ReadonlySet<Element>,
): Element[] {
  const win = doc.defaultView ?? (typeof window !== 'undefined' ? window : null);
  const containers = new Set<Element>();
  for (const candidate of queryAllSafe(doc, CUSTOM_INTERACTIVE_DESCENDANT_SELECTOR)) {
    if (ignoredSet.has(candidate) || NATIVE_DISTINCT_TAGS.has(candidate.tagName)) {
      continue;
    }
    let ancestor = candidate.parentElement;
    while (ancestor && ancestor !== doc.body && ancestor !== doc.documentElement) {
      if (
        !ignoredSet.has(ancestor) &&
        !containers.has(ancestor) &&
        !ancestor.querySelector('table, [role="grid"]') &&
        isScrollableContainer(ancestor, win)
      ) {
        containers.add(ancestor);
      }
      ancestor = ancestor.parentElement;
    }
  }
  return Array.from(containers);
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
    if (isElementDisabled(candidate).disabled) {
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
): Element | null {
  if (typeof controller.getElementByIndex === 'function') {
    try {
      const resolved = controller.getElementByIndex(index);
      return resolved instanceof Element ? resolved : null;
    } catch {
      return null;
    }
  }

  // Real PageController keeps selectorMap private; read it structurally to avoid a runtime upstream import.
  const selectorMap = (controller as { selectorMap?: unknown }).selectorMap;
  if (selectorMap instanceof Map) {
    const node: unknown = selectorMap.get(index);
    const ref = (node as { ref?: unknown } | undefined)?.ref;
    return ref instanceof Element ? ref : null;
  }

  return null;
}

function annotateBooleanControlAttributes(
  content: string,
  resolveElement: (index: number) => Element | null,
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
   * Pass `{ full: true }` to include all text/table rows inside multi-row containers.
   */
  async inspectDom(options?: {
    full?: boolean;
  }): Promise<ToolResult<{ url: string; title: string }>> {
    const unavailable = await this.ensureReady();
    if (unavailable) {
      return unavailable;
    }

    const prevHash = this.lastSnapshot?.hash;
    try {
      const snapshot = await this.captureSnapshot({ full: options?.full });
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
   * Queries, filters, counts, and optionally groups rows in a table or ARIA grid
   * (automatically scanning virtualized/scrollable tables).
   */
  async queryTable(
    input: QueryTableInput,
    signal?: AbortSignal,
  ): Promise<ToolResult<QueryTableResult>> {
    if (this.disposed) {
      return disposedFailure();
    }

    const doc = this.getDocument();
    if (!doc) {
      return {
        ok: false,
        errorCode: 'ACTION_FAILED',
        error: 'No active document available for query_table.',
      };
    }

    let targetElement: Element | null = null;
    if (input.index !== undefined) {
      const unavailable = await this.ensureReady();
      if (unavailable) {
        return unavailable;
      }
      targetElement = await this.resolveOrIndexElement(input.index);
      if (!targetElement) {
        return {
          ok: false,
          errorCode: 'ELEMENT_NOT_FOUND',
          error: `Element [${input.index}] was not found in the current DOM snapshot.`,
          snapshot: this.lastSnapshot ?? undefined,
        };
      }
      if (!targetElement.isConnected) {
        return {
          ok: false,
          errorCode: 'ELEMENT_DETACHED',
          error: `Cannot query table on element [${input.index}] (${describeElement(targetElement)}): element is detached from the document.`,
          snapshot: this.lastSnapshot ?? undefined,
        };
      }
    }

    try {
      const result = await queryTableInDocument(doc, input, {
        targetElement,
        signal,
      });
      return { ok: true, result };
    } catch (error) {
      return {
        ok: false,
        errorCode: error instanceof InvalidTableQueryError ? 'INVALID_ARGS' : 'ACTION_FAILED',
        error: `Failed to query table: ${toErrorMessage(error)}`,
      };
    }
  }

  /**
   * Executes a validated DOM interaction (`click`, `right_click`, `drag_and_drop`, `input`, `select`, `hover`, `scroll`, `press_key`, `wait`).
   */
  async domAction(
    input: DomActionInput,
  ): Promise<ToolResult<DomActionResult>> {
    const unavailable = await this.ensureReady();
    if (unavailable) {
      return unavailable;
    }
    return executeDomAction(this.createActionContext(), input);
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
   * Visually filters a repeating card grid, list, or table in the DOM so only items containing
   * `keepIndices` or `keepTexts` remain visible, or restores all hidden items when `reset` is true.
   */
  async filterView(input: FilterViewInput): Promise<ToolResult<FilterViewResult>> {
    const unavailable = await this.ensureReady();
    if (unavailable) return unavailable;

    const doc = this.getDocument();
    if (!doc) {
      return { ok: false, errorCode: 'ACTION_FAILED', error: 'Document is unavailable for filter_view.' };
    }

    const prevHash = this.lastSnapshot?.hash;
    if (input.reset === true) {
      const restoredCount = resetFilteredView(doc);
      const snapshot = await this.captureSnapshotSafe();
      return {
        ok: true,
        result: {
          keptCount: restoredCount,
          hiddenCount: 0,
          totalItems: restoredCount,
          restoredCount,
          message:
            restoredCount > 0
              ? `Restored ${restoredCount} previously hidden items.`
              : 'No items were hidden by filter_view.',
        },
        snapshot,
        changed: restoredCount > 0 || (prevHash !== undefined && snapshot?.hash !== prevHash),
      };
    }

    const indices = input.keepIndices ?? [];
    const texts = input.keepTexts ?? [];
    if (indices.length === 0 && texts.length === 0) {
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        error: 'filter_view requires a non-empty "keepIndices" or "keepTexts" array, or reset=true.',
        snapshot: await this.captureSnapshotSafe(),
      };
    }

    const { elements, missingIndices } = await this.resolveFilterTargets(doc, indices, texts);
    if (elements.length === 0) {
      return {
        ok: false,
        errorCode: 'ELEMENT_NOT_FOUND',
        error:
          indices.length > 0
            ? `None of the requested indices (${missingIndices.join(', ')}) were found in the current DOM snapshot.`
            : 'None of the requested keepTexts matched visible elements on the page.',
        snapshot: await this.captureSnapshotSafe(),
      };
    }

    try {
      const outcome = filterViewInDocument(doc, elements, { ignoreSelectors: this.ignoreSelectors });
      const snapshot = await this.captureSnapshotSafe();
      return {
        ok: true,
        result: outcome,
        snapshot,
        changed: outcome.hiddenCount > 0 || (prevHash !== undefined && snapshot?.hash !== prevHash),
      };
    } catch (error) {
      return {
        ok: false,
        errorCode: 'ACTION_FAILED',
        error: `Failed to filter view: ${toErrorMessage(error)}`,
        snapshot: await this.captureSnapshotSafe(),
      };
    }
  }

  private async resolveFilterTargets(
    doc: Document,
    indices: readonly number[],
    texts: readonly string[],
  ): Promise<{ elements: Element[]; missingIndices: number[] }> {
    const seen = new Set<Element>();
    const missingIndices: number[] = [];

    for (const index of indices) {
      const el = await this.resolveOrIndexElement(index);
      if (!el || !el.isConnected) {
        missingIndices.push(index);
      } else {
        seen.add(el);
      }
    }

    if (texts.length > 0) {
      for (const el of findElementsByText(doc, texts, { ignoreSelectors: this.ignoreSelectors })) {
        seen.add(el);
      }
    }

    return { elements: Array.from(seen), missingIndices };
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

  private createActionContext(): DomActionContext {
    return {
      settleQuietMs: this.settleQuietMs,
      settleMaxMs: this.settleMaxMs,
      getDocument: () => this.getDocument(),
      getLastSnapshot: () => this.lastSnapshot,
      loadPageController: () => this.loadPageController(),
      ensureBaselineHash: () => this.ensureBaselineHash(),
      captureSnapshot: () => this.captureSnapshot(),
      captureSnapshotSafe: () => this.captureSnapshotSafe(),
      resolveOrIndexElement: (index) => this.resolveOrIndexElement(index),
      findIndexForElement: (target) => this.findIndexForElement(target),
      findIndexByLocator: (locator) => this.findIndexByLocator(locator),
      findReconnectedElement: (preferredIndex, locator) =>
        this.findReconnectedElement(preferredIndex, locator),
      resolveActiveKeyTarget: () => this.resolveActiveKeyTarget(),
    };
  }

  private findIndexForElement(target: Element): number | null {
    if (!this.pageController) {
      return null;
    }
    const selectorMap = (this.pageController as { selectorMap?: unknown }).selectorMap;
    if (selectorMap instanceof Map) {
      for (const [idx, node] of selectorMap.entries()) {
        if (typeof idx === 'number' && (node as { ref?: unknown } | undefined)?.ref === target) {
          return idx;
        }
      }
    }
    if (this.lastSnapshot) {
      for (const match of this.lastSnapshot.content.matchAll(INDEX_IN_SNAPSHOT)) {
        const idx = Number(match[1]);
        if (this.resolveSafeElement(idx) === target) {
          return idx;
        }
      }
    }
    return null;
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

  private findReconnectedElement(
    preferredIndex: number,
    locator: ElementLocator,
  ): Element | null {
    const atSameIndex = this.resolveSafeElement(preferredIndex);
    if (atSameIndex && atSameIndex.isConnected && matchesLocator(atSameIndex, locator)) {
      return atSameIndex;
    }
    if (!this.lastSnapshot) {
      return null;
    }
    for (const match of this.lastSnapshot.content.matchAll(INDEX_IN_SNAPSHOT)) {
      const idx = Number(match[1]);
      if (idx === preferredIndex) continue;
      const candidate = this.resolveSafeElement(idx);
      if (candidate && candidate.isConnected && matchesLocator(candidate, locator)) {
        return candidate;
      }
    }
    return null;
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

  private async resolveOrIndexElement(index: number): Promise<Element | null> {
    let element = this.resolveSafeElement(index);
    if (!element && !this.lastSnapshot) {
      await this.captureSnapshotSafe();
      element = this.resolveSafeElement(index);
    }
    return element;
  }

  private resolveSafeElement(index: number): Element | null {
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
    const scrollableCardContainers = collectScrollableCardContainers(doc, ignoredSet);

    this.interactiveBlacklist.length = 0;
    this.interactiveBlacklist.push(...ignored, ...scrollableCardContainers);

    this.interactiveWhitelist.length = 0;
    this.interactiveWhitelist.push(...disabled);
  }

  private async captureSnapshot(options?: { full?: boolean }): Promise<DomSnapshot> {
    const pageController = await this.loadPageController();
    this.refreshFilterLists();
    const state = await pageController.getBrowserState();
    const resolve = (idx: number) => this.resolveSafeElement(idx);
    const compactOrRaw =
      this.snapshotFormat === 'compact'
        ? compactSnapshotContent(state.content, resolve)
        : annotateBooleanControlAttributes(state.content, resolve);
    const content =
      this.snapshotFormat === 'compact' && options?.full
        ? fullSnapshotContent(state.content, resolve)
        : compactOrRaw;
    // Hash a canonical form (always compact/raw with "*" new-element markers stripped) so
    // `changed` reflects actual DOM mutations rather than first-capture stars or full/compact mode.
    const canonicalForHash = compactOrRaw.replace(/^(\t*)\*(\[\d+\])/gm, '$1$2');
    const snapshot: DomSnapshot = {
      url: state.url,
      title: state.title,
      header: state.header,
      content,
      footer: state.footer,
      hash: fnv1aHash(`${state.url}\n${canonicalForHash}`),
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
