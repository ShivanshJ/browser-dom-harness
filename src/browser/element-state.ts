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
] as const;

const SINGLE_CHOICE_ROLES = new Set(['radio', 'menuitemradio', 'tab', 'option']);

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

export function readLabelledByText(element: HTMLElement): string {
  const labelledBy = element.getAttribute('aria-labelledby');
  if (!labelledBy) {
    return '';
  }
  return labelledBy
    .split(/\s+/)
    .map((id) => element.ownerDocument.getElementById(id)?.textContent ?? '')
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function readAssociatedLabelText(element: HTMLElement): string {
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
  return wrapping ? readVisibleText(wrapping) : '';
}

/**
 * Best-effort accessible name shared by snapshots, target verification, and effect messages.
 */
export function readElementLabel(element: HTMLElement): string {
  const candidates = [
    readLabelledByText(element),
    element.getAttribute('aria-label'),
    readAssociatedLabelText(element),
    readVisibleText(element),
    element.getAttribute('title'),
    element.getAttribute('placeholder'),
    (element as HTMLInputElement).value,
    element.getAttribute('name'),
    element.id,
  ];
  for (const candidate of candidates) {
    const text = candidate?.replace(/\s+/g, ' ').trim();
    if (text) {
      return truncate(text);
    }
  }
  return '';
}

export function readElementState(element: HTMLElement): ElementState {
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
    } else {
      state.value = element.value;
    }
  } else if (
    element instanceof HTMLTextAreaElement ||
    element instanceof HTMLSelectElement
  ) {
    state.value = element.value;
  }
  return state;
}

/**
 * Radios, tabs, and options are single-choice: clicking one that is already selected never
 * changes anything, so the harness reports it instead of letting the model "toggle" it again.
 */
export function isAlreadySelectedChoice(element: HTMLElement): boolean {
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
