import type { DomActionOp, ToolErrorCode } from '../core/types.js';

const FORM_CONTROL_TAGS = new Set([
  'BUTTON',
  'INPUT',
  'SELECT',
  'TEXTAREA',
  'OPTGROUP',
  'OPTION',
]);
const READONLY_SENSITIVE_OPS = new Set<DomActionOp>(['input', 'select']);
const OCCLUSION_SENSITIVE_OPS = new Set<DomActionOp>([
  'click',
  'right_click',
  'drag_and_drop',
  'input',
  'select',
  'hover',
]);
const MAX_LABEL_LENGTH = 40;

function getParentChainElement(element: Element): Element | null {
  if (element.parentElement) {
    return element.parentElement;
  }
  const root = element.getRootNode?.();
  if (typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot) {
    return root.host instanceof Element ? root.host : null;
  }
  return null;
}

function findFirstChildLegend(fieldset: Element): Element | null {
  for (const child of Array.from(fieldset.children)) {
    if (child.tagName === 'LEGEND') {
      return child;
    }
  }
  return null;
}

function isInsideDisabledFieldset(element: Element): boolean {
  if (!FORM_CONTROL_TAGS.has(element.tagName)) {
    return false;
  }

  let current = getParentChainElement(element);
  while (current) {
    if (current.tagName === 'FIELDSET' && current.hasAttribute('disabled')) {
      const firstLegend = findFirstChildLegend(current);
      if (!firstLegend || !firstLegend.contains(element)) {
        return true;
      }
    }
    current = getParentChainElement(current);
  }
  return false;
}

function hasInertAncestorOrSelf(element: Element): boolean {
  let current: Element | null = element;
  while (current) {
    if (
      current.hasAttribute('inert') ||
      (current as { inert?: boolean }).inert === true
    ) {
      return true;
    }
    current = getParentChainElement(current);
  }
  return false;
}

function getComputedPointerEvents(element: Element): string {
  const win =
    element.ownerDocument?.defaultView ??
    (typeof window !== 'undefined' ? window : null);
  if (!win || typeof win.getComputedStyle !== 'function') {
    return '';
  }
  return win.getComputedStyle(element).pointerEvents?.trim().toLowerCase() ?? '';
}

function hasPointerEventsNone(element: Element): {
  blocked: boolean;
  inherited: boolean;
} {
  const direct = getComputedPointerEvents(element);
  if (direct === 'none') {
    return { blocked: true, inherited: false };
  }
  if (direct) {
    return { blocked: false, inherited: false };
  }

  // Some lightweight DOM engines (such as happy-dom) do not inherit pointer-events in getComputedStyle.
  let parent = getParentChainElement(element);
  while (parent) {
    const parentPe = getComputedPointerEvents(parent);
    if (parentPe === 'none') {
      return { blocked: true, inherited: true };
    }
    if (parentPe === 'auto') {
      break;
    }
    parent = getParentChainElement(parent);
  }

  return { blocked: false, inherited: false };
}

function describeAnyElement(element: Element): string {
  const tag = element.tagName ? element.tagName.toLowerCase() : 'element';
  const idPart = element.id ? `#${element.id}` : '';
  const classPart =
    typeof element.className === 'string'
      ? element.className
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .slice(0, 2)
          .map((cls) => `.${cls}`)
          .join('')
      : '';
  const role = element.getAttribute?.('role');
  const rolePart = role && role !== tag ? `[role="${role}"]` : '';
  const rawLabel =
    element.getAttribute?.('aria-label') ||
    element.getAttribute?.('placeholder') ||
    element.textContent?.replace(/\s+/g, ' ').trim() ||
    '';
  const label =
    rawLabel.length > MAX_LABEL_LENGTH
      ? `${rawLabel.slice(0, MAX_LABEL_LENGTH - 3)}...`
      : rawLabel;
  const labelPart = label ? ` "${label}"` : '';
  return `<${tag}${idPart}${classPart}${rolePart}${labelPart}>`;
}

/**
 * Formats a concise human- and LLM-readable element summary for error reporting.
 */
export function describeElement(element: Element): string {
  return describeAnyElement(element);
}

/**
 * Checks whether an element is disabled via native attributes, ARIA, disabled fieldset, inert, or pointer-events.
 */
export function isElementDisabled(element: Element): {
  disabled: boolean;
  reason?: string;
} {
  if (
    (element as { disabled?: boolean }).disabled === true ||
    element.hasAttribute('disabled')
  ) {
    return { disabled: true, reason: 'element has disabled attribute' };
  }

  if (element.getAttribute('aria-disabled')?.trim().toLowerCase() === 'true') {
    return { disabled: true, reason: 'element has aria-disabled="true"' };
  }

  if (isInsideDisabledFieldset(element)) {
    return { disabled: true, reason: 'element is inside a disabled <fieldset>' };
  }

  if (hasInertAncestorOrSelf(element)) {
    return { disabled: true, reason: 'element is inside an [inert] subtree' };
  }

  const pointerEvents = hasPointerEventsNone(element);
  if (pointerEvents.blocked) {
    return {
      disabled: true,
      reason: pointerEvents.inherited
        ? 'ancestor has computed pointer-events: none'
        : 'element has computed pointer-events: none',
    };
  }

  try {
    if (element.matches(':disabled')) {
      return { disabled: true, reason: 'element matches :disabled' };
    }
  } catch {
    // Ignore selector engines that do not support :disabled cleanly.
  }

  return { disabled: false };
}

/**
 * Checks whether an element is marked read-only via native readonly or aria-readonly="true".
 */
export function isElementReadOnly(element: Element): {
  readOnly: boolean;
  reason?: string;
} {
  if (
    (element as { readOnly?: boolean }).readOnly === true ||
    element.hasAttribute('readonly')
  ) {
    return { readOnly: true, reason: 'element has readonly attribute' };
  }

  if (element.getAttribute('aria-readonly')?.trim().toLowerCase() === 'true') {
    return { readOnly: true, reason: 'element has aria-readonly="true"' };
  }

  return { readOnly: false };
}

function isHarnessIgnored(element: Element): boolean {
  return (
    element.closest?.('[data-dom-harness-ignore]:not([data-dom-harness-ignore="false"])') !== null
  );
}

function getVisibleHitTarget(
  element: Element,
  centerX: number,
  centerY: number,
): Element | null {
  const doc = element.ownerDocument;
  const root = element.getRootNode?.();
  if (typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot) {
    if (typeof root.elementsFromPoint === 'function') {
      const stack = root.elementsFromPoint(centerX, centerY);
      const visible = stack.find((el) => !isHarnessIgnored(el));
      if (visible) return visible;
    }
    if (typeof root.elementFromPoint === 'function') {
      const hit = root.elementFromPoint(centerX, centerY);
      return hit && !isHarnessIgnored(hit) ? hit : null;
    }
  }
  if (doc && typeof doc.elementsFromPoint === 'function') {
    const stack = doc.elementsFromPoint(centerX, centerY);
    if (stack.length > 0) {
      return stack.find((el) => !isHarnessIgnored(el)) ?? null;
    }
  }
  if (doc && typeof doc.elementFromPoint === 'function') {
    const hit = doc.elementFromPoint(centerX, centerY);
    return hit && !isHarnessIgnored(hit) ? hit : null;
  }
  return null;
}

/**
 * Checks whether an element with a non-zero bounding box is covered by another element at its center point.
 */
export function isElementOccluded(element: Element): {
  occluded: boolean;
  blockerDescription?: string;
} {
  const rect = element.getBoundingClientRect();
  if (!rect || rect.width <= 0 || rect.height <= 0) {
    return { occluded: false };
  }

  const doc = element.ownerDocument;
  const win = doc?.defaultView;
  const centerX = rect.left + rect.width / 2;
  const centerY = rect.top + rect.height / 2;

  if (centerX < 0 || centerY < 0) {
    return { occluded: false };
  }
  if (
    win &&
    win.innerWidth > 0 &&
    win.innerHeight > 0 &&
    (centerX > win.innerWidth || centerY > win.innerHeight)
  ) {
    return { occluded: false };
  }

  const hitTarget = getVisibleHitTarget(element, centerX, centerY);
  if (!hitTarget) {
    return { occluded: false };
  }

  const isSameOrWrapper =
    hitTarget === element ||
    element.contains(hitTarget) ||
    (hitTarget !== doc?.body &&
      hitTarget !== doc?.documentElement &&
      hitTarget.contains(element));
  if (isSameOrWrapper) {
    return { occluded: false };
  }

  return {
    occluded: true,
    blockerDescription: describeAnyElement(hitTarget),
  };
}

function formatActionPrefix(
  op: DomActionOp,
  element: Element,
  index?: number,
): string {
  const indexPart = index !== undefined ? `element [${index}]` : 'element';
  return `Cannot ${op} ${indexPart} (${describeElement(element)})`;
}

/**
 * Evaluates pre-action actionability guards and returns a structured failure code when an element cannot be acted upon.
 */
export function checkActionability(
  element: Element | null | undefined,
  op: DomActionOp,
  index?: number,
):
  | { actionable: true }
  | { actionable: false; errorCode: ToolErrorCode; error: string } {
  if (!element) {
    return {
      actionable: false,
      errorCode: 'ELEMENT_NOT_FOUND',
      error:
        index !== undefined
          ? `Element [${index}] was not found in the current DOM snapshot.`
          : 'Target element was not found in the current DOM snapshot.',
    };
  }

  const prefix = formatActionPrefix(op, element, index);

  if (!element.isConnected) {
    return {
      actionable: false,
      errorCode: 'ELEMENT_DETACHED',
      error: `${prefix}: element is detached from the document.`,
    };
  }

  const disabledCheck = isElementDisabled(element);
  if (disabledCheck.disabled) {
    return {
      actionable: false,
      errorCode: 'ELEMENT_DISABLED',
      error: `${prefix}: ${disabledCheck.reason}.`,
    };
  }

  if (READONLY_SENSITIVE_OPS.has(op)) {
    const readOnlyCheck = isElementReadOnly(element);
    if (readOnlyCheck.readOnly) {
      return {
        actionable: false,
        errorCode: 'ELEMENT_READONLY',
        error: `${prefix}: ${readOnlyCheck.reason}.`,
      };
    }
  }

  if (OCCLUSION_SENSITIVE_OPS.has(op)) {
    const occlusionCheck = isElementOccluded(element);
    if (occlusionCheck.occluded) {
      return {
        actionable: false,
        errorCode: 'ELEMENT_OCCLUDED',
        error: `${prefix}: element is occluded by ${occlusionCheck.blockerDescription}.`,
      };
    }
  }

  return { actionable: true };
}
