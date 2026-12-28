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
  isContentEditableElement,
  readAssociatedLabelText,
  readElementLabel,
  readLabelledByText,
  readSemanticStatusState,
  readVisualSelectionState,
  resolveLabelControl,
} from './element-state.js';
import { inspectVirtualizedTableInfo } from './table-query.js';

export const COLLAPSED_PREVIEW_HINT = 'call get_full_page to inspect all';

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

export function computeRole(element: Element): string {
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
  return TAG_ROLES[tag] ?? (isContentEditableElement(element) ? 'textbox' : tag);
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

function collectStates(element: Element): string[] {
  const states: string[] = [];
  const isNativeToggle =
    element instanceof HTMLInputElement && (element.type === 'checkbox' || element.type === 'radio');

  const checked = isNativeToggle
    ? (element as HTMLInputElement).checked
      ? 'checked'
      : 'unchecked'
    : triState(element.getAttribute('aria-checked'), 'checked', 'unchecked');
  const ariaSelected = element.getAttribute('aria-selected') === 'true';
  const ariaCurrent = Boolean(
    element.getAttribute('aria-current') && element.getAttribute('aria-current') !== 'false',
  );
  const visualSelection = readVisualSelectionState(element);
  const visualState =
    visualSelection === 'selected'
      ? ariaSelected || checked === 'checked'
        ? null
        : 'selected'
      : visualSelection === 'active'
        ? ariaCurrent || ariaSelected
          ? null
          : 'active'
        : null;
  const candidates = [
    checked,
    triState(element.getAttribute('aria-pressed'), 'pressed', 'not-pressed'),
    triState(element.getAttribute('aria-expanded'), 'expanded', 'collapsed'),
    ariaSelected ? 'selected' : null,
    ariaCurrent ? 'current' : null,
    visualState,
    readSemanticStatusState(element),
    element instanceof HTMLSelectElement && element.multiple ? 'multiple' : null,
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

function readFieldValue(element: Element): string | null {
  if (element instanceof HTMLSelectElement) {
    if (element.multiple) {
      return Array.from(element.selectedOptions)
        .map((opt) => (opt.textContent ?? opt.value).trim())
        .filter(Boolean)
        .join(', ');
    }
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
  const valueNow = element.getAttribute('aria-valuenow');
  if (valueNow !== null) {
    return valueNow;
  }
  if (isContentEditableElement(element)) {
    return (element.textContent ?? '').replace(/\s+/g, ' ').trim();
  }
  return null;
}

function readFieldName(element: Element): string {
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

function readContainerName(element: Element): string {
  return element.getAttribute('aria-label')?.trim() || element.getAttribute('title')?.trim() || '';
}

export function computeAccessibleName(element: Element, role = computeRole(element)): string {
  if (FIELD_ROLES.has(role)) return readFieldName(element);
  return CONTAINER_ROLES.has(role) ? readContainerName(element) : readElementLabel(element);
}

const MAX_SELECT_OPTIONS = 10;
const MAX_SELECT_OPTIONS_CHARS = 120;

function formatSelectOptions(select: HTMLSelectElement): string | null {
  const labels = Array.from(select.options)
    .map((opt) => (opt.textContent ?? opt.value).replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (labels.length === 0) return null;

  const shown: string[] = [];
  let charCount = 0;
  for (const label of labels) {
    if (shown.length >= MAX_SELECT_OPTIONS) break;
    const nextLen = charCount + (shown.length > 0 ? 3 : 0) + label.length;
    if (shown.length > 0 && nextLen > MAX_SELECT_OPTIONS_CHARS) break;
    shown.push(label);
    charCount = nextLen;
  }
  const remaining = labels.length - shown.length;
  const suffix = remaining > 0 ? ` | +${remaining} more` : '';
  return `options=[${shown.join(' | ')}${suffix}]`;
}

/**
 * One compact line for an element: `role "name" state… value="…"`.
 */
export function describeCompactElement(element: Element): string {
  const role = computeRole(element);
  const isField = FIELD_ROLES.has(role);
  const name = computeAccessibleName(element, role);
  const parts = [role];
  if (name) parts.push(quote(name));
  const states = collectStates(element);
  parts.push(...states);
  const title = element.getAttribute('title')?.replace(/\s+/g, ' ').trim();
  if (title && title !== name && (states.includes('disabled') || title.length > name.length)) {
    parts.push(`title=${quote(title)}`);
  }
  if (isField) {
    const value = readFieldValue(element);
    parts.push(value ? `value=${quote(value)}` : 'empty');
    if (element instanceof HTMLSelectElement) {
      const optionsText = formatSelectOptions(element);
      if (optionsText) parts.push(optionsText);
    }
    if (role === 'slider') {
      const min = element.getAttribute('aria-valuemin') ?? element.getAttribute('min');
      const max = element.getAttribute('aria-valuemax') ?? element.getAttribute('max');
      if (min !== null && max !== null) {
        parts.push(`(${min}..${max})`);
      }
    }
  }
  if (role === 'link') {
    const href = element.getAttribute('href');
    if (href && href.startsWith('/')) parts.push(`→${href}`);
  }
  return parts.join(' ');
}

function extractBlockInnerLines(blockLines: readonly string[]): string[] {
  if (blockLines.length <= 1) return [];
  const out: string[] = [];
  for (let i = 0; i < blockLines.length; i++) {
    let line = blockLines[i];
    if (i === 0) {
      const gt = line.indexOf('>');
      if (gt === -1) continue;
      line = line.slice(gt + 1);
    }
    if (i === blockLines.length - 1) {
      line = line.replace(/\/>\s*$/, '');
    }
    const trimmed = line.replace(/\s+/g, ' ').trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

function extractTableRowSummaries(element: Element): string[] {
  const table =
    element.tagName === 'TABLE' ? element : element.querySelector('table');
  if (!table) return [];
  const rows: string[] = [];
  for (const tr of Array.from(table.querySelectorAll('tr'))) {
    if (tr.getAttribute('aria-hidden') === 'true') continue;
    const cells = Array.from(tr.children)
      .filter((cell) => cell.tagName === 'TH' || cell.tagName === 'TD')
      .map((cell) => (cell.textContent ?? '').replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    if (cells.length > 0) {
      rows.push(cells.join(' | '));
    }
  }
  return rows;
}

function getVirtualizedTableAnnotation(element: Element): string | null {
  const table = element.tagName === 'TABLE' ? element : element.querySelector('table');
  const grid = table ?? (computeRole(element) === 'grid' ? element : null);
  if (!grid) return null;

  const info = inspectVirtualizedTableInfo(grid, element);
  if (!info.isVirtualized) return null;

  const hasLargerDeclaredCount = info.declaredRowCount > info.renderedDataRowCount;
  const total = hasLargerDeclaredCount ? ` of ${info.declaredRowCount}` : '';
  return `[virtualized table: ${info.renderedDataRowCount}${total} data rows currently rendered in DOM; off-screen rows are not in DOM; use query_table to filter/count all rows]`;
}

const DATA_CONTAINER_TAGS = new Set([
  'DIV',
  'TABLE',
  'TBODY',
  'SECTION',
  'MAIN',
  'UL',
  'OL',
  'ASIDE',
]);

function formatContainerDataLines(
  element: Element,
  blockLines: readonly string[],
  indent: string,
  full: boolean,
): string[] {
  const role = computeRole(element);
  if (!DATA_CONTAINER_TAGS.has(element.tagName) && !CONTAINER_ROLES.has(role)) {
    return [];
  }
  const tableRows = extractTableRowSummaries(element);
  const dataLines = tableRows.length > 0 ? tableRows : extractBlockInnerLines(blockLines);
  const childIndent = `${indent}\t`;
  const annotation = getVirtualizedTableAnnotation(element);
  const out: string[] = annotation ? [`${childIndent}${annotation}`] : [];
  if (dataLines.length < 2) return out;

  if (full) {
    return [...out, ...dataLines.map((line) => `${childIndent}${line}`)];
  }
  // In compact mode, show the shape (header + first sample row) so the agent knows what data exists.
  const previewCount = Math.min(2, dataLines.length);
  out.push(...dataLines.slice(0, previewCount).map((line) => `${childIndent}${line}`));
  const hidden = dataLines.length - previewCount;
  if (hidden > 0) {
    out.push(`${childIndent}… (+${hidden} more rows; ${COLLAPSED_PREVIEW_HINT})`);
  }
  return out;
}

function formatSnapshotContent(
  content: string,
  resolveElement: (index: number) => Element | null,
  full: boolean,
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
    if (element instanceof HTMLLabelElement) {
      const control = resolveLabelControl(element);
      if (control && computeAccessibleName(control)) {
        // The labelled field below carries the label text as its name; the label line is noise.
        i = end;
        continue;
      }
    }
    if (element) {
      const prefix = start[1];
      const indent = prefix.replace(/\*$/, '');
      out.push(`${prefix}[${start[2]}] ${describeCompactElement(element)}`);
      const extraLines = formatContainerDataLines(
        element,
        lines.slice(i, end + 1),
        indent,
        full,
      );
      if (extraLines.length > 0) {
        out.push(...extraLines);
      }
    } else {
      out.push(...lines.slice(i, end + 1));
    }
    i = end;
  }
  return out.join('\n');
}

/**
 * Rewrites page-controller's indexed HTML-ish lines into compact accessibility lines while keeping
 * indices, indentation (hierarchy), and a short data-shape preview for multi-row containers.
 */
export function compactSnapshotContent(
  content: string,
  resolveElement: (index: number) => Element | null,
): string {
  return formatSnapshotContent(content, resolveElement, false);
}

/**
 * Full-detail snapshot: keeps compact indexed controls while expanding all text/table rows inside
 * multi-row containers so the agent can inspect or filter every record on screen.
 */
export function fullSnapshotContent(
  content: string,
  resolveElement: (index: number) => Element | null,
): string {
  return formatSnapshotContent(content, resolveElement, true);
}
