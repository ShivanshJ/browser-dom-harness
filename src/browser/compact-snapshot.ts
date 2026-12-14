/**
 * Accessibility-tree style serializer, borrowed from Stagehand's idea: describe each interactive
 * element by role, accessible name, and state instead of raw HTML attributes.
 *
 *   raw:     [5]<button id=dark-mode-switch type=button role=switch aria-checked=true>Dark Mode\nON />
 *   compact: [5] switch "Dark Mode ON" checked
 *
 * Stagehand reads the browser's accessibility tree over CDP. In-page there is no CDP, so roles and
 * names are computed from the element with the same precedence the spec uses for common controls.
 */
import { isElementDisabled, isElementReadOnly } from './actionability.js';
import {
  readAssociatedLabelText,
  readElementLabel,
  readLabelledByText,
} from './element-state.js';

/** page-controller prefixes elements that appeared since the last snapshot with `*`. */
const ELEMENT_START = /^(\t*\*?)\[(\d+)\]</;
const ELEMENT_END = /\/>\s*$/;
const MAX_VALUE_LENGTH = 60;

const INPUT_TYPE_ROLES: Record<string, string> = {
  checkbox: 'checkbox',
  radio: 'radio',
  range: 'slider',
  number: 'spinbutton',
  search: 'searchbox',
  submit: 'button',
  button: 'button',
  reset: 'button',
  image: 'button',
};

const TAG_ROLES: Record<string, string> = {
  a: 'link',
  button: 'button',
  select: 'combobox',
  textarea: 'textbox',
  summary: 'button',
  option: 'option',
  img: 'img',
};

export function computeRole(element: HTMLElement): string {
  const explicit = element.getAttribute('role')?.trim().split(/\s+/)[0];
  if (explicit) {
    return explicit;
  }
  const tag = element.tagName.toLowerCase();
  if (tag === 'input') {
    const type = (element.getAttribute('type') ?? 'text').toLowerCase();
    return INPUT_TYPE_ROLES[type] ?? 'textbox';
  }
  if (tag === 'a' && !element.hasAttribute('href')) {
    return 'generic';
  }
  return TAG_ROLES[tag] ?? (element.isContentEditable ? 'textbox' : tag);
}

function quote(text: string): string {
  const clipped = text.length > MAX_VALUE_LENGTH ? `${text.slice(0, MAX_VALUE_LENGTH)}…` : text;
  return `"${clipped.replace(/"/g, "'")}"`;
}

function triState(value: string | null, yes: string, no: string): string | null {
  if (value === 'true') return yes;
  if (value === 'false') return no;
  if (value === 'mixed') return 'mixed';
  return null;
}

function collectStates(element: HTMLElement): string[] {
  const states: string[] = [];
  const isNativeToggle =
    element instanceof HTMLInputElement && (element.type === 'checkbox' || element.type === 'radio');

  const checked = isNativeToggle
    ? (element as HTMLInputElement).checked
      ? 'checked'
      : 'unchecked'
    : triState(element.getAttribute('aria-checked'), 'checked', 'unchecked');
  const candidates = [
    checked,
    triState(element.getAttribute('aria-pressed'), 'pressed', 'not-pressed'),
    triState(element.getAttribute('aria-expanded'), 'expanded', 'collapsed'),
    element.getAttribute('aria-selected') === 'true' ? 'selected' : null,
    element.getAttribute('aria-current') && element.getAttribute('aria-current') !== 'false'
      ? 'current'
      : null,
    isElementDisabled(element).disabled ? 'disabled' : null,
    isElementReadOnly(element).readOnly ? 'readonly' : null,
    element.hasAttribute('required') || element.getAttribute('aria-required') === 'true'
      ? 'required'
      : null,
  ];
  for (const state of candidates) {
    if (state) states.push(state);
  }
  return states;
}

function readFieldValue(element: HTMLElement): string | null {
  if (element instanceof HTMLSelectElement) {
    return element.selectedOptions[0]?.textContent?.trim() ?? element.value;
  }
  if (element instanceof HTMLInputElement) {
    if (['checkbox', 'radio', 'button', 'submit', 'reset', 'image'].includes(element.type)) {
      return null;
    }
    return element.type === 'password' && element.value ? '••••' : element.value;
  }
  if (element instanceof HTMLTextAreaElement) {
    return element.value;
  }
  return null;
}

function readFieldName(element: HTMLElement): string {
  return (
    readLabelledByText(element) ||
    element.getAttribute('aria-label')?.trim() ||
    readAssociatedLabelText(element) ||
    element.getAttribute('placeholder')?.trim() ||
    element.getAttribute('title')?.trim() ||
    element.getAttribute('name')?.trim() ||
    ''
  );
}

const FIELD_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider']);

/**
 * Per ARIA, containers are named only by aria-label, never by their children's text. Everything
 * else page-controller indexes is clickable (including plain divs), so it is named by its content.
 */
const CONTAINER_ROLES = new Set([
  'menu', 'menubar', 'listbox', 'list', 'group', 'toolbar', 'tablist', 'radiogroup', 'dialog',
  'alertdialog', 'navigation', 'region', 'tree', 'grid', 'table', 'rowgroup', 'form', 'main',
  'banner', 'complementary', 'contentinfo', 'tabpanel', 'presentation', 'none',
]);

function readContainerName(element: HTMLElement): string {
  return element.getAttribute('aria-label')?.trim() || element.getAttribute('title')?.trim() || '';
}

export function computeAccessibleName(element: HTMLElement, role = computeRole(element)): string {
  if (FIELD_ROLES.has(role)) return readFieldName(element);
  return CONTAINER_ROLES.has(role) ? readContainerName(element) : readElementLabel(element);
}

/**
 * One compact line for an element: `role "name" state… value="…"`.
 */
export function describeCompactElement(element: HTMLElement): string {
  const role = computeRole(element);
  const isField = FIELD_ROLES.has(role);
  const name = computeAccessibleName(element, role);
  const parts = [role];
  if (name) parts.push(quote(name));
  parts.push(...collectStates(element));
  if (isField) {
    const value = readFieldValue(element);
    parts.push(value ? `value=${quote(value)}` : 'empty');
  }
  if (role === 'link') {
    const href = element.getAttribute('href');
    if (href && href.startsWith('/')) parts.push(`→${href}`);
  }
  return parts.join(' ');
}

/**
 * Rewrites page-controller's indexed HTML-ish lines into compact accessibility lines while keeping
 * indices, indentation (hierarchy), and the surrounding plain-text context untouched.
 * Entries whose element cannot be resolved are kept raw so nothing is silently dropped.
 */
export function compactSnapshotContent(
  content: string,
  resolveElement: (index: number) => HTMLElement | null,
): string {
  const lines = content.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const start = ELEMENT_START.exec(lines[i]);
    if (!start) {
      const text = lines[i].trimEnd();
      if (text) out.push(text);
      continue;
    }
    let end = i;
    while (end < lines.length - 1 && !ELEMENT_END.test(lines[end])) {
      end++;
    }
    const element = resolveElement(Number(start[2]));
    if (element instanceof HTMLLabelElement && element.control) {
      // The labelled field below carries the label text as its name; the label line is noise.
      i = end;
      continue;
    }
    if (element) {
      out.push(`${start[1]}[${start[2]}] ${describeCompactElement(element)}`);
    } else {
      out.push(...lines.slice(i, end + 1));
    }
    i = end;
  }
  return out.join('\n');
}
