import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '../demo/markdown.js';

describe('demo markdown renderer', () => {
  it('renders headings, bold text, nested lists, inline code, and links cleanly', () => {
    const md = `Based on the provided data:

- Current revenue: **$1,284,390**
- Q2 revenue: **$341,600**

### Calculation Assumptions:
1. **Q2 to Q3 Growth**:
   - Q2 to Q3 revenue increased by **12%**.
   - Formula: \`127480 * 1.12\`

See [docs](https://example.com/docs) for details.`;

    const host = document.createElement('div');
    host.append(renderMarkdown(document, md));

    expect(host.querySelector('h4')?.textContent).toBe('Calculation Assumptions:');
    expect(host.querySelectorAll('strong').length).toBe(4);
    expect(host.querySelector('ol > li > ul > li')?.textContent).toContain('increased by 12%');
    expect(host.querySelector('code')?.textContent).toBe('127480 * 1.12');
    const link = host.querySelector('a') as HTMLAnchorElement | null;
    expect(link?.getAttribute('href')).toBe('https://example.com/docs');
    expect(link?.getAttribute('rel')).toContain('noopener');
  });

  it('neutralizes raw HTML and unsafe javascript: links', () => {
    const md = `Hello <script>alert(1)</script> and [click](javascript:alert(2))`;
    const host = document.createElement('div');
    host.append(renderMarkdown(document, md));

    expect(host.querySelector('script')).toBeNull();
    expect(host.querySelector('a')).toBeNull();
    expect(host.textContent).toContain('<script>alert(1)</script>');
  });
});
