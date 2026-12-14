import { describe, expect, it } from 'vitest';
import { compactSnapshotContent, describeCompactElement, fullSnapshotContent } from '../src/browser/compact-snapshot.js';

function el(html: string): HTMLElement {
  document.body.innerHTML = html;
  return document.body.firstElementChild as HTMLElement;
}

describe('describeCompactElement', () => {
  it('uses role, accessible name, and state instead of attributes', () => {
    expect(describeCompactElement(el('<button role="radio" aria-checked="true" id="x" type="button">Dark</button>'))).toBe(
      'radio "Dark" checked',
    );
  });
  it('names fields from their label and shows value / required / empty', () => {
    document.body.innerHTML = '<label for="e">Email</label><input id="e" required>';
    expect(describeCompactElement(document.getElementById('e')!)).toBe('textbox "Email" required empty');
  });
  it('joins text across child nodes instead of gluing words', () => {
    expect(describeCompactElement(el('<button><span>Add</span><span>Rule</span></button>'))).toBe('button "Add Rule"');
  });
  it('names a clickable div by its text but a menu only by aria-label', () => {
    expect(describeCompactElement(el('<div>Add Rule</div>'))).toBe('div "Add Rule"');
    expect(describeCompactElement(el('<div role="menu"><button>A</button></div>'))).toBe('menu');
  });
});

describe('compactSnapshotContent', () => {
  it('rewrites multi-line entries, drops labels of listed fields, and keeps text and unresolved lines', () => {
    document.body.innerHTML = '<label id="l" for="n">Name</label><input id="n"><button id="b">Dark\nON</button>';
    const byIndex: Record<number, HTMLElement> = {
      1: document.getElementById('l')!,
      2: document.getElementById('n')!,
      3: document.getElementById('b')!,
    };
    const raw = 'Heading\n[1]<label >Name />\n\t[2]<input id=n />\n*[3]<button id=b>Dark\nON />\n[9]<a >Gone />';
    expect(compactSnapshotContent(raw, (i) => byIndex[i] ?? null)).toBe(
      'Heading\n\t[2] textbox "Name" empty\n*[3] button "Dark ON"\n[9]<a >Gone />',
    );
  });

  it('flags hidden height spacer rows in compact and full table snapshots', () => {
    const table = el('<div><table><thead><tr><th>Name</th></tr></thead><tbody><tr><td>Ada</td></tr><tr aria-hidden="true"><td style="height: 900px"></td></tr></tbody></table></div>');
    const raw = '[1]<div><table />';
    const resolver = (i: number) => (i === 1 ? table : null);
    const annotation = '[virtualized table: 1 data rows currently rendered in DOM; off-screen rows are not in DOM; use query_table to filter/count all rows]';
    expect(compactSnapshotContent(raw, resolver)).toContain(annotation);
    expect(fullSnapshotContent(raw, resolver)).toContain(annotation);
    expect(compactSnapshotContent(raw, resolver)).toContain('Name');
    expect(compactSnapshotContent(raw, resolver)).toContain('Ada');
  });

  it('uses aria-rowcount to flag partially rendered rows and excludes the header from the count', () => {
    const table = el('<table aria-rowcount="100"><thead><tr><th>Name</th></tr></thead><tbody><tr><td>Ada</td></tr><tr><td>Grace</td></tr></tbody></table>');
    const output = compactSnapshotContent('[1]<table />', (i) => (i === 1 ? table : null));
    expect(output).toContain('[virtualized table: 2 of 100 data rows currently rendered in DOM; off-screen rows are not in DOM; use query_table to filter/count all rows]');
  });

  it('does not flag an ordinary static table', () => {
    const table = el('<table><thead><tr><th>Name</th></tr></thead><tbody><tr><td>Ada</td></tr><tr><td>Grace</td></tr></tbody></table>');
    const output = fullSnapshotContent('[1]<table />', (i) => (i === 1 ? table : null));
    expect(output).not.toContain('virtualized table');
  });
});
