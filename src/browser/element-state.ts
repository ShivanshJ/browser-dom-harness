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

function normalizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

function truncate(text: string): string {
  return text.length > MAX_LABEL_LENGTH ? `${text.slice(0, MAX_LABEL_LENGTH)}…` : text;
}

/**
 * Best-effort accessible name: aria-label, visible text, then title/placeholder/value.
 */
export function readElementLabel(element: HTMLElement): string {
  const candidates = [
    element.getAttribute('aria-label'),
    element.textContent,
    element.getAttribute('title'),
    element.getAttribute('placeholder'),
    (element as HTMLInputElement).value,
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

/**
 * True when the model's stated target plausibly names this element. Unlabelled elements pass
 * because there is nothing to compare against.
 */
export function matchesTargetText(element: HTMLElement, target: string): boolean {
  const wanted = normalizeText(target);
  if (!wanted) {
    return true;
  }
  const names = [
    element.getAttribute('aria-label'),
    element.textContent,
    element.getAttribute('title'),
    element.getAttribute('placeholder'),
    element.getAttribute('name'),
    element.id,
    (element as HTMLInputElement).value,
  ]
    .map((name) => normalizeText(name ?? ''))
    .filter(Boolean);

  if (names.length === 0) {
    return true;
  }
  return names.some((name) => name.includes(wanted) || wanted.includes(name));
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
    return `${name} is no longer on the page (it closed, moved, or the view changed).`;
  }

  const diffs = Object.keys({ ...input.before, ...input.after })
    .filter((key) => input.before[key] !== input.after![key])
    .map((key) => `${key}: ${input.before[key] ?? '∅'} → ${input.after![key] ?? '∅'}`);

  if (diffs.length > 0) {
    return `${name} changed: ${diffs.join('; ')}.`;
  }
  if (input.pageChanged) {
    return `${name} itself is unchanged (${formatState(input.after)}), but the page changed. Read the new snapshot.`;
  }
  return `Nothing changed: ${name} still has ${formatState(input.after)} and the page is identical. Do not repeat this action.`;
}
