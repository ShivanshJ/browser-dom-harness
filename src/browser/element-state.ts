/**
 * Element-level observation helpers. They turn "Clicked element (13)" into a concrete
 * statement of what changed on the target, which is the signal small models need to stop
 * flip-flopping toggles or re-clicking controls that are already in the goal state.
 */

const STATE_ATTRIBUTES = [
  'aria-checked',
  'aria-pressed',
  'aria-selected',
  'aria-expanded',
  'aria-current',
  'aria-valuenow',
] as const;

const SINGLE_CHOICE_ROLES = new Set(['radio', 'menuitemradio', 'tab', 'option']);

const LABEL_CONTROL_ROLES = new Set([
  'textbox',
  'searchbox',
  'combobox',
  'spinbutton',
  'slider',
  'switch',
  'checkbox',
  'radio',
  'listbox',
]);

const NESTED_FORM_CONTROL_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="combobox"], [role="textbox"], [role="slider"], [role="switch"]';

const SELECTED_CLASSES = ['selected', 'is-selected', 'in-range'] as const;
const ACTIVE_CLASSES = ['active', 'is-active', 'current', 'is-current'] as const;
const OVERDUE_CLASS_SELECTOR = '.overdue, .is-overdue';
const SIBLING_LABEL_TAGS = new Set(['SPAN', 'P', 'STRONG', 'EM', 'SMALL', 'DIV']);

const MAX_LABEL_LENGTH = 80;

export type ElementState = Record<string, string>;

function truncate(text: string): string {
  return text.length > MAX_LABEL_LENGTH ? `${text.slice(0, MAX_LABEL_LENGTH)}…` : text;
}

const SKIP_TEXT_TAGS = new Set(['SELECT', 'TEXTAREA', 'SCRIPT', 'STYLE', 'TEMPLATE']);

/**
 * Text content with whitespace between nodes (textContent glues "Role" + "Member" into
 * "RoleMember") and without the option lists of nested selects.
 */
function readVisibleText(element: Element): string {
  const parts: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      parts.push(node.textContent ?? '');
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE || SKIP_TEXT_TAGS.has((node as Element).tagName)) {
      return;
    }
    if ((node as Element).getAttribute('aria-hidden') === 'true') {
      return;
    }
    node.childNodes.forEach(walk);
    parts.push(' ');
  };
  element.childNodes.forEach(walk);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

export function readLabelledByText(element: Element): string {
  const labelledBy = element.getAttribute('aria-labelledby');
  if (!labelledBy) {
    return '';
  }
  return labelledBy
    .split(/\s+/)
    .map((id) => element.ownerDocument?.getElementById(id)?.textContent ?? '')
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isContentEditableElement(element: Element): boolean {
  if ((element as HTMLElement).isContentEditable) {
    return true;
  }
  const attr = element.getAttribute('contenteditable');
  return attr !== null && attr.toLowerCase() !== 'false';
}

export function isLabelableInteractiveControl(element: Element | null): element is Element {
  if (!element) {
    return false;
  }
  const tag = element.tagName.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') {
    return true;
  }
  if (isContentEditableElement(element)) {
    return true;
  }
  const role = element.getAttribute('role')?.trim().split(/\s+/)[0];
  return Boolean(role && LABEL_CONTROL_ROLES.has(role));
}

function isUnassociatedLabel(element: Element | null): element is HTMLLabelElement {
  if (!(element instanceof HTMLLabelElement)) {
    return false;
  }
  if (element.hasAttribute('for') && element.getAttribute('for')?.trim()) {
    return false;
  }
  if (element.control) {
    return false;
  }
  if (element.querySelector(NESTED_FORM_CONTROL_SELECTOR)) {
    return false;
  }
  return true;
}

export function resolveLabelControl(label: HTMLLabelElement): Element | null {
  if (label.control) {
    return label.control;
  }
  if (!isUnassociatedLabel(label)) {
    return null;
  }
  const next = label.nextElementSibling;
  return isLabelableInteractiveControl(next) ? next : null;
}

export function readVisualSelectionState(element: Element): 'selected' | 'active' | null {
  const dataState = element.getAttribute('data-state')?.trim().toLowerCase();
  if (
    element.getAttribute('data-selected') === 'true' ||
    dataState === 'selected' ||
    dataState === 'checked' ||
    SELECTED_CLASSES.some((cls) => element.classList.contains(cls))
  ) {
    return 'selected';
  }
  if (
    element.getAttribute('data-active') === 'true' ||
    dataState === 'active' ||
    ACTIVE_CLASSES.some((cls) => element.classList.contains(cls))
  ) {
    return 'active';
  }
  return null;
}

export function readSemanticStatusState(element: Element): string | null {
  if (
    element.classList.contains('overdue') ||
    element.classList.contains('is-overdue') ||
    element.querySelector(OVERDUE_CLASS_SELECTOR) !== null
  ) {
    return 'overdue';
  }
  return null;
}

export function readAssociatedLabelText(element: Element): string {
  const labels = (element as HTMLInputElement).labels;
  if (labels && labels.length > 0) {
    const joined = Array.from(labels)
      .map((label) => readVisibleText(label))
      .filter(Boolean)
      .join(' ')
      .trim();
    if (joined) {
      return joined;
    }
  }
  const id = element.getAttribute('id')?.trim();
  if (id && element.ownerDocument) {
    const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id.replace(/"/g, '\\"');
    const explicit = element.ownerDocument.querySelector(`label[for="${escaped}"]`);
    if (explicit) {
      const text = readVisibleText(explicit);
      if (text) {
        return text;
      }
    }
  }
  const wrapping = element.closest('label');
  if (wrapping) {
    const text = readVisibleText(wrapping);
    if (text) {
      return text;
    }
  }
  if (isLabelableInteractiveControl(element)) {
    const parent = element.parentElement;
    let prev = element.previousElementSibling;
    if (!prev && parent) {
      const siblings = Array.from(parent.children);
      const idx = siblings.indexOf(element);
      if (idx > 0) {
        prev = siblings[idx - 1];
      }
    }
    if (isUnassociatedLabel(prev)) {
      const text = readVisibleText(prev);
      if (text) {
        return text;
      }
    }
    if (
      parent &&
      parent.firstElementChild !== element &&
      isUnassociatedLabel(parent.firstElementChild) &&
      parent.firstElementChild.nextElementSibling === element
    ) {
      const text = readVisibleText(parent.firstElementChild);
      if (text) {
        return text;
      }
    }
  }
  return '';
}

function readAdjacentToggleLabel(element: Element): string {
  if (!(element instanceof HTMLInputElement)) return '';
  if (element.type !== 'checkbox' && element.type !== 'radio') return '';
  const next = element.nextElementSibling;
  if (!next || !SIBLING_LABEL_TAGS.has(next.tagName)) return '';
  if (isLabelableInteractiveControl(next)) return '';
  return readVisibleText(next);
}

/**
 * Best-effort accessible name shared by snapshots, target verification, and effect messages.
 */
export function readElementLabel(element: Element): string {
  const isToggleInput =
    element instanceof HTMLInputElement &&
    (element.type === 'checkbox' || element.type === 'radio');
  const candidates = [
    readLabelledByText(element),
    element.getAttribute('aria-label'),
    readAssociatedLabelText(element),
    readAdjacentToggleLabel(element),
    readVisibleText(element),
    element.getAttribute('title'),
    element.getAttribute('placeholder'),
    isToggleInput ? '' : (element as HTMLInputElement).value,
    element.getAttribute('name'),
    element.id,
  ];
  for (const candidate of candidates) {
    const text = typeof candidate === 'string' ? candidate.replace(/\s+/g, ' ').trim() : '';
    if (text) {
      return truncate(text);
    }
  }
  return '';
}

export function readElementState(element: Element): ElementState {
  const state: ElementState = {};
  for (const attribute of STATE_ATTRIBUTES) {
    const value = element.getAttribute(attribute);
    if (value !== null) {
      state[attribute] = value;
    }
  }
  if (element instanceof HTMLInputElement) {
    if (element.type === 'checkbox' || element.type === 'radio') {
      state.checked = String(element.checked);
    } else if (element.type === 'password') {
      state.value = element.value ? '••••' : '';
    } else {
      state.value = element.value;
    }
  } else if (element instanceof HTMLSelectElement) {
    state.value = element.multiple
      ? Array.from(element.selectedOptions)
          .map((opt) => (opt.textContent ?? opt.value).trim())
          .filter(Boolean)
          .join(', ')
      : element.value;
  } else if (element instanceof HTMLTextAreaElement) {
    state.value = element.value;
  } else if (isContentEditableElement(element)) {
    state.value = (element.textContent ?? '').replace(/\s+/g, ' ').trim();
  }
  const visualSelection = readVisualSelectionState(element);
  if (
    visualSelection === 'selected' &&
    state['aria-selected'] === undefined &&
    state['aria-checked'] === undefined &&
    state.checked === undefined
  ) {
    state.selected = 'true';
  } else if (
    visualSelection === 'active' &&
    state['aria-current'] === undefined &&
    state['aria-selected'] === undefined
  ) {
    state.active = 'true';
  }
  return state;
}

/**
 * Radios, tabs, and options are single-choice: clicking one that is already selected never
 * changes anything, so the harness reports it instead of letting the model "toggle" it again.
 */
export function isAlreadySelectedChoice(element: Element): boolean {
  const role = element.getAttribute('role') ?? '';
  const isNativeRadio = element instanceof HTMLInputElement && element.type === 'radio';
  if (!SINGLE_CHOICE_ROLES.has(role) && !isNativeRadio) {
    return false;
  }
  if (isNativeRadio && (element as HTMLInputElement).checked) {
    return true;
  }
  return (
    element.getAttribute('aria-checked') === 'true' ||
    element.getAttribute('aria-selected') === 'true'
  );
}

function formatState(state: ElementState): string {
  const entries = Object.entries(state);
  return entries.length > 0
    ? entries.map(([key, value]) => `${key}=${value}`).join(', ')
    : 'no state attributes';
}

export function describeEffect(input: {
  index: number;
  label: string;
  before: ElementState;
  after: ElementState | null;
  pageChanged: boolean;
}): string {
  const name = input.label ? `[${input.index}] "${input.label}"` : `[${input.index}]`;
  if (!input.after) {
    return `${name} is gone from the page.`;
  }

  const diffs = Object.keys({ ...input.before, ...input.after })
    .filter((key) => input.before[key] !== input.after![key])
    .map((key) => `${key}: ${input.before[key] ?? '∅'} → ${input.after![key] ?? '∅'}`);

  if (diffs.length > 0) {
    return `${name} changed: ${diffs.join('; ')}.`;
  }
  if (input.pageChanged) {
    return `${name} unchanged (${formatState(input.after)}); page changed.`;
  }
  return `No change: ${name} still ${formatState(input.after)}; page identical.`;
}
