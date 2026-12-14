import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BrowserDomController,
  LocalToolTransport,
  queryTableInDocument,
} from '../src/index.js';
import { demoApps } from '../demo/main.js';
import { installLayoutBoxMocks } from './helpers/layout.js';

describe('queryTableInDocument & query_table tool', () => {
  const disposables: Array<{ dispose(): void }> = [];

  beforeEach(() => {
    document.body.innerHTML = '';
    window.history.replaceState({}, '', '/');
    installLayoutBoxMocks();
  });

  afterEach(() => {
    while (disposables.length) {
      disposables.pop()?.dispose();
    }
    vi.restoreAllMocks();
  });

  it('filters, groups, limits, and validates columns on an ordinary static HTML table', async () => {
    document.body.innerHTML = `
      <table>
        <thead>
          <tr>
            <th><input type="checkbox" aria-label="Select all"></th>
            <th>Name</th>
            <th>Region</th>
            <th>Email</th>
          </tr>
        </thead>
        <tbody>
          <tr><td><input type="checkbox"></td><td>Ada Lovelace</td><td>EU</td><td>ada@acme.io</td></tr>
          <tr><td><input type="checkbox"></td><td>Grace Hopper</td><td>US</td><td>grace@globex.io</td></tr>
          <tr><td><input type="checkbox"></td><td>Alan Turing</td><td>EU</td><td>alan@acme.io</td></tr>
          <tr><td><input type="checkbox"></td><td>Margaret Hamilton</td><td>US</td><td>margaret@nasa.gov</td></tr>
        </tbody>
      </table>
    `;

    const exact = await queryTableInDocument(document, {
      where: { region: 'us' },
      limit: 1,
    });
    expect(exact).toEqual({
      columns: ['Name', 'Region', 'Email'],
      scannedRows: 4,
      matchedRows: 2,
      virtualized: false,
      partial: false,
      sample: [{ Name: 'Grace Hopper', Region: 'US', Email: 'grace@globex.io' }],
    });

    const contains = await queryTableInDocument(document, {
      where: { Email: 'acme.io' },
      match: 'contains',
      groupBy: 'Region',
    });
    expect(contains.matchedRows).toBe(2);
    expect(contains.groups).toEqual({ EU: 2 });
    expect(contains.sample).toHaveLength(2);

    await expect(
      queryTableInDocument(document, { where: { Country: 'US' } }),
    ).rejects.toThrow(/Unknown column "Country".*Name, Region, Email/);

    const controller = new BrowserDomController({ settleQuietMs: 0 });
    disposables.push(controller);
    const badWhere = await controller.queryTable({ where: { Country: 'US' } });
    expect(badWhere).toMatchObject({
      ok: false,
      errorCode: 'INVALID_ARGS',
    });
    const badGroupBy = await controller.queryTable({ groupBy: 'Country' });
    expect(badGroupBy).toMatchObject({
      ok: false,
      errorCode: 'INVALID_ARGS',
    });
  });

  it('scans all 10,000 rows of the virtualized ops-admin table, restores scrollTop, and supports groupBy', async () => {
    const host = document.createElement('main');
    document.body.append(host);
    const def = demoApps.find((a) => a.id === 'ops-admin')!;
    const app = def.mount(host, { doc: document, win: window, seed: 17 });
    disposables.push(app);

    const scroller = host.querySelector('.ops-table-wrap') as HTMLElement;
    scroller.scrollTop = 440;
    scroller.dispatchEvent(new Event('scroll'));

    const usResult = await queryTableInDocument(document, {
      where: { Region: 'US' },
      limit: 3,
    });

    expect(usResult.virtualized).toBe(true);
    expect(usResult.partial).toBe(false);
    expect(usResult.scannedRows).toBe(10000);
    expect(usResult.matchedRows).toBe(3334);
    expect(usResult.sample).toHaveLength(3);
    expect(usResult.sample.every((row) => row.Region === 'US')).toBe(true);
    expect(scroller.scrollTop).toBe(440);

    const controller = new BrowserDomController({
      navigate: (path) => app.navigate(path),
      settleQuietMs: 0,
    });
    disposables.push(controller);
    const transport = new LocalToolTransport(controller);

    const grouped = await transport.executeBrowserTool('query_table', {
      groupBy: 'Region',
      limit: 0,
    });
    expect(grouped.ok).toBe(true);
    if (!grouped.ok) return;
    const data = grouped.result as {
      scannedRows: number;
      matchedRows: number;
      partial: boolean;
      groups?: Record<string, number>;
      sample: Record<string, string>[];
    };
    expect(data.partial).toBe(false);
    expect(data.scannedRows).toBe(10000);
    expect(data.matchedRows).toBe(10000);
    expect(data.sample).toEqual([]);
    expect(data.groups).toEqual({ US: 3334, EU: 3333, APAC: 3333 });
    const sum = Object.values(data.groups ?? {}).reduce((a, b) => a + b, 0);
    expect(sum).toBe(10000);
    expect(scroller.scrollTop).toBe(440);
  });

  it('returns partial: true when aria-busy="true" is set on the table', async () => {
    document.body.innerHTML = `
      <div class="wrap" style="overflow-y: auto; height: 200px">
        <table aria-busy="true">
          <thead><tr><th>Name</th><th>Region</th></tr></thead>
          <tbody>
            <tr><td>Ada</td><td>EU</td></tr>
            <tr aria-hidden="true"><td style="height: 2000px"></td></tr>
          </tbody>
        </table>
      </div>
    `;

    const res = await queryTableInDocument(document, { where: { Region: 'EU' } });
    expect(res.virtualized).toBe(true);
    expect(res.partial).toBe(true);
    expect(res.partialReason).toMatch(/aria-busy/i);
    expect(res.scannedRows).toBe(1);
    expect(res.matchedRows).toBe(1);
  });

  it('returns partial: true when infinite scroll keeps growing scrollHeight', async () => {
    document.body.innerHTML = `
      <div class="infinite-wrap" style="overflow-y: auto; height: 200px">
        <table>
          <thead><tr><th>ID</th><th>Region</th></tr></thead>
          <tbody></tbody>
        </table>
      </div>
    `;

    const wrap = document.querySelector('.infinite-wrap') as HTMLElement;
    const tbody = wrap.querySelector('tbody')!;
    let totalRows = 50;

    const render = () => {
      const start = Math.floor(wrap.scrollTop / 44);
      const end = Math.min(totalRows, start + 10);
      tbody.innerHTML = '';
      if (start > 0) {
        const top = document.createElement('tr');
        top.setAttribute('aria-hidden', 'true');
        top.innerHTML = `<td colspan="2" style="height: ${start * 44}px"></td>`;
        tbody.append(top);
      }
      for (let i = start; i < end; i++) {
        const tr = document.createElement('tr');
        tr.dataset.id = String(i);
        tr.innerHTML = `<td>#${i}</td><td>US</td>`;
        tbody.append(tr);
      }
      if (end < totalRows) {
        const bottom = document.createElement('tr');
        bottom.setAttribute('aria-hidden', 'true');
        bottom.innerHTML = `<td colspan="2" style="height: ${(totalRows - end) * 44}px"></td>`;
        tbody.append(bottom);
      }
    };

    wrap.addEventListener('scroll', () => {
      if (wrap.scrollTop > 0) {
        totalRows += 25;
      }
      render();
    });
    render();

    const res = await queryTableInDocument(document, { where: { Region: 'US' } });
    expect(res.virtualized).toBe(true);
    expect(res.partial).toBe(true);
    expect(res.partialReason).toMatch(/infinite scroll/i);
    expect(wrap.scrollTop).toBe(0);
  });

  it('aligns columns correctly when headers use colspan', async () => {
    document.body.innerHTML = `
      <table>
        <thead>
          <tr><th colspan="2">Identity</th><th>Region</th></tr>
        </thead>
        <tbody>
          <tr><td>#1</td><td>Alice</td><td>US</td></tr>
          <tr><td>#2</td><td>Bob</td><td>EU</td></tr>
        </tbody>
      </table>
    `;
    const res = await queryTableInDocument(document, { where: { Region: 'US' } });
    expect(res.matchedRows).toBe(1);
    expect(res.sample[0].Region).toBe('US');
  });

  it('rejects hidden or data-dom-harness-ignore target tables', async () => {
    document.body.innerHTML = `
      <div data-dom-harness-ignore="true">
        <table id="ignored-table">
          <thead><tr><th>Name</th></tr></thead>
          <tbody><tr><td>Secret</td></tr></tbody>
        </table>
      </div>
    `;
    const ignored = document.getElementById('ignored-table');
    await expect(
      queryTableInDocument(document, {}, { targetElement: ignored }),
    ).rejects.toThrow(/hidden or ignored/i);
  });

  it('preserves legitimate duplicate rows without IDs and handles async rAF virtualizers', async () => {
    const wrap = document.createElement('div');
    wrap.style.height = '200px';
    wrap.style.overflow = 'auto';
    wrap.innerHTML = `
      <table>
        <thead><tr><th>Name</th><th>Region</th></tr></thead>
        <tbody></tbody>
      </table>
    `;
    document.body.append(wrap);
    const tbody = wrap.querySelector('tbody')!;
    const rowsData = [
      ['Alice', 'US'],
      ['Alice', 'US'],
      ['Bob', 'EU'],
      ['Carol', 'US'],
      ['Dave', 'APAC'],
      ['Eve', 'US'],
    ];

    const renderNow = () => {
      const start = Math.min(rowsData.length, Math.floor(wrap.scrollTop / 44));
      const end = Math.min(rowsData.length, start + 3);
      tbody.innerHTML = '';
      if (start > 0) {
        const top = document.createElement('tr');
        top.setAttribute('aria-hidden', 'true');
        top.innerHTML = `<td colspan="2" style="height: ${start * 44}px"></td>`;
        tbody.append(top);
      }
      for (let i = start; i < end; i++) {
        const tr = document.createElement('tr');
        tr.innerHTML = `<td>${rowsData[i][0]}</td><td>${rowsData[i][1]}</td>`;
        tbody.append(tr);
      }
      if (end < rowsData.length) {
        const bottom = document.createElement('tr');
        bottom.setAttribute('aria-hidden', 'true');
        bottom.innerHTML = `<td colspan="2" style="height: ${(rowsData.length - end) * 44}px"></td>`;
        tbody.append(bottom);
      }
    };

    wrap.addEventListener('scroll', () => {
      setTimeout(renderNow, 0);
    });
    renderNow();

    const res = await queryTableInDocument(document, { where: { Region: 'US' } });
    expect(res.virtualized).toBe(true);
    expect(res.partial).toBe(false);
    expect(res.scannedRows).toBe(6);
    expect(res.matchedRows).toBe(4);
  });
});
