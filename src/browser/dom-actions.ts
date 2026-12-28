import type {
  ActedElement,
  DomActionInput,
  DomActionOp,
  DomSnapshot,
  ElementLocator,
  ToolResult,
} from '../core/types.js';
import { checkActionability, describeElement } from './actionability.js';
import { computeAccessibleName, computeRole } from './compact-snapshot.js';
import {
  describeEffect,
  isAlreadySelectedChoice,
  isContentEditableElement,
  readElementLabel,
  readElementState,
  resolveLabelControl,
} from './element-state.js';
import type { PageControllerLike } from './dom-controller.js';

export interface DomActionResult {
  op: DomActionOp;
  message: string;
  /** What happened to the target element itself, so the model can verify progress. */
  effect?: string;
  /** Who was acted on and its state afterwards; the harness records this for action caching. */
  element?: ActedElement;
}

export interface DomActionContext {
  readonly settleQuietMs: number;
  readonly settleMaxMs: number;
  getDocument(): Document | null;
  getLastSnapshot(): DomSnapshot | null;
  loadPageController(): Promise<PageControllerLike>;
  ensureBaselineHash(): Promise<string>;
  captureSnapshot(): Promise<DomSnapshot>;
  captureSnapshotSafe(): Promise<DomSnapshot | undefined>;
  resolveOrIndexElement(index: number): Promise<Element | null>;
  findIndexForElement(target: Element): number | null;
  findIndexByLocator(locator: ElementLocator): Promise<number | null>;
  findReconnectedElement(preferredIndex: number, locator: ElementLocator): Element | null;
  resolveActiveKeyTarget(): HTMLElement | null;
}

const ASYNC_COMBOBOX_SETTLE_QUIET_MS = 350;
const ASYNC_COMBOBOX_SETTLE_MAX_MS = 800;
const DEFAULT_WAIT_MS = 500;
const MAX_WAIT_MS = 3000;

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

// ---------------------------------------------------------------------------
// Public entrypoints
// ---------------------------------------------------------------------------

/**
 * Executes a validated DOM action (`click`, `right_click`, `drag_and_drop`, `input`, `select`,
 * `hover`, `scroll`, `press_key`, `wait`) against the controller context and returns a settled snapshot.
 */
export async function executeDomAction(
  ctx: DomActionContext,
  input: DomActionInput,
): Promise<ToolResult<DomActionResult>> {
  switch (input.op) {
    case 'press_key':
      return executePressKey(ctx, input);
    case 'scroll':
      return executeScroll(ctx, input);
    case 'wait':
      return executeWait(ctx, input);
    case 'drag_and_drop':
      return executeDragAndDrop(ctx, input);
    case 'click':
    case 'right_click':
    case 'input':
    case 'select':
    case 'hover':
      return executeTargetedAction(ctx, input.op, input);
    default: {
      const snapshot = await ctx.captureSnapshotSafe();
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
 * Waits for DOM mutations to quiet down (and any `[aria-busy="true"]` indicators to clear)
 * up to `maxMs`, so post-action snapshots reflect settled UI state.
 */
export function waitForDomSettle(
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
      if (settled) return;
      settled = true;
      if (quietTimer !== null) clearTimeout(quietTimer);
      if (maxTimer !== null) clearTimeout(maxTimer);
      observer.disconnect();
      resolve();
    };

    const scheduleQuiet = () => {
      if (quietTimer !== null) clearTimeout(quietTimer);
      quietTimer = setTimeout(() => {
        if (settled) return;
        if (isDocumentBusy(doc)) {
          scheduleQuiet();
          return;
        }
        finish();
      }, quietMs);
    };

    const observer = new MutationObserver(() => scheduleQuiet());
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

// ---------------------------------------------------------------------------
// Action executors (mid-level)
// ---------------------------------------------------------------------------

async function executeTargetedAction(
  ctx: DomActionContext,
  op: 'click' | 'right_click' | 'input' | 'select' | 'hover',
  input: DomActionInput,
): Promise<ToolResult<DomActionResult>> {
  const index = input.locator ? await ctx.findIndexByLocator(input.locator) : input.index;
  if (input.locator && index === null) {
    return {
      ok: false,
      errorCode: 'ELEMENT_NOT_FOUND',
      error: `No element matches ${JSON.stringify(input.locator)} on this page.`,
      snapshot: ctx.getLastSnapshot() ?? undefined,
    };
  }
  if (typeof index !== 'number' || !Number.isInteger(index)) {
    return {
      ok: false,
      errorCode: 'INVALID_ARGS',
      error: `dom_action "${op}" requires an integer "index".`,
      snapshot: await ctx.captureSnapshotSafe(),
    };
  }

  if ((op === 'input' || op === 'select') && typeof input.value !== 'string') {
    return {
      ok: false,
      errorCode: 'INVALID_ARGS',
      error: `dom_action "${op}" requires a string "value".`,
      snapshot: await ctx.captureSnapshotSafe(),
    };
  }

  let element = await ctx.resolveOrIndexElement(index);
  let targetIndex: number | null = index;

  if ((op === 'input' || op === 'select') && element instanceof HTMLLabelElement) {
    const associated = resolveLabelControl(element);
    if (!associated) {
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        error: `Element [${index}] (${describeElement(element)}) is a <label>, not an editable field. Target the associated input, textarea, select, or contenteditable element instead.`,
        snapshot: await ctx.captureSnapshotSafe(),
      };
    }
    element = associated;
    targetIndex = ctx.findIndexForElement(associated);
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
      snapshot: await ctx.captureSnapshotSafe(),
    };
  }

  const target = element!;
  const label = readElementLabel(target);

  if (input.expectedState && isInExpectedState(target, input.expectedState)) {
    return {
      ok: true,
      result: {
        op,
        message: 'Skipped.',
        effect: `[${displayIndex}] "${label}" is already in the recorded end state.`,
        element: describeActedElement(target),
      },
      snapshot: await ctx.captureSnapshotSafe(),
      changed: false,
    };
  }

  if (op === 'click' && isAlreadySelectedChoice(target)) {
    return {
      ok: true,
      result: {
        op,
        message: 'Not clicked.',
        effect: `[${displayIndex}] "${label}" is already selected; clicking it does nothing.`,
        element: describeActedElement(target),
      },
      snapshot: await ctx.captureSnapshotSafe(),
      changed: false,
    };
  }

  const prevHash = await ctx.ensureBaselineHash();
  const stateBefore = readElementState(target);
  const locatorBefore = describeActedElement(target);

  const dispatched = await dispatchTargetedInteraction(ctx, op, target, targetIndex, displayIndex, input.value);
  if (!dispatched.ok) {
    return {
      ok: false,
      errorCode: dispatched.errorCode,
      error: dispatched.error,
      snapshot: await ctx.captureSnapshotSafe(),
    };
  }

  const settleOverride =
    op === 'input' && ctx.settleQuietMs > 0 && isAsyncAutocompleteControl(target)
      ? {
          quietMs: Math.max(ctx.settleQuietMs, ASYNC_COMBOBOX_SETTLE_QUIET_MS),
          maxMs: Math.max(ctx.settleMaxMs, ASYNC_COMBOBOX_SETTLE_MAX_MS),
        }
      : undefined;

  let resolvedAfter: Element | null = null;
  const result = await finalizeAction(
    ctx,
    op,
    prevHash,
    dispatched.outcome,
    (pageChanged) => {
      // Frameworks frequently replace nodes on state updates (e.g. replaceChildren / React remount);
      // re-match by locator in the fresh snapshot before reporting an element as "gone".
      resolvedAfter = target.isConnected
        ? target
        : ctx.findReconnectedElement(displayIndex, locatorBefore);
      return describeEffect({
        index: displayIndex,
        label,
        before: stateBefore,
        after: resolvedAfter ? readElementState(resolvedAfter) : null,
        pageChanged,
      });
    },
    settleOverride,
  );
  if (result.ok) {
    const finalEl = resolvedAfter ?? (target.isConnected ? target : null);
    result.result.element = finalEl
      ? describeActedElement(finalEl)
      : { ...locatorBefore, state: {} };
  }
  return result;
}

async function dispatchTargetedInteraction(
  ctx: DomActionContext,
  op: 'click' | 'right_click' | 'input' | 'select' | 'hover',
  target: Element,
  targetIndex: number | null,
  displayIndex: number,
  value: string | undefined,
): Promise<
  | { ok: true; outcome: { success: boolean; message: string } }
  | { ok: false; errorCode: 'INVALID_ARGS' | 'ACTION_FAILED'; error: string }
> {
  try {
    const pageController = await ctx.loadPageController();
    if (op === 'hover') {
      dispatchHoverEvents(target);
      return { ok: true, outcome: { success: true, message: `Hovered ${describeElement(target)}.` } };
    }
    if (op === 'right_click') {
      dispatchRightClickEvents(target);
      return {
        ok: true,
        outcome: { success: true, message: `Right-clicked ${describeElement(target)}.` },
      };
    }
    if (op === 'click') {
      if (typeof SVGElement !== 'undefined' && target instanceof SVGElement) {
        const win = target.ownerDocument?.defaultView ?? window;
        const MouseEventCtor = win.MouseEvent ?? globalThis.MouseEvent;
        target.dispatchEvent(new MouseEventCtor('click', { bubbles: true, cancelable: true, composed: true }));
        return { ok: true, outcome: { success: true, message: `Clicked SVG element (${displayIndex}).` } };
      }
      return { ok: true, outcome: await pageController.clickElement(displayIndex) };
    }
    if (op === 'input') {
      if (isContentEditableElement(target)) {
        inputContentEditable(target, value!);
        return {
          ok: true,
          outcome: { success: true, message: `Input text into ${describeElement(target)}.` },
        };
      }
      if (targetIndex !== null) {
        return { ok: true, outcome: await pageController.inputText(targetIndex, value!) };
      }
      if (applyDirectInput(target, value!)) {
        return {
          ok: true,
          outcome: { success: true, message: `Input text into ${describeElement(target)}.` },
        };
      }
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        error: `Element [${displayIndex}] (${describeElement(target)}) is not an editable field.`,
      };
    }

    // op === 'select'
    if (target instanceof HTMLSelectElement && target.multiple) {
      const multi = applyMultiSelect(target, value!);
      if (!multi.ok) {
        return {
          ok: false,
          errorCode: 'INVALID_ARGS',
          error: `Option "${multi.missing}" not found in multi-select [${displayIndex}] (${describeElement(target)}).`,
        };
      }
      return {
        ok: true,
        outcome: {
          success: true,
          message: `Selected [${multi.selected.join(', ')}] on ${describeElement(target)}.`,
        },
      };
    }
    if (targetIndex !== null) {
      return { ok: true, outcome: await pageController.selectOption(targetIndex, value!) };
    }
    if (applyDirectSelect(target, value!)) {
      return {
        ok: true,
        outcome: {
          success: true,
          message: `Selected option "${value!}" on ${describeElement(target)}.`,
        },
      };
    }
    return {
      ok: false,
      errorCode: 'INVALID_ARGS',
      error: `Element [${displayIndex}] (${describeElement(target)}) cannot select option "${value!}".`,
    };
  } catch (error) {
    return {
      ok: false,
      errorCode: 'ACTION_FAILED',
      error: `dom_action "${op}" failed: ${toErrorMessage(error)}`,
    };
  }
}

async function executeDragAndDrop(
  ctx: DomActionContext,
  input: DomActionInput,
): Promise<ToolResult<DomActionResult>> {
  if (typeof input.index !== 'number' || !Number.isInteger(input.index)) {
    return {
      ok: false,
      errorCode: 'INVALID_ARGS',
      error: 'dom_action "drag_and_drop" requires an integer "index".',
      snapshot: await ctx.captureSnapshotSafe(),
    };
  }
  if (typeof input.targetIndex !== 'number' || !Number.isInteger(input.targetIndex)) {
    return {
      ok: false,
      errorCode: 'INVALID_ARGS',
      error: 'dom_action "drag_and_drop" requires an integer "targetIndex".',
      snapshot: await ctx.captureSnapshotSafe(),
    };
  }

  const source = await ctx.resolveOrIndexElement(input.index);
  const sourceCheck = checkActionability(source, 'drag_and_drop', input.index);
  if (!sourceCheck.actionable) {
    return {
      ok: false,
      errorCode: sourceCheck.errorCode,
      error: sourceCheck.error,
      snapshot: await ctx.captureSnapshotSafe(),
    };
  }

  const destination = await ctx.resolveOrIndexElement(input.targetIndex);
  const destCheck = checkActionability(destination, 'drag_and_drop', input.targetIndex);
  if (!destCheck.actionable) {
    return {
      ok: false,
      errorCode: destCheck.errorCode,
      error: destCheck.error,
      snapshot: await ctx.captureSnapshotSafe(),
    };
  }

  const prevHash = await ctx.ensureBaselineHash();
  try {
    dispatchDragAndDropEvents(source!, destination!);
  } catch (error) {
    return {
      ok: false,
      errorCode: 'ACTION_FAILED',
      error: `dom_action "drag_and_drop" failed: ${toErrorMessage(error)}`,
      snapshot: await ctx.captureSnapshotSafe(),
    };
  }

  return finalizeAction(ctx, 'drag_and_drop', prevHash, {
    success: true,
    message: `Dragged [${input.index}] (${describeElement(source!)}) onto [${input.targetIndex}] (${describeElement(destination!)}).`,
  });
}

async function executeScroll(
  ctx: DomActionContext,
  input: DomActionInput,
): Promise<ToolResult<DomActionResult>> {
  const direction = input.direction ?? 'down';
  if (direction !== 'up' && direction !== 'down' && direction !== 'left' && direction !== 'right') {
    return {
      ok: false,
      errorCode: 'INVALID_ARGS',
      error: 'dom_action "scroll" direction must be "up", "down", "left", or "right".',
      snapshot: await ctx.captureSnapshotSafe(),
    };
  }

  const numPages = input.pages ?? 1;
  if (typeof numPages !== 'number' || !Number.isFinite(numPages) || numPages <= 0) {
    return {
      ok: false,
      errorCode: 'INVALID_ARGS',
      error: 'dom_action "scroll" pages must be a positive number.',
      snapshot: await ctx.captureSnapshotSafe(),
    };
  }

  let scrollTarget: Element | null = null;
  if (input.index !== undefined) {
    if (!Number.isInteger(input.index)) {
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        error: 'dom_action "scroll" index must be an integer when provided.',
        snapshot: await ctx.captureSnapshotSafe(),
      };
    }
    scrollTarget = await ctx.resolveOrIndexElement(input.index);
    const actionability = checkActionability(scrollTarget, 'scroll', input.index);
    if (!actionability.actionable) {
      return {
        ok: false,
        errorCode: actionability.errorCode,
        error: actionability.error,
        snapshot: await ctx.captureSnapshotSafe(),
      };
    }
  }

  const prevHash = await ctx.ensureBaselineHash();

  let actionResult: { success: boolean; message: string };
  try {
    if (direction === 'left' || direction === 'right') {
      const sign = direction === 'right' ? 1 : -1;
      const win = ctx.getDocument()?.defaultView ?? window;
      if (scrollTarget) {
        const step = Math.max(scrollTarget.clientWidth || 300, 200) * numPages;
        scrollTarget.scrollLeft += sign * step;
        scrollTarget.dispatchEvent(new Event('scroll', { bubbles: false }));
        actionResult = { success: true, message: `Scrolled ${describeElement(scrollTarget)} ${direction}.` };
      } else {
        const step = Math.max(win.innerWidth || 600, 300) * numPages;
        win.scrollBy?.(sign * step, 0);
        actionResult = { success: true, message: `Scrolled page ${direction}.` };
      }
    } else {
      const pageController = await ctx.loadPageController();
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
      snapshot: await ctx.captureSnapshotSafe(),
    };
  }

  return finalizeAction(ctx, 'scroll', prevHash, actionResult);
}

async function executeWait(
  ctx: DomActionContext,
  input: DomActionInput,
): Promise<ToolResult<DomActionResult>> {
  const rawMs = input.ms ?? DEFAULT_WAIT_MS;
  if (typeof rawMs !== 'number' || !Number.isFinite(rawMs) || rawMs < 0) {
    return {
      ok: false,
      errorCode: 'INVALID_ARGS',
      error: 'dom_action "wait" requires a non-negative number "ms".',
      snapshot: await ctx.captureSnapshotSafe(),
    };
  }
  const clampedMs = Math.min(rawMs, MAX_WAIT_MS);
  const prevHash = await ctx.ensureBaselineHash();
  if (clampedMs > 0) {
    await new Promise<void>((resolve) => setTimeout(resolve, clampedMs));
  }
  return finalizeAction(ctx, 'wait', prevHash, {
    success: true,
    message: `Waited ${clampedMs}ms for the page to settle.`,
  });
}

async function executePressKey(
  ctx: DomActionContext,
  input: DomActionInput,
): Promise<ToolResult<DomActionResult>> {
  if (typeof input.value !== 'string' || !input.value.trim()) {
    return {
      ok: false,
      errorCode: 'INVALID_ARGS',
      error: 'dom_action "press_key" requires a non-empty string "value".',
      snapshot: await ctx.captureSnapshotSafe(),
    };
  }

  let target: Element | null = null;
  if (input.index !== undefined) {
    if (!Number.isInteger(input.index)) {
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        error: 'dom_action "press_key" index must be an integer when provided.',
        snapshot: await ctx.captureSnapshotSafe(),
      };
    }

    const resolved = await ctx.resolveOrIndexElement(input.index);
    const actionability = checkActionability(resolved, 'press_key', input.index);
    if (!actionability.actionable) {
      return {
        ok: false,
        errorCode: actionability.errorCode,
        error: actionability.error,
        snapshot: await ctx.captureSnapshotSafe(),
      };
    }
    target = resolved;
    try {
      (target as HTMLElement | null)?.focus?.();
    } catch {
      // Ignore focus failures in synthetic DOM environments.
    }
  } else {
    target = ctx.resolveActiveKeyTarget();
  }

  if (!target) {
    return {
      ok: false,
      errorCode: 'ELEMENT_NOT_FOUND',
      error: 'No active document target available for press_key.',
      snapshot: await ctx.captureSnapshotSafe(),
    };
  }

  const prevHash = await ctx.ensureBaselineHash();
  try {
    dispatchKeyEvents(target, input.value);
  } catch (error) {
    return {
      ok: false,
      errorCode: 'ACTION_FAILED',
      error: `dom_action "press_key" failed: ${toErrorMessage(error)}`,
      snapshot: await ctx.captureSnapshotSafe(),
    };
  }

  return finalizeAction(ctx, 'press_key', prevHash, {
    success: true,
    message: `Pressed key "${input.value}" on ${describeElement(target)}.`,
  });
}

async function finalizeAction(
  ctx: DomActionContext,
  op: DomActionOp,
  prevHash: string,
  outcome: { success: boolean; message: string },
  describeTargetEffect?: (pageChanged: boolean) => string,
  settleOverride?: { quietMs: number; maxMs: number },
): Promise<ToolResult<DomActionResult>> {
  await waitForDomSettle(
    ctx.getDocument(),
    settleOverride?.quietMs ?? ctx.settleQuietMs,
    settleOverride?.maxMs ?? ctx.settleMaxMs,
  );
  let snapshot: DomSnapshot;
  try {
    snapshot = await ctx.captureSnapshot();
  } catch (error) {
    return {
      ok: false,
      errorCode: 'ACTION_FAILED',
      error: `Failed to capture snapshot after "${op}": ${toErrorMessage(error)}`,
      snapshot: ctx.getLastSnapshot() ?? undefined,
    };
  }
  const changed = snapshot.hash !== prevHash;

  if (!outcome.success) {
    return { ok: false, errorCode: 'ACTION_FAILED', error: outcome.message, snapshot, changed };
  }

  const effect = describeTargetEffect?.(changed);
  return {
    ok: true,
    result: effect ? { op, message: outcome.message, effect } : { op, message: outcome.message },
    snapshot,
    changed,
  };
}

// ---------------------------------------------------------------------------
// Low-level DOM interaction & event helpers
// ---------------------------------------------------------------------------

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

function isInExpectedState(element: Element, expected: Record<string, string>): boolean {
  const entries = Object.entries(expected);
  if (entries.length === 0) return false;
  const current = readElementState(element);
  return entries.every(([key, value]) => current[key] === value);
}

function isDocumentBusy(doc: Document): boolean {
  try {
    return doc.querySelector('[aria-busy="true"], [role="progressbar"]') !== null;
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

function applyMultiSelect(
  target: Element,
  optionText: string,
): { ok: true; selected: string[] } | { ok: false; missing: string } {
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
