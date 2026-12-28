import type { FilterViewResult } from '../core/types.js';

export type { FilterViewResult };

export interface ViewFilterOptions {
  /** CSS selectors for ignored subtrees (defaults to `[data-dom-harness-ignore]`). */
  ignoreSelectors?: readonly string[];
}

interface ResolvedFilterGroup {
  items: Element[];
  kept: Set<Element>;
  label: 'table rows' | 'items';
}

const FILTERED_ATTR = 'data-dom-harness-filtered';
const PREV_DISPLAY_ATTR = 'data-dom-harness-prev-display';
const DEFAULT_IGNORE_SELECTORS = [
  '[data-dom-harness-ignore]:not([data-dom-harness-ignore="false"])',
];
const NON_CONTENT_TAGS = new Set([
  'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'LINK', 'META', 'HEAD', 'BR', 'HR',
]);
const SEMANTIC_ITEM_TAGS = new Set(['LI', 'ARTICLE', 'TR']);

// ---------------------------------------------------------------------------
// Public entrypoints
// ---------------------------------------------------------------------------

/**
 * Visually filters a repeating table, list, or card grid in the DOM so only items containing
 * `keptElements` remain visible. Resolves the target group before mutating visibility so
 * failed calls leave any prior filter intact.
 */
export function filterViewInDocument(
  doc: Document,
  keptElements: readonly Element[],
  options?: ViewFilterOptions,
): FilterViewResult {
  if (keptElements.length === 0) {
    throw new Error('filter_view requires at least one valid element to keep.');
  }

  const ignore = options?.ignoreSelectors?.length ? options.ignoreSelectors : DEFAULT_IGNORE_SELECTORS;
  const group =
    resolveTableRows(keptElements, ignore) ??
    resolveMultiElementGroup(keptElements, ignore) ??
    resolveSingleElementGroup(keptElements[0], ignore);

  if (!group) {
    throw new Error(
      'Could not find a repeating card grid, list, or table containing the specified items.',
    );
  }

  resetFilteredView(doc);
  let hiddenCount = 0;
  for (const item of group.items) {
    if (!group.kept.has(item)) {
      hideElement(item);
      hiddenCount += 1;
    }
  }

  const totalItems = group.items.length;
  const keptCount = totalItems - hiddenCount;
  return {
    keptCount,
    hiddenCount,
    totalItems,
    message: `Filtered view: showing ${keptCount} of ${totalItems} ${group.label} (${hiddenCount} hidden).`,
  };
}

/**
 * Restores all elements previously hidden by `filterViewInDocument` to their original display style.
 */
export function resetFilteredView(doc: Document): number {
  const hidden = Array.from(doc.querySelectorAll(`[${FILTERED_ATTR}="true"]`));
  for (const el of hidden) {
    const htmlEl = el as HTMLElement;
    if (htmlEl.style) {
      htmlEl.style.display = el.getAttribute(PREV_DISPLAY_ATTR) ?? '';
    }
    el.removeAttribute(FILTERED_ATTR);
    el.removeAttribute(PREV_DISPLAY_ATTR);
  }
  return hidden.length;
}

/**
 * Pure read: finds all deepest non-ignored DOM elements matching each text snippet
 * (case-insensitive). Works even on hidden items because `textContent` ignores `display: none`.
 */
export function findElementsByText(
  doc: Document,
  texts: readonly string[],
  options?: ViewFilterOptions,
): Element[] {
  const needles = texts.map(normalizeText).filter(Boolean);
  if (needles.length === 0) return [];

  const ignore = options?.ignoreSelectors?.length ? options.ignoreSelectors : DEFAULT_IGNORE_SELECTORS;
  const textByEl = new Map<Element, string>();
  for (const el of Array.from(doc.querySelectorAll('body *'))) {
    if (isContentChild(el, ignore)) {
      textByEl.set(el, normalizeText(el.textContent ?? ''));
    }
  }

  const matches: Element[] = [];
  const seen = new Set<Element>();
  for (const needle of needles) {
    for (const [el, text] of textByEl) {
      if (!text.includes(needle)) continue;
      const childMatches = Array.from(el.children).some((c) => textByEl.get(c)?.includes(needle));
      if (!childMatches && !seen.has(el)) {
        seen.add(el);
        matches.push(el);
      }
    }
  }
  return matches;
}

// ---------------------------------------------------------------------------
// Group resolution
// ---------------------------------------------------------------------------

function resolveTableRows(
  elements: readonly Element[],
  ignore: readonly string[],
): ResolvedFilterGroup | null {
  const rows = elements.map((el) => el.closest('tr, [role="row"]'));
  if (rows.some((r) => r === null)) return null;

  const kept = new Set(rows as Element[]);
  const table = rows[0]!.closest('table, [role="table"], [role="grid"]');
  if (!table || Array.from(kept).some((row) => !table.contains(row))) return null;

  const items = Array.from(table.querySelectorAll('tr, [role="row"]')).filter(
    (row) => !isIgnored(row, ignore) && !isHeaderRow(row),
  );
  return items.length >= 2 ? { items, kept, label: 'table rows' } : null;
}

function resolveMultiElementGroup(
  elements: readonly Element[],
  ignore: readonly string[],
): ResolvedFilterGroup | null {
  if (elements.length < 2) return null;

  const otherAncestorSets = elements.slice(1).map((el) => new Set(getAncestors(el)));
  for (const candidate of getAncestors(elements[0])) {
    if (!otherAncestorSets.every((set) => set.has(candidate))) continue;

    const kept = new Set(
      elements.map((el) => directChildContaining(candidate, el)).filter(Boolean) as Element[],
    );
    if (kept.size < 2) continue;

    const items = Array.from(candidate.children).filter((c) => isContentChild(c, ignore));
    if (items.length >= 2) return { items, kept, label: 'items' };
  }
  return null;
}

function resolveSingleElementGroup(
  element: Element,
  ignore: readonly string[],
): ResolvedFilterGroup | null {
  let item: Element | null = element;
  while (item) {
    const parent: Element | null = item.parentElement;
    if (!parent || parent.tagName === 'BODY' || parent.tagName === 'HTML') break;

    const current = item;
    const items = Array.from(parent.children).filter(
      (child) =>
        isContentChild(child, ignore) &&
        isMatchingSiblingItem(current, child) &&
        (child.textContent?.trim().length ?? 0) > 0,
    );
    if (items.length >= 2) return { items, kept: new Set([current]), label: 'items' };
    item = parent;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Low-level DOM helpers
// ---------------------------------------------------------------------------

function isMatchingSiblingItem(item: Element, candidate: Element): boolean {
  if (candidate === item) return true;
  if (candidate.tagName !== item.tagName) return false;
  if (
    SEMANTIC_ITEM_TAGS.has(item.tagName) ||
    item.getAttribute('role') === 'listitem' ||
    item.getAttribute('role') === 'row'
  ) {
    return true;
  }
  // For generic containers like <div>, require shared class names (or both classless)
  // so unrelated layout sections (e.g. .solo-banner next to .results-grid) never match.
  const itemClasses = Array.from(item.classList);
  if (itemClasses.length === 0 && candidate.classList.length === 0) return true;
  return itemClasses.some((cls) => candidate.classList.contains(cls));
}

function hideElement(el: Element): void {
  const htmlEl = el as HTMLElement;
  if (!htmlEl.style) return;
  if (!el.hasAttribute(FILTERED_ATTR)) {
    el.setAttribute(PREV_DISPLAY_ATTR, htmlEl.style.display ?? '');
  }
  el.setAttribute(FILTERED_ATTR, 'true');
  htmlEl.style.display = 'none';
}

function isIgnored(el: Element, ignore: readonly string[]): boolean {
  return ignore.some((selector) => {
    try {
      return el.matches(selector) || el.closest(selector) !== null;
    } catch {
      return false;
    }
  });
}

function isContentChild(el: Element, ignore: readonly string[]): boolean {
  return !NON_CONTENT_TAGS.has(el.tagName) && !isIgnored(el, ignore);
}

function isHeaderRow(row: Element): boolean {
  return row.closest('thead') !== null || row.querySelector('th, [role="columnheader"]') !== null;
}

function getAncestors(el: Element): Element[] {
  const chain: Element[] = [];
  for (let cur: Element | null = el; cur; cur = cur.parentElement) chain.push(cur);
  return chain;
}

function directChildContaining(container: Element, descendant: Element): Element | null {
  let cur: Element | null = descendant;
  while (cur && cur.parentElement !== container) cur = cur.parentElement;
  return cur?.parentElement === container ? cur : null;
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, ' ').trim().toLowerCase();
}
