/**
 * Lightweight, XSS-safe Markdown-to-DOM renderer for assistant replies in the demo playground.
 * Constructs DOM nodes directly (never parses raw HTML) and only permits http(s) links.
 */

const HEADING_PATTERN = /^(#{1,6})\s+(.+)$/;
const UNORDERED_ITEM_PATTERN = /^(\s*)[-*+]\s+(.+)$/;
const ORDERED_ITEM_PATTERN = /^(\s*)\d+[.)]\s+(.+)$/;
const FENCE_PATTERN = /^```/;
const INLINE_TOKEN_PATTERN =
  /(`[^`\n]+`|\*\*[^*\n]+?\*\*|\*[^*\n]+?\*|\[[^\]\n]+\]\((https?:\/\/[^\s)]+)\))/g;

// ---------------------------------------------------------------------------
// Public entrypoint
// ---------------------------------------------------------------------------

export function renderMarkdown(doc: Document, markdown: string): DocumentFragment {
  const fragment = doc.createDocumentFragment();
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }

    if (FENCE_PATTERN.test(line.trim())) {
      const { node, nextIndex } = parseCodeBlock(doc, lines, i);
      fragment.append(node);
      i = nextIndex;
      continue;
    }

    const headingMatch = HEADING_PATTERN.exec(line.trim());
    if (headingMatch) {
      const level = headingMatch[1].length <= 2 ? 'h3' : 'h4';
      const heading = doc.createElement(level);
      appendInlineNodes(doc, heading, headingMatch[2].trim());
      fragment.append(heading);
      i += 1;
      continue;
    }

    if (UNORDERED_ITEM_PATTERN.test(line) || ORDERED_ITEM_PATTERN.test(line)) {
      const { node, nextIndex } = parseListBlock(doc, lines, i);
      fragment.append(node);
      i = nextIndex;
      continue;
    }

    const { node, nextIndex } = parseParagraph(doc, lines, i);
    fragment.append(node);
    i = nextIndex;
  }

  return fragment;
}

// ---------------------------------------------------------------------------
// Block parsers
// ---------------------------------------------------------------------------

function parseCodeBlock(
  doc: Document,
  lines: readonly string[],
  startIndex: number,
): { node: HTMLElement; nextIndex: number } {
  const bodyLines: string[] = [];
  let i = startIndex + 1;
  while (i < lines.length && !FENCE_PATTERN.test(lines[i].trim())) {
    bodyLines.push(lines[i]);
    i += 1;
  }
  const pre = doc.createElement('pre');
  const code = doc.createElement('code');
  code.textContent = bodyLines.join('\n');
  pre.append(code);
  return { node: pre, nextIndex: i < lines.length ? i + 1 : i };
}

function parseListBlock(
  doc: Document,
  lines: readonly string[],
  startIndex: number,
): { node: HTMLElement; nextIndex: number } {
  const firstItem = matchListItem(lines[startIndex])!;
  const rootList = doc.createElement(firstItem.ordered ? 'ol' : 'ul');
  const stack: Array<{ indent: number; list: HTMLElement; lastLi: HTMLElement | null }> = [
    { indent: firstItem.indent, list: rootList, lastLi: null },
  ];

  let i = startIndex;
  while (i < lines.length) {
    const raw = lines[i];
    if (!raw.trim()) {
      // Allow a single blank line inside a list if the next non-blank line continues the list.
      const nextNonBlank = findNextNonBlankIndex(lines, i + 1);
      if (nextNonBlank !== -1 && matchListItem(lines[nextNonBlank])) {
        i = nextNonBlank;
        continue;
      }
      break;
    }

    const item = matchListItem(raw);
    if (!item) break;

    while (stack.length > 1 && item.indent < stack[stack.length - 1].indent) {
      stack.pop();
    }

    const top = stack[stack.length - 1];
    if (item.indent > top.indent && top.lastLi) {
      const nested = doc.createElement(item.ordered ? 'ol' : 'ul');
      top.lastLi.append(nested);
      stack.push({ indent: item.indent, list: nested, lastLi: null });
    }

    const target = stack[stack.length - 1];
    const li = doc.createElement('li');
    appendInlineNodes(doc, li, item.content);
    target.list.append(li);
    target.lastLi = li;
    i += 1;
  }

  return { node: rootList, nextIndex: i };
}

function parseParagraph(
  doc: Document,
  lines: readonly string[],
  startIndex: number,
): { node: HTMLElement; nextIndex: number } {
  const paraLines: string[] = [];
  let i = startIndex;
  while (i < lines.length) {
    const line = lines[i];
    if (
      !line.trim() ||
      FENCE_PATTERN.test(line.trim()) ||
      HEADING_PATTERN.test(line.trim()) ||
      UNORDERED_ITEM_PATTERN.test(line) ||
      ORDERED_ITEM_PATTERN.test(line)
    ) {
      break;
    }
    paraLines.push(line.trim());
    i += 1;
  }

  const p = doc.createElement('p');
  paraLines.forEach((text, idx) => {
    if (idx > 0) p.append(doc.createElement('br'));
    appendInlineNodes(doc, p, text);
  });
  return { node: p, nextIndex: i };
}

// ---------------------------------------------------------------------------
// Inline parser & helpers
// ---------------------------------------------------------------------------

function appendInlineNodes(doc: Document, container: Node, text: string): void {
  INLINE_TOKEN_PATTERN.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = INLINE_TOKEN_PATTERN.exec(text)) !== null) {
    if (match.index > lastIndex) {
      container.appendChild(doc.createTextNode(text.slice(lastIndex, match.index)));
    }
    const token = match[0];
    if (token.startsWith('`')) {
      const code = doc.createElement('code');
      code.textContent = token.slice(1, -1);
      container.appendChild(code);
    } else if (token.startsWith('**')) {
      const strong = doc.createElement('strong');
      strong.textContent = token.slice(2, -2);
      container.appendChild(strong);
    } else if (token.startsWith('*')) {
      const em = doc.createElement('em');
      em.textContent = token.slice(1, -1);
      container.appendChild(em);
    } else if (token.startsWith('[') && match[2]) {
      const labelEnd = token.indexOf('](');
      const anchor = doc.createElement('a');
      anchor.href = match[2];
      anchor.textContent = token.slice(1, labelEnd);
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer';
      container.appendChild(anchor);
    } else {
      container.appendChild(doc.createTextNode(token));
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    container.appendChild(doc.createTextNode(text.slice(lastIndex)));
  }
}

function matchListItem(
  line: string,
): { indent: number; ordered: boolean; content: string } | null {
  const ul = UNORDERED_ITEM_PATTERN.exec(line);
  if (ul) {
    return { indent: ul[1].length, ordered: false, content: ul[2].trim() };
  }
  const ol = ORDERED_ITEM_PATTERN.exec(line);
  if (ol) {
    return { indent: ol[1].length, ordered: true, content: ol[2].trim() };
  }
  return null;
}

function findNextNonBlankIndex(lines: readonly string[], start: number): number {
  for (let i = start; i < lines.length; i += 1) {
    if (lines[i].trim()) return i;
  }
  return -1;
}
