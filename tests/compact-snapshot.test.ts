import { describe, expect, it } from 'vitest';
import { compactSnapshotContent, describeCompactElement } from '../src/browser/compact-snapshot.js';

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
});
