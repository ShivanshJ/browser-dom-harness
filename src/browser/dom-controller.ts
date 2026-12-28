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
  FilterViewInput,
  FilterViewResult,
  QueryTableInput,
  QueryTableResult,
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
  fullSnapshotContent,
} from './compact-snapshot.js';
import {
  describeEffect,
  isAlreadySelectedChoice,
  isContentEditableElement,
  readElementLabel,
  readElementState,
  resolveLabelControl,
} from './element-state.js';
import { NavigatorController } from './navigator-controller.js';
import { InvalidTableQueryError, queryTableInDocument } from './table-query.js';
import { filterViewInDocument, findElementsByText, resetFilteredView } from './view-filter.js';

const DEFAULT_IGNORE_ATTRIBUTE = 'data-dom-harness-ignore';
const DEFAULT_SETTLE_QUIET_MS = 120;
const DEFAULT_SETTLE_MAX_MS = 600;
const ASYNC_COMBOBOX_SETTLE_QUIET_MS = 350;
const ASYNC_COMBOBOX_SETTLE_MAX_MS = 800;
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

function describeActedElement(element: Element): ActedElement {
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

function isDocumentBusy(doc: Document): boolean {
  try {
    return doc.querySelector('[aria-busy="true"]') !== null;
  } catch {
    return false;
  }
}

function isAsyncAutocompleteControl(element: Element): boolean {
  const role = element.getAttribute('role')?.trim().split(/\s+/)[0];
  return (
    role === 'combobox' ||
    element.hasAttribute('aria-autocomplete') ||
    element.hasAttribute('aria-controls')
  );
}

function inputContentEditable(target: Element, value: string): void {
  const htmlTarget = target as HTMLElement;
  try {
    htmlTarget.focus?.();
  } catch {
    // Ignore focus failures in synthetic DOM environments.
  }
  htmlTarget.textContent = value;

  const win = target.ownerDocument?.defaultView ?? window;
  const InputEventCtor = win.InputEvent ?? globalThis.InputEvent;
  const EventCtor = win.Event ?? globalThis.Event;

  if (typeof InputEventCtor === 'function') {
    try {
      target.dispatchEvent(
        new InputEventCtor('input', {
          bubbles: true,
          cancelable: true,
          composed: true,
          data: value,
          inputType: 'insertText',
        }),
      );
    } catch {
      target.dispatchEvent(new EventCtor('input', { bubbles: true, composed: true }));
    }
  } else {
    target.dispatchEvent(new EventCtor('input', { bubbles: true, composed: true }));
  }
  target.dispatchEvent(new EventCtor('change', { bubbles: true, composed: true }));
}

function applyDirectInput(target: Element, value: string): boolean {
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
    try {
      target.focus?.();
    } catch {
      // Ignore focus failures in synthetic DOM environments.
    }
    target.value = value;
    const win = target.ownerDocument?.defaultView ?? window;
    const EventCtor = win.Event ?? globalThis.Event;
    target.dispatchEvent(new EventCtor('input', { bubbles: true, composed: true }));
    target.dispatchEvent(new EventCtor('change', { bubbles: true, composed: true }));
    return true;
  }
  return false;
}

function applyMultiSelect(target: Element, optionText: string): { ok: true; selected: string[] } | { ok: false; missing: string } {
  if (!(target instanceof HTMLSelectElement) || !target.multiple) {
    return { ok: false, missing: optionText };
  }
  const requested = optionText
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (requested.length === 0) {
    return { ok: false, missing: optionText };
  }

  const options = Array.from(target.options);
  const matchedOptions = new Set<HTMLOptionElement>();
  for (const raw of requested) {
    const needle = raw.toLowerCase();
    const match = options.find(
      (opt) =>
        opt.textContent?.trim().toLowerCase() === needle ||
        opt.value.trim().toLowerCase() === needle,
    );
    if (!match) {
      return { ok: false, missing: raw };
    }
    matchedOptions.add(match);
  }

  for (const opt of options) {
    const isSelected = matchedOptions.has(opt);
    opt.selected = isSelected;
    if (isSelected) {
      opt.setAttribute('selected', '');
    } else {
      opt.removeAttribute('selected');
    }
  }
  const win = target.ownerDocument?.defaultView ?? window;
  const EventCtor = win.Event ?? globalThis.Event;
  target.dispatchEvent(new EventCtor('input', { bubbles: true, composed: true }));
  target.dispatchEvent(new EventCtor('change', { bubbles: true, composed: true }));
  return {
    ok: true,
    selected: Array.from(target.selectedOptions).map((opt) => (opt.textContent ?? opt.value).trim()),
  };
}

function applyDirectSelect(target: Element, optionText: string): boolean {
  if (!(target instanceof HTMLSelectElement)) {
    return false;
  }
  const needle = optionText.trim().toLowerCase();
  const match = Array.from(target.options).find(
    (opt) =>
      opt.textContent?.trim().toLowerCase() === needle ||
      opt.value.trim().toLowerCase() === needle,
  );
  if (!match) {
    return false;
  }
  target.value = match.value;
  match.selected = true;
  const win = target.ownerDocument?.defaultView ?? window;
  const EventCtor = win.Event ?? globalThis.Event;
  target.dispatchEvent(new EventCtor('input', { bubbles: true, composed: true }));
  target.dispatchEvent(new EventCtor('change', { bubbles: true, composed: true }));
  return true;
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

    const onQuiet = () => {
      if (settled) {
        return;
      }
      if (isDocumentBusy(doc)) {
        scheduleQuiet();
        return;
      }
      finish();
    };

    const scheduleQuiet = () => {
      if (quietTimer !== null) {
        clearTimeout(quietTimer);
      }
      quietTimer = setTimeout(onQuiet, quietMs);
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

const DEFAULT_WAIT_MS = 500;
const MAX_WAIT_MS = 3000;

function parseKeyShortcut(raw: string): {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
} {
  let ctrlKey = false;
  let metaKey = false;
  let shiftKey = false;
  let altKey = false;
  const parts = raw === '+' ? ['+'] : raw.split('+').map((p) => p.trim()).filter(Boolean);
  let key = raw;
  if (parts.length > 1) {
    key = parts.pop()!;
    for (const mod of parts) {
      const lower = mod.toLowerCase();
      if (lower === 'control' || lower === 'ctrl') ctrlKey = true;
      else if (lower === 'meta' || lower === 'cmd' || lower === 'command') metaKey = true;
      else if (lower === 'shift') shiftKey = true;
      else if (lower === 'alt' || lower === 'option') altKey = true;
    }
  }
  return { key, ctrlKey, metaKey, shiftKey, altKey };
}

function dispatchKeyEvents(target: Element, rawKey: string): void {
  const win = target.ownerDocument?.defaultView ?? window;
  const KeyboardEventCtor = win.KeyboardEvent ?? globalThis.KeyboardEvent;
  const { key, ctrlKey, metaKey, shiftKey, altKey } = parseKeyShortcut(rawKey);
  const mapped = KEY_CODE_MAP[key];
  const init: KeyboardEventInit = {
    key,
    code: mapped?.code ?? (key.length === 1 ? `Key${key.toUpperCase()}` : key),
    keyCode: mapped?.keyCode ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0),
    ctrlKey,
    metaKey,
    shiftKey,
    altKey,
    bubbles: true,
    cancelable: true,
    composed: true,
  };

  target.dispatchEvent(new KeyboardEventCtor('keydown', init));
  target.dispatchEvent(new KeyboardEventCtor('keyup', init));
}

function elementCenterCoords(target: Element): { clientX?: number; clientY?: number } {
  const rect = target.getBoundingClientRect?.();
  return rect
    ? { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 }
    : {};
}

function dispatchHoverEvents(target: Element): void {
  const win = target.ownerDocument?.defaultView ?? window;
  const MouseEventCtor = win.MouseEvent ?? globalThis.MouseEvent;
  const PointerEventCtor = win.PointerEvent ?? globalThis.PointerEvent;
  const coords = elementCenterCoords(target);
  const init: MouseEventInit = { bubbles: true, cancelable: true, composed: true, ...coords };
  if (typeof PointerEventCtor === 'function') {
    target.dispatchEvent(new PointerEventCtor('pointerover', init));
    target.dispatchEvent(new PointerEventCtor('pointerenter', { ...init, bubbles: false }));
  }
  target.dispatchEvent(new MouseEventCtor('mouseover', init));
  target.dispatchEvent(new MouseEventCtor('mouseenter', { ...init, bubbles: false }));
  target.dispatchEvent(new MouseEventCtor('mousemove', init));
}

function dispatchRightClickEvents(target: Element): void {
  const win = target.ownerDocument?.defaultView ?? window;
  const MouseEventCtor = win.MouseEvent ?? globalThis.MouseEvent;
  const coords = elementCenterCoords(target);
  const init: MouseEventInit = {
    bubbles: true,
    cancelable: true,
    composed: true,
    button: 2,
    buttons: 2,
    ...coords,
  };
  target.dispatchEvent(new MouseEventCtor('mousedown', init));
  target.dispatchEvent(new MouseEventCtor('mouseup', { ...init, buttons: 0 }));
  target.dispatchEvent(new MouseEventCtor('contextmenu', init));
}

function createDataTransferShim(): DataTransfer {
  const store = new Map<string, string>();
  const shim = {
    dropEffect: 'move' as DataTransfer['dropEffect'],
    effectAllowed: 'all' as DataTransfer['effectAllowed'],
    files: [] as unknown as FileList,
    items: [] as unknown as DataTransferItemList,
    get types(): readonly string[] {
      return Array.from(store.keys());
    },
    setData(format: string, data: string): void {
      store.set(format, String(data));
    },
    getData(format: string): string {
      return store.get(format) ?? '';
    },
    clearData(format?: string): void {
      if (format === undefined) {
        store.clear();
      } else {
        store.delete(format);
      }
    },
    setDragImage(): void {
      // No-op in synthetic dispatch.
    },
  };
  return shim as unknown as DataTransfer;
}

function createDragEvent(
  win: Window & typeof globalThis,
  type: string,
  target: Element,
  dataTransfer: DataTransfer,
): Event {
  const coords = elementCenterCoords(target);
  const DragEventCtor = (win as unknown as { DragEvent?: typeof DragEvent }).DragEvent;
  if (typeof DragEventCtor === 'function') {
    try {
      const ev = new DragEventCtor(type, {
        bubbles: true,
        cancelable: true,
        composed: true,
        ...coords,
      });
      if (!ev.dataTransfer) {
        Object.defineProperty(ev, 'dataTransfer', { value: dataTransfer, configurable: true });
      }
      return ev;
    } catch {
      // Fall through to MouseEvent/Event shim.
    }
  }
  const EventCtor = win.MouseEvent ?? globalThis.MouseEvent ?? win.Event ?? globalThis.Event;
  const ev = new EventCtor(type, {
    bubbles: true,
    cancelable: true,
    composed: true,
    ...coords,
  });
  Object.defineProperty(ev, 'dataTransfer', { value: dataTransfer, configurable: true });
  return ev;
}

function dispatchDragAndDropEvents(source: Element, destination: Element): void {
  const win = source.ownerDocument?.defaultView ?? window;
  let dataTransfer: DataTransfer;
  try {
    const DataTransferCtor = (win as unknown as { DataTransfer?: typeof DataTransfer }).DataTransfer;
    dataTransfer = typeof DataTransferCtor === 'function' ? new DataTransferCtor() : createDataTransferShim();
  } catch {
    dataTransfer = createDataTransferShim();
  }

  source.dispatchEvent(createDragEvent(win, 'dragstart', source, dataTransfer));
  destination.dispatchEvent(createDragEvent(win, 'dragenter', destination, dataTransfer));
  destination.dispatchEvent(createDragEvent(win, 'dragover', destination, dataTransfer));
  destination.dispatchEvent(createDragEvent(win, 'drop', destination, dataTransfer));
  source.dispatchEvent(createDragEvent(win, 'dragend', source, dataTransfer));
}

function scrollElementIntoViewCenter(element: Element): void {
  try {
    element.scrollIntoView?.({ block: 'center', inline: 'center' });
  } catch {
    try {
      element.scrollIntoView?.();
    } catch {
      // Ignore scrollIntoView errors in synthetic DOM environments.
    }
  }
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
      case 'wait':
        return this.executeWait(input);
      case 'drag_and_drop':
        return this.executeDragAndDrop(input);
      case 'click':
      case 'right_click':
      case 'input':
      case 'select':
      case 'hover':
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

  private async executeTargetedAction(
    op: 'click' | 'right_click' | 'input' | 'select' | 'hover',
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

    let element = await this.resolveOrIndexElement(index);
    let targetIndex: number | null = index;

    if ((op === 'input' || op === 'select') && element instanceof HTMLLabelElement) {
      const associated = resolveLabelControl(element);
      if (!associated) {
        return {
          ok: false,
          errorCode: 'INVALID_ARGS',
          error: `Element [${index}] (${describeElement(element)}) is a <label>, not an editable field. Target the associated input, textarea, select, or contenteditable element instead.`,
          snapshot: await this.captureSnapshotSafe(),
        };
      }
      element = associated;
      targetIndex = this.findIndexForElement(associated);
    }

    const displayIndex = targetIndex ?? index;
    let actionability = checkActionability(element, op, displayIndex);
    if (!actionability.actionable && actionability.errorCode === 'ELEMENT_OCCLUDED' && element) {
      // Sticky headers/footers often cover elements near viewport edges; center once and re-check.
      scrollElementIntoViewCenter(element);
      actionability = checkActionability(element, op, displayIndex);
    }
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
          effect: `[${displayIndex}] "${label}" is already in the recorded end state.`,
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
          effect: `[${displayIndex}] "${label}" is already selected; clicking it does nothing.`,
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
      if (op === 'hover') {
        dispatchHoverEvents(target);
        actionResult = { success: true, message: `Hovered ${describeElement(target)}.` };
      } else if (op === 'right_click') {
        dispatchRightClickEvents(target);
        actionResult = { success: true, message: `Right-clicked ${describeElement(target)}.` };
      } else if (op === 'click') {
        if (typeof SVGElement !== 'undefined' && target instanceof SVGElement) {
          const win = target.ownerDocument?.defaultView ?? window;
          const MouseEventCtor = win.MouseEvent ?? globalThis.MouseEvent;
          target.dispatchEvent(new MouseEventCtor('click', { bubbles: true, cancelable: true, composed: true }));
          actionResult = { success: true, message: `Clicked SVG element (${displayIndex}).` };
        } else {
          actionResult = await pageController.clickElement(displayIndex);
        }
      } else if (op === 'input') {
        if (isContentEditableElement(target)) {
          inputContentEditable(target, input.value!);
          actionResult = { success: true, message: `Input text into ${describeElement(target)}.` };
        } else if (targetIndex !== null) {
          actionResult = await pageController.inputText(targetIndex, input.value!);
        } else if (applyDirectInput(target, input.value!)) {
          actionResult = { success: true, message: `Input text into ${describeElement(target)}.` };
        } else {
          return {
            ok: false,
            errorCode: 'INVALID_ARGS',
            error: `Element [${displayIndex}] (${describeElement(target)}) is not an editable field.`,
            snapshot: await this.captureSnapshotSafe(),
          };
        }
      } else {
        if (target instanceof HTMLSelectElement && target.multiple) {
          const multi = applyMultiSelect(target, input.value!);
          if (!multi.ok) {
            return {
              ok: false,
              errorCode: 'INVALID_ARGS',
              error: `Option "${multi.missing}" not found in multi-select [${displayIndex}] (${describeElement(target)}).`,
              snapshot: await this.captureSnapshotSafe(),
            };
          }
          actionResult = {
            success: true,
            message: `Selected [${multi.selected.join(', ')}] on ${describeElement(target)}.`,
          };
        } else if (targetIndex !== null) {
          actionResult = await pageController.selectOption(
            targetIndex,
            input.value!,
          );
        } else if (applyDirectSelect(target, input.value!)) {
          actionResult = { success: true, message: `Selected option "${input.value!}" on ${describeElement(target)}.` };
        } else {
          return {
            ok: false,
            errorCode: 'INVALID_ARGS',
            error: `Element [${displayIndex}] (${describeElement(target)}) cannot select option "${input.value!}".`,
            snapshot: await this.captureSnapshotSafe(),
          };
        }
      }
    } catch (error) {
      return {
        ok: false,
        errorCode: 'ACTION_FAILED',
        error: `dom_action "${op}" failed: ${toErrorMessage(error)}`,
        snapshot: await this.captureSnapshotSafe(),
      };
    }

    const settleOverride =
      op === 'input' && this.settleQuietMs > 0 && isAsyncAutocompleteControl(target)
        ? {
            quietMs: Math.max(this.settleQuietMs, ASYNC_COMBOBOX_SETTLE_QUIET_MS),
            maxMs: Math.max(this.settleMaxMs, ASYNC_COMBOBOX_SETTLE_MAX_MS),
          }
        : undefined;

    const result = await this.finalizeAction(
      op,
      prevHash,
      actionResult,
      (pageChanged) =>
        describeEffect({
          index: displayIndex,
          label,
          before: stateBefore,
          after: target.isConnected ? readElementState(target) : null,
          pageChanged,
        }),
      settleOverride,
    );
    if (result.ok) {
      result.result.element = { ...describeActedElement(target), state: target.isConnected ? readElementState(target) : {} };
    }
    return result;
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

  private isInExpectedState(element: Element, expected: Record<string, string>): boolean {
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

  private async executeDragAndDrop(
    input: DomActionInput,
  ): Promise<ToolResult<DomActionResult>> {
    if (typeof input.index !== 'number' || !Number.isInteger(input.index)) {
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        error: 'dom_action "drag_and_drop" requires an integer "index".',
        snapshot: await this.captureSnapshotSafe(),
      };
    }
    if (typeof input.targetIndex !== 'number' || !Number.isInteger(input.targetIndex)) {
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        error: 'dom_action "drag_and_drop" requires an integer "targetIndex".',
        snapshot: await this.captureSnapshotSafe(),
      };
    }

    const source = await this.resolveOrIndexElement(input.index);
    const sourceCheck = checkActionability(source, 'drag_and_drop', input.index);
    if (!sourceCheck.actionable) {
      return {
        ok: false,
        errorCode: sourceCheck.errorCode,
        error: sourceCheck.error,
        snapshot: await this.captureSnapshotSafe(),
      };
    }

    const destination = await this.resolveOrIndexElement(input.targetIndex);
    const destCheck = checkActionability(destination, 'drag_and_drop', input.targetIndex);
    if (!destCheck.actionable) {
      return {
        ok: false,
        errorCode: destCheck.errorCode,
        error: destCheck.error,
        snapshot: await this.captureSnapshotSafe(),
      };
    }

    const prevHash = await this.ensureBaselineHash();
    try {
      dispatchDragAndDropEvents(source!, destination!);
    } catch (error) {
      return {
        ok: false,
        errorCode: 'ACTION_FAILED',
        error: `dom_action "drag_and_drop" failed: ${toErrorMessage(error)}`,
        snapshot: await this.captureSnapshotSafe(),
      };
    }

    return this.finalizeAction('drag_and_drop', prevHash, {
      success: true,
      message: `Dragged [${input.index}] (${describeElement(source!)}) onto [${input.targetIndex}] (${describeElement(destination!)}).`,
    });
  }

  private async executeScroll(
    input: DomActionInput,
  ): Promise<ToolResult<DomActionResult>> {
    const direction = input.direction ?? 'down';
    if (
      direction !== 'up' &&
      direction !== 'down' &&
      direction !== 'left' &&
      direction !== 'right'
    ) {
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        error: 'dom_action "scroll" direction must be "up", "down", "left", or "right".',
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

    let scrollTarget: Element | null = null;
    if (input.index !== undefined) {
      if (!Number.isInteger(input.index)) {
        return {
          ok: false,
          errorCode: 'INVALID_ARGS',
          error: 'dom_action "scroll" index must be an integer when provided.',
          snapshot: await this.captureSnapshotSafe(),
        };
      }
      scrollTarget = await this.resolveOrIndexElement(input.index);
      const actionability = checkActionability(scrollTarget, 'scroll', input.index);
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
      if (direction === 'left' || direction === 'right') {
        const sign = direction === 'right' ? 1 : -1;
        const win = this.getDocument()?.defaultView ?? window;
        if (scrollTarget) {
          const step = Math.max(scrollTarget.clientWidth || 300, 200) * numPages;
          scrollTarget.scrollLeft += sign * step;
          scrollTarget.dispatchEvent(new Event('scroll', { bubbles: false }));
          actionResult = {
            success: true,
            message: `Scrolled ${describeElement(scrollTarget)} ${direction}.`,
          };
        } else {
          const step = Math.max(win.innerWidth || 600, 300) * numPages;
          win.scrollBy?.(sign * step, 0);
          actionResult = { success: true, message: `Scrolled page ${direction}.` };
        }
      } else {
        const pageController = await this.loadPageController();
        actionResult = await pageController.scroll({
          down: direction === 'down',
          numPages,
          index: input.index,
        });
      }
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

  private async executeWait(
    input: DomActionInput,
  ): Promise<ToolResult<DomActionResult>> {
    const rawMs = input.ms ?? DEFAULT_WAIT_MS;
    if (typeof rawMs !== 'number' || !Number.isFinite(rawMs) || rawMs < 0) {
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        error: 'dom_action "wait" requires a non-negative number "ms".',
        snapshot: await this.captureSnapshotSafe(),
      };
    }
    const clampedMs = Math.min(rawMs, MAX_WAIT_MS);
    const prevHash = await this.ensureBaselineHash();
    if (clampedMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, clampedMs));
    }
    return this.finalizeAction('wait', prevHash, {
      success: true,
      message: `Waited ${clampedMs}ms for the page to settle.`,
    });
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

    let target: Element | null = null;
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
        (target as HTMLElement | null)?.focus?.();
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
    settleOverride?: { quietMs: number; maxMs: number },
  ): Promise<ToolResult<DomActionResult>> {
    await waitForDomSettle(
      this.getDocument(),
      settleOverride?.quietMs ?? this.settleQuietMs,
      settleOverride?.maxMs ?? this.settleMaxMs,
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
    const content =
      this.snapshotFormat === 'compact'
        ? options?.full
          ? fullSnapshotContent(state.content, resolve)
          : compactSnapshotContent(state.content, resolve)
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
