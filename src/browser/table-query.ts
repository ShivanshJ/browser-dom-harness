import type { QueryTableInput, QueryTableResult } from '../core/types.js';

export type { QueryTableInput, QueryTableResult };

const TABLE_SELECTOR = 'table, [role="table"], [role="grid"]';
const IGNORE_SELECTOR =
  '[data-dom-harness-ignore]:not([data-dom-harness-ignore="false"])';
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const DEFAULT_MAX_SCAN_MS = 4000;
const DEFAULT_MAX_SCROLL_STEPS = 600;
const FALLBACK_ROW_HEIGHT = 44;
const INFINITE_SCROLL_GROWTH_LIMIT = 3;
const BUSY_PARTIAL_REASON = 'Table is loading more data (aria-busy="true").';

export class InvalidTableQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidTableQueryError';
  }
}

export interface QueryTableOptions {
  targetElement?: Element | null;
  signal?: AbortSignal;
  maxScanMs?: number;
  maxScrollSteps?: number;
}

export interface VirtualizedTableInfo {
  renderedDataRowCount: number;
  declaredRowCount: number;
  hasSpacer: boolean;
  isVirtualized: boolean;
}

interface ColumnSpec {
  name: string;
  index: number;
}

interface ExtractedRow {
  key: string;
  cells: string[];
}

interface TablePassSnapshot {
  rows: ExtractedRow[];
  topSpacerHeight: number;
  totalSpacerHeight: number;
}

interface VirtualScanResult {
  rows: string[][];
  partial: boolean;
  partialReason?: string;
}

interface FilterAndGroupSpecs {
  whereSpecs: Array<{ col: ColumnSpec; value: string }>;
  groupBySpec: ColumnSpec | null;
}

interface FilteredRowsSummary {
  matchedRows: number;
  groups?: Record<string, number>;
  sample: Record<string, string>[];
}

// ---------------------------------------------------------------------------
// Public entrypoints
// ---------------------------------------------------------------------------

/**
 * Queries, filters, counts, and optionally groups rows from an HTML table or ARIA grid,
 * automatically scanning virtualized/scrollable tables while restoring the user's scroll position.
 */
export async function queryTableInDocument(
  doc: Document,
  input: QueryTableInput,
  options?: QueryTableOptions,
): Promise<QueryTableResult> {
  if (options?.signal?.aborted) {
    throw new Error('Table query was aborted.');
  }

  const table = resolveTargetTable(doc, options?.targetElement);
  let columns = extractColumns(table);

  // Fail fast on unknown column names before scanning a large virtualized table.
  let validatedSpecs =
    columns.length > 0 ? resolveFilterAndGroupSpecs(columns, input) : null;

  const initialPass = inspectTablePass(table, false);
  const scroller = findScrollContainer(table, doc);
  const virtualized = isTableVirtualized(table, scroller, initialPass.rows.length);

  let scan: VirtualScanResult;
  if (!virtualized || !scroller) {
    const busy = isBusy(table, scroller);
    scan = {
      rows: initialPass.rows.map((row) => row.cells),
      partial: busy,
      ...(busy ? { partialReason: BUSY_PARTIAL_REASON } : {}),
    };
  } else {
    scan = await scanVirtualizedTable(doc, table, scroller, options);
  }

  if (columns.length === 0) {
    columns = inferColumnsFromRows(
      scan.rows.map((cells, idx) => ({ key: String(idx), cells })),
    );
  }
  if (!validatedSpecs) {
    validatedSpecs = resolveFilterAndGroupSpecs(columns, input);
  }

  const { matchedRows, groups, sample } = filterAndGroupRows(
    scan.rows,
    columns,
    validatedSpecs,
    input,
  );

  return {
    columns: columns.map((col) => col.name),
    scannedRows: scan.rows.length,
    matchedRows,
    virtualized,
    partial: scan.partial,
    ...(scan.partialReason ? { partialReason: scan.partialReason } : {}),
    ...(groups ? { groups } : {}),
    sample,
  };
}

/**
 * Inspects a table or ARIA grid for virtualization signals (hidden height spacers or
 * `aria-rowcount` exceeding currently rendered data rows).
 */
export function inspectVirtualizedTableInfo(
  table: Element,
  container?: Element | null,
): VirtualizedTableInfo {
  const rows = getOwnedRows(table);
  const renderedDataRowCount = rows.filter(
    (row) => row.getAttribute('aria-hidden') !== 'true' && !isHeaderRow(table, row),
  ).length;
  const hasSpacer = rows.some(
    (row) => row.getAttribute('aria-hidden') === 'true' && getSpacerRowHeight(row, true) > 0,
  );
  const declaredRowCount = getDeclaredRowCount(table, container ?? null);
  const isVirtualized = hasSpacer || declaredRowCount > renderedDataRowCount;
  return { renderedDataRowCount, declaredRowCount, hasSpacer, isVirtualized };
}

// ---------------------------------------------------------------------------
// Mid-level pipeline helpers
// ---------------------------------------------------------------------------

async function scanVirtualizedTable(
  doc: Document,
  table: Element,
  scroller: HTMLElement,
  options?: QueryTableOptions,
): Promise<VirtualScanResult> {
  const signal = options?.signal;
  const maxScanMs = options?.maxScanMs ?? DEFAULT_MAX_SCAN_MS;
  const maxScrollSteps = options?.maxScrollSteps ?? DEFAULT_MAX_SCROLL_STEPS;
  const startTime = Date.now();
  const originalScrollTop = scroller.scrollTop;
  const seenRows = new Map<string, string[]>();

  let partial = false;
  let partialReason: string | undefined;

  try {
    if (await waitWhileBusy(doc, table, scroller, startTime, maxScanMs, signal)) {
      collectTablePass(table, scroller, seenRows);
      return {
        rows: Array.from(seenRows.values()),
        partial: true,
        partialReason: BUSY_PARTIAL_REASON,
      };
    }

    scroller.scrollTop = 0;
    dispatchScroll(scroller, doc);
    await Promise.resolve();

    let currentPass = collectTablePass(table, scroller, seenRows).pass;
    let estimatedRowHeight = measureFirstRowHeight(table);
    let peakTotalHeight = computeEstimatedTotalHeight(scroller, currentPass, estimatedRowHeight);
    let prevTopSpacer = currentPass.topSpacerHeight;
    let stepSize = computeStepSize(currentPass.rows.length, estimatedRowHeight);
    let currentScrollTop = 0;
    let steps = 0;
    let heightGrowthCount = 0;
    let stalledSteps = 0;

    while (steps < maxScrollSteps) {
      if (signal?.aborted) {
        throw new Error('Table query was aborted.');
      }
      if (Date.now() - startTime >= maxScanMs) {
        partial = true;
        partialReason = `Scan timed out after ${maxScanMs}ms.`;
        break;
      }
      if (await waitWhileBusy(doc, table, scroller, startTime, maxScanMs, signal)) {
        partial = true;
        partialReason = BUSY_PARTIAL_REASON;
        break;
      }

      const totalHeight = computeEstimatedTotalHeight(scroller, currentPass, estimatedRowHeight);
      const growthTolerance = Math.max(estimatedRowHeight * 2, 100);
      if (totalHeight > peakTotalHeight + growthTolerance) {
        heightGrowthCount += 1;
        peakTotalHeight = totalHeight;
        if (heightGrowthCount >= INFINITE_SCROLL_GROWTH_LIMIT) {
          partial = true;
          partialReason =
            'Table height kept growing while scrolling (infinite scroll detected).';
          break;
        }
      }

      const maxScrollTop = computeMaxScrollTop(scroller, totalHeight);
      if (currentScrollTop >= maxScrollTop) {
        break;
      }

      const nextScrollTop = Math.min(maxScrollTop, currentScrollTop + stepSize);
      if (nextScrollTop <= currentScrollTop) {
        break;
      }

      const prevScrollTop = scroller.scrollTop;
      scroller.scrollTop = nextScrollTop;
      dispatchScroll(scroller, doc);
      await Promise.resolve();
      steps += 1;

      let { pass: nextPass, addedCount } = collectTablePass(table, scroller, seenRows);
      // Async/rAF virtualizers may defer DOM updates until the next animation frame.
      if (addedCount === 0 && nextPass.topSpacerHeight === prevTopSpacer) {
        await waitForNextFrame(doc);
        if (await waitWhileBusy(doc, table, scroller, startTime, maxScanMs, signal)) {
          partial = true;
          partialReason = BUSY_PARTIAL_REASON;
          break;
        }
        const retried = collectTablePass(table, scroller, seenRows);
        nextPass = retried.pass;
        addedCount = retried.addedCount;
      }
      currentPass = nextPass;

      const deltaTopSpacer = currentPass.topSpacerHeight - prevTopSpacer;
      const deltaScroll = nextScrollTop - currentScrollTop;
      if (
        addedCount >= 2 &&
        currentPass.rows.length > 0 &&
        addedCount < currentPass.rows.length
      ) {
        const measuredDelta = deltaTopSpacer > 0 ? deltaTopSpacer : deltaScroll;
        const inferredRowHeight = measuredDelta / addedCount;
        if (Number.isFinite(inferredRowHeight)) {
          estimatedRowHeight = Math.min(200, Math.max(12, inferredRowHeight));
          stepSize = computeStepSize(currentPass.rows.length, estimatedRowHeight);
        }
      }
      prevTopSpacer = currentPass.topSpacerHeight;

      if (scroller.scrollTop === prevScrollTop && addedCount === 0) {
        stalledSteps += 1;
        if (stalledSteps >= 2) {
          break;
        }
      } else {
        stalledSteps = 0;
      }

      currentScrollTop = nextScrollTop;
    }

    if (!partial && steps >= maxScrollSteps) {
      const finalTotalHeight = computeEstimatedTotalHeight(
        scroller,
        currentPass,
        estimatedRowHeight,
      );
      if (currentScrollTop < computeMaxScrollTop(scroller, finalTotalHeight)) {
        partial = true;
        partialReason = `Reached maximum scroll step limit (${maxScrollSteps}).`;
      }
    }
  } finally {
    scroller.scrollTop = originalScrollTop;
    dispatchScroll(scroller, doc);
  }

  return {
    rows: Array.from(seenRows.values()),
    partial,
    ...(partialReason ? { partialReason } : {}),
  };
}

function collectTablePass(
  table: Element,
  scroller: HTMLElement,
  seenRows: Map<string, string[]>,
): { pass: TablePassSnapshot; addedCount: number } {
  const pass = inspectTablePass(table, scroller.scrollHeight > 0);
  let addedCount = 0;
  for (const row of pass.rows) {
    if (!seenRows.has(row.key)) {
      seenRows.set(row.key, row.cells);
      addedCount += 1;
    }
  }
  return { pass, addedCount };
}

function filterAndGroupRows(
  collectedRows: readonly string[][],
  columns: readonly ColumnSpec[],
  specs: FilterAndGroupSpecs,
  input: QueryTableInput,
): FilteredRowsSummary {
  const { whereSpecs, groupBySpec } = specs;
  const matchMode = input.match ?? 'exact';
  const rawLimit = input.limit ?? DEFAULT_LIMIT;
  const limit = Math.min(MAX_LIMIT, Math.max(0, Math.trunc(rawLimit)));

  const groups: Record<string, number> | undefined = groupBySpec ? {} : undefined;
  const sample: Record<string, string>[] = [];
  let matchedRows = 0;

  for (const cells of collectedRows) {
    if (!rowMatchesWhere(cells, whereSpecs, matchMode)) {
      continue;
    }

    matchedRows += 1;

    if (groupBySpec && groups) {
      const groupKey = cells[groupBySpec.index] ?? '';
      groups[groupKey] = (groups[groupKey] ?? 0) + 1;
    }

    if (sample.length < limit) {
      const record: Record<string, string> = {};
      for (const col of columns) {
        record[col.name] = cells[col.index] ?? '';
      }
      sample.push(record);
    }
  }

  return {
    matchedRows,
    ...(groups ? { groups } : {}),
    sample,
  };
}

function rowMatchesWhere(
  cells: readonly string[],
  whereSpecs: readonly { col: ColumnSpec; value: string }[],
  matchMode: 'exact' | 'contains',
): boolean {
  for (const { col, value } of whereSpecs) {
    const cellValue = (cells[col.index] ?? '').toLowerCase();
    const matched = matchMode === 'contains' ? cellValue.includes(value) : cellValue === value;
    if (!matched) {
      return false;
    }
  }
  return true;
}

function resolveTargetTable(
  doc: Document,
  targetElement?: Element | null,
): Element {
  if (targetElement) {
    let found: Element | null = null;
    if (targetElement.matches(TABLE_SELECTOR)) {
      found = targetElement;
    } else {
      found =
        targetElement.querySelector(TABLE_SELECTOR) ??
        targetElement.closest(TABLE_SELECTOR);
    }
    if (!found) {
      throw new Error('No table or grid found for the specified target element.');
    }
    if (isIgnoredElement(found) || isHiddenElement(found)) {
      throw new Error('Target table or grid is hidden or ignored.');
    }
    return found;
  }

  const candidates = Array.from(doc.querySelectorAll(TABLE_SELECTOR)).filter(
    (el) => !isIgnoredElement(el) && !isHiddenElement(el),
  );
  if (candidates.length === 0) {
    throw new Error('No visible table or grid found on the page.');
  }

  let bestTable = candidates[0];
  let bestScore = -1;
  for (const candidate of candidates) {
    const scroller = findScrollContainer(candidate, doc);
    const info = inspectVirtualizedTableInfo(candidate, scroller);
    const virtualized = isTableVirtualized(candidate, scroller, info.renderedDataRowCount);
    const score =
      (virtualized ? 10_000 : 0) + Math.max(info.declaredRowCount, info.renderedDataRowCount);
    if (score > bestScore) {
      bestScore = score;
      bestTable = candidate;
    }
  }
  return bestTable;
}

function extractColumns(table: Element): ColumnSpec[] {
  let headerCells: Element[] = [];

  if (isHtmlTable(table)) {
    const theadRows = Array.from(table.querySelectorAll('thead tr')).filter(
      (tr) => tr.closest('table') === table,
    );
    const headerRow =
      theadRows.length > 0
        ? theadRows[theadRows.length - 1]
        : getOwnedRows(table).find((row) => isHeaderRow(table, row));
    if (headerRow) {
      headerCells = Array.from(headerRow.children).filter(
        (cell) => cell.tagName === 'TH' || cell.tagName === 'TD',
      );
    }
  } else {
    const headerRow = getOwnedRows(table).find((row) => isHeaderRow(table, row));
    if (headerRow) {
      headerCells = Array.from(
        headerRow.querySelectorAll('[role="columnheader"]'),
      );
    } else {
      headerCells = Array.from(
        table.querySelectorAll('[role="columnheader"]'),
      ).filter((cell) => cell.closest(TABLE_SELECTOR) === table);
    }
  }

  const seenNames = new Map<string, number>();
  const specs: ColumnSpec[] = [];
  let colIndex = 0;
  for (const headerCell of headerCells) {
    const span = getColSpan(headerCell);
    const rawName = normalizeText(headerCell.textContent);
    if (rawName) {
      const lower = rawName.toLowerCase();
      const count = (seenNames.get(lower) ?? 0) + 1;
      seenNames.set(lower, count);
      const name = count === 1 ? rawName : `${rawName} (${count})`;
      specs.push({ name, index: colIndex });
    }
    colIndex += span;
  }
  return specs;
}

function inspectTablePass(
  table: Element,
  allowLayoutRect: boolean,
): TablePassSnapshot {
  const htmlTable = isHtmlTable(table);
  const ownedRows = getOwnedRows(table);
  const rows: ExtractedRow[] = [];
  const passDuplicates = new Map<string, number>();
  let topSpacerHeight = 0;
  let totalSpacerHeight = 0;
  let seenDataRow = false;

  for (const row of ownedRows) {
    if (isHeaderRow(table, row)) {
      continue;
    }
    if (row.getAttribute('aria-hidden') === 'true') {
      const spacerHeight = getSpacerRowHeight(row, allowLayoutRect);
      totalSpacerHeight += spacerHeight;
      if (!seenDataRow) {
        topSpacerHeight += spacerHeight;
      }
      continue;
    }

    const cellElements = htmlTable
      ? Array.from(row.children).filter(
          (cell) => cell.tagName === 'TD' || cell.tagName === 'TH',
        )
      : Array.from(
          row.querySelectorAll(
            '[role="cell"], [role="gridcell"], [role="rowheader"]',
          ),
        ).filter((cell) => cell.closest('[role="row"]') === row);

    if (cellElements.length === 0) {
      continue;
    }
    seenDataRow = true;
    const cells: string[] = [];
    for (const cell of cellElements) {
      const text = normalizeText(cell.textContent);
      const span = getColSpan(cell);
      for (let s = 0; s < span; s++) {
        cells.push(text);
      }
    }
    const explicitId =
      row.getAttribute('data-id') ||
      row.getAttribute('data-row-id') ||
      row.getAttribute('aria-rowindex') ||
      row.id ||
      '';
    const joined = cells.join('\u001f');
    const occ = (passDuplicates.get(`${explicitId}\u001f${joined}`) ?? 0) + 1;
    passDuplicates.set(`${explicitId}\u001f${joined}`, occ);
    const key = explicitId
      ? `id:${explicitId}\u001f${joined}#${occ}`
      : `cells:${joined}#${occ}`;
    rows.push({ key, cells });
  }

  return { rows, topSpacerHeight, totalSpacerHeight };
}

function resolveFilterAndGroupSpecs(
  columns: readonly ColumnSpec[],
  input: QueryTableInput,
): FilterAndGroupSpecs {
  const whereSpecs: Array<{ col: ColumnSpec; value: string }> = [];
  if (input.where) {
    for (const [colName, expected] of Object.entries(input.where)) {
      whereSpecs.push({
        col: resolveColumnSpec(columns, colName),
        value: normalizeText(expected).toLowerCase(),
      });
    }
  }
  const groupBySpec = input.groupBy
    ? resolveColumnSpec(columns, input.groupBy)
    : null;
  return { whereSpecs, groupBySpec };
}

function resolveColumnSpec(
  columns: readonly ColumnSpec[],
  requestedName: string,
): ColumnSpec {
  const needle = requestedName.trim().toLowerCase();
  const found = columns.find((col) => col.name.toLowerCase() === needle);
  if (!found) {
    const available = columns.map((col) => col.name).join(', ');
    throw new InvalidTableQueryError(
      `Unknown column "${requestedName}". Available columns: ${available || '(none)'}.`,
    );
  }
  return found;
}

function inferColumnsFromRows(rows: readonly ExtractedRow[]): ColumnSpec[] {
  const maxCells = rows.reduce((max, row) => Math.max(max, row.cells.length), 0);
  const inferred: ColumnSpec[] = [];
  for (let i = 0; i < maxCells; i++) {
    inferred.push({ name: `Column ${i + 1}`, index: i });
  }
  return inferred;
}

// ---------------------------------------------------------------------------
// Low-level DOM, CSS, and scrolling helpers
// ---------------------------------------------------------------------------

function findScrollContainer(table: Element, doc: Document): HTMLElement | null {
  let current: Element | null = table;
  while (current && current !== doc.body && current !== doc.documentElement) {
    if (
      current instanceof HTMLElement &&
      (isScrollableOverflow(current) ||
        (current.clientHeight > 0 && current.scrollHeight > current.clientHeight + 1))
    ) {
      return current;
    }
    current = current.parentElement;
  }

  // Fallback for virtualized tables in synthetic DOMs where CSS rules/layout metrics are absent.
  const hasVirtualSignals =
    hasSpacerRow(table) || getDeclaredRowCount(table, table.parentElement) > 0;
  if (hasVirtualSignals) {
    const parent = table.parentElement;
    if (
      parent instanceof HTMLElement &&
      parent !== doc.body &&
      parent !== doc.documentElement
    ) {
      return parent;
    }
    if (table instanceof HTMLElement) {
      return table;
    }
  }

  return null;
}

function isTableVirtualized(
  table: Element,
  scroller: HTMLElement | null,
  renderedDataRowCount: number,
): boolean {
  if (hasSpacerRow(table)) {
    return true;
  }
  const declared = getDeclaredRowCount(table, scroller);
  if (declared > renderedDataRowCount) {
    return true;
  }
  if (
    scroller &&
    scroller.clientHeight > 0 &&
    scroller.scrollHeight > scroller.clientHeight * 1.5
  ) {
    return true;
  }
  return false;
}

function hasSpacerRow(table: Element): boolean {
  return getOwnedRows(table).some(
    (row) =>
      row.getAttribute('aria-hidden') === 'true' &&
      getSpacerRowHeight(row, true) > 0,
  );
}

function getDeclaredRowCount(table: Element, scroller: Element | null): number {
  const raw =
    table.getAttribute('aria-rowcount') ??
    scroller?.getAttribute('aria-rowcount') ??
    '';
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function getOwnedRows(table: Element): Element[] {
  if (isHtmlTable(table)) {
    const rows: Element[] = [];
    for (const child of Array.from(table.children)) {
      const tag = child.tagName;
      if (tag === 'TR') {
        rows.push(child);
      } else if (tag === 'THEAD' || tag === 'TBODY' || tag === 'TFOOT') {
        for (const tr of Array.from(child.children)) {
          if (tr.tagName === 'TR') {
            rows.push(tr);
          }
        }
      }
    }
    return rows;
  }
  return Array.from(table.querySelectorAll('[role="row"]')).filter(
    (row) => row.closest(TABLE_SELECTOR) === table,
  );
}

function isHeaderRow(table: Element, row: Element): boolean {
  if (isHtmlTable(table)) {
    if (row.parentElement?.tagName === 'THEAD') {
      return true;
    }
    const cells = Array.from(row.children).filter(
      (cell) => cell.tagName === 'TH' || cell.tagName === 'TD',
    );
    return cells.length > 0 && cells.every((cell) => cell.tagName === 'TH');
  }
  const hasColumnHeader = row.querySelector('[role="columnheader"]') !== null;
  const hasDataCell =
    row.querySelector('[role="cell"], [role="gridcell"]') !== null;
  return hasColumnHeader && !hasDataCell;
}

function getSpacerRowHeight(row: Element, allowLayoutRect: boolean): number {
  const inlineRowHeight = parseInlineHeightPx(row);
  if (inlineRowHeight > 0) {
    return inlineRowHeight;
  }
  const children = Array.from(row.children);
  for (const child of children) {
    if (child.tagName === 'TD' || child.tagName === 'TH') {
      const inlineHeight = parseInlineHeightPx(child);
      if (inlineHeight > 0) {
        return inlineHeight;
      }
    }
  }
  if (allowLayoutRect) {
    const rowRect = row.getBoundingClientRect?.().height ?? 0;
    if (rowRect > 0) {
      return rowRect;
    }
    for (const child of children) {
      if (child.tagName === 'TD' || child.tagName === 'TH') {
        const rectHeight = child.getBoundingClientRect?.().height ?? 0;
        if (rectHeight > 0) {
          return rectHeight;
        }
      }
    }
  }
  return 0;
}

function parseInlineHeightPx(element: Element): number {
  const styleAttr = element.getAttribute('style');
  if (styleAttr) {
    const match = /(?:^|;)\s*height\s*:\s*([0-9.]+)\s*px/i.exec(styleAttr);
    if (match) {
      const parsed = Number.parseFloat(match[1]);
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }
  return 0;
}

function isScrollableOverflow(element: Element): boolean {
  if (element instanceof HTMLElement) {
    const inlineY = element.style.overflowY || element.style.overflow;
    if (inlineY === 'auto' || inlineY === 'scroll') {
      return true;
    }
  }
  const win = element.ownerDocument?.defaultView;
  if (win && typeof win.getComputedStyle === 'function') {
    try {
      const overflowY = win.getComputedStyle(element).overflowY;
      if (overflowY === 'auto' || overflowY === 'scroll') {
        return true;
      }
    } catch {
      // Ignore computed style errors.
    }
  }
  return false;
}

function measureFirstRowHeight(table: Element): number {
  for (const row of getOwnedRows(table)) {
    if (row.getAttribute('aria-hidden') === 'true' || isHeaderRow(table, row)) {
      continue;
    }
    const rectHeight = row.getBoundingClientRect?.().height ?? 0;
    if (rectHeight > 0) {
      return rectHeight;
    }
    if (row instanceof HTMLElement && row.offsetHeight > 0) {
      return row.offsetHeight;
    }
    break;
  }
  return FALLBACK_ROW_HEIGHT;
}

function computeEstimatedTotalHeight(
  scroller: HTMLElement,
  pass: TablePassSnapshot,
  estimatedRowHeight: number,
): number {
  return Math.max(
    scroller.scrollHeight,
    pass.totalSpacerHeight + pass.rows.length * estimatedRowHeight,
  );
}

function computeMaxScrollTop(scroller: HTMLElement, totalHeight: number): number {
  return scroller.clientHeight > 0 && scroller.scrollHeight >= totalHeight
    ? Math.max(0, scroller.scrollHeight - scroller.clientHeight)
    : totalHeight;
}

function computeStepSize(renderedCount: number, estimatedRowHeight: number): number {
  const safeCount = Math.max(1, renderedCount);
  const overlap =
    safeCount <= 2 ? 1 : Math.min(safeCount - 1, Math.max(2, Math.floor(safeCount * 0.1)));
  const rowsPerStep = Math.max(1, safeCount - overlap);
  return Math.max(1, Math.floor(rowsPerStep * estimatedRowHeight));
}

function isBusy(table: Element, scroller: HTMLElement | null): boolean {
  return (
    table.getAttribute('aria-busy') === 'true' ||
    scroller?.getAttribute('aria-busy') === 'true'
  );
}

async function waitWhileBusy(
  doc: Document,
  table: Element,
  scroller: HTMLElement,
  startTime: number,
  maxScanMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!isBusy(table, scroller)) return false;
    if (signal?.aborted) throw new Error('Table query was aborted.');
    if (Date.now() - startTime >= maxScanMs) return true;
    await waitForNextFrame(doc);
  }
  return isBusy(table, scroller);
}

function waitForNextFrame(doc: Document): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => setTimeout(resolve, 0);
    const win = doc.defaultView;
    if (win && typeof win.requestAnimationFrame === 'function') {
      win.requestAnimationFrame(finish);
    } else {
      setTimeout(resolve, 16);
    }
  });
}

function dispatchScroll(scroller: HTMLElement, doc: Document): void {
  const EventCtor = doc.defaultView?.Event ?? globalThis.Event;
  scroller.dispatchEvent(new EventCtor('scroll'));
}

function isIgnoredElement(element: Element): boolean {
  try {
    return element.closest(IGNORE_SELECTOR) !== null;
  } catch {
    return false;
  }
}

function isHiddenElement(element: Element): boolean {
  if (
    element.getAttribute('aria-hidden') === 'true' ||
    element.closest('[hidden]') !== null
  ) {
    return true;
  }
  if (element instanceof HTMLElement) {
    if (
      element.style.display === 'none' ||
      element.style.visibility === 'hidden'
    ) {
      return true;
    }
  }
  const win = element.ownerDocument?.defaultView;
  if (win && typeof win.getComputedStyle === 'function') {
    try {
      const style = win.getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden') {
        return true;
      }
    } catch {
      // Ignore style resolution errors in synthetic DOMs.
    }
  }
  return false;
}

function isHtmlTable(element: Element): boolean {
  return element.tagName === 'TABLE';
}

function getColSpan(cell: Element): number {
  const parsed = Number.parseInt(cell.getAttribute('colspan') ?? '1', 10);
  return Number.isFinite(parsed) && parsed > 1 ? parsed : 1;
}

function normalizeText(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}
