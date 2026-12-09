const DEFAULT_IGNORE_ATTRIBUTE = 'data-dom-harness-ignore';
const DEFAULT_HIGHLIGHT_DURATION_MS = 5000;
const OVERLAY_Z_INDEX = '2147483647';
const SPOTLIGHT_PADDING_PX = 4;
const TOOLTIP_GAP_PX = 8;
const VIEWPORT_MARGIN_PX = 8;

export interface NavigatorControllerOptions {
  ignoreAttribute?: string;
  defaultDurationMs?: number;
}

/**
 * Renders a non-intrusive spotlight box and tooltip overlay tagged for DOM exclusion.
 */
export class NavigatorController {
  private readonly ignoreAttribute: string;
  private readonly defaultDurationMs: number;
  private overlay: HTMLElement | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: NavigatorControllerOptions = {}) {
    this.ignoreAttribute = options.ignoreAttribute ?? DEFAULT_IGNORE_ATTRIBUTE;
    this.defaultDurationMs =
      options.defaultDurationMs ?? DEFAULT_HIGHLIGHT_DURATION_MS;
  }

  /**
   * Highlights a target element with a spotlight border and floating tooltip message.
   */
  highlight(
    element: HTMLElement,
    message: string,
    options?: { durationMs?: number },
  ): void {
    this.clear();

    const doc = element.ownerDocument;
    if (!doc?.body || !element.isConnected) {
      return;
    }

    try {
      element.scrollIntoView?.({ block: 'center', inline: 'nearest' });
    } catch {
      // Ignore scrollIntoView errors in partial DOM test environments.
    }

    const rect = element.getBoundingClientRect();
    const root = this.createIgnoredElement(doc, 'div');
    root.setAttribute('aria-hidden', 'true');
    root.setAttribute('data-dom-harness-navigator', 'true');
    Object.assign(root.style, {
      position: 'fixed',
      inset: '0',
      pointerEvents: 'none',
      zIndex: OVERLAY_Z_INDEX,
    });

    const spotlight = this.createIgnoredElement(doc, 'div');
    const top = Math.max(0, rect.top - SPOTLIGHT_PADDING_PX);
    const left = Math.max(0, rect.left - SPOTLIGHT_PADDING_PX);
    const width = Math.max(0, rect.width + SPOTLIGHT_PADDING_PX * 2);
    const height = Math.max(0, rect.height + SPOTLIGHT_PADDING_PX * 2);
    Object.assign(spotlight.style, {
      position: 'fixed',
      top: `${top}px`,
      left: `${left}px`,
      width: `${width}px`,
      height: `${height}px`,
      border: '2px solid #2563eb',
      borderRadius: '6px',
      boxShadow:
        '0 0 0 9999px rgba(15, 23, 42, 0.2), 0 0 0 4px rgba(37, 99, 235, 0.35)',
      pointerEvents: 'none',
      boxSizing: 'border-box',
    });

    const tooltip = this.createIgnoredElement(doc, 'div');
    const win = doc.defaultView;
    const viewportHeight = win?.innerHeight || 768;
    const placeAbove = rect.bottom + 56 > viewportHeight && rect.top > 56;
    const tooltipTop = placeAbove
      ? Math.max(VIEWPORT_MARGIN_PX, rect.top - 40 - TOOLTIP_GAP_PX)
      : rect.bottom + TOOLTIP_GAP_PX;
    const tooltipLeft = Math.max(VIEWPORT_MARGIN_PX, rect.left);

    Object.assign(tooltip.style, {
      position: 'fixed',
      top: `${tooltipTop}px`,
      left: `${tooltipLeft}px`,
      maxWidth: '280px',
      padding: '6px 10px',
      borderRadius: '6px',
      backgroundColor: '#0f172a',
      color: '#f8fafc',
      fontFamily: 'system-ui, -apple-system, sans-serif',
      fontSize: '12px',
      lineHeight: '1.4',
      boxShadow: '0 8px 20px rgba(15, 23, 42, 0.3)',
      pointerEvents: 'none',
    });
    tooltip.textContent = message;

    root.appendChild(spotlight);
    root.appendChild(tooltip);
    doc.body.appendChild(root);
    this.overlay = root;

    const durationMs = options?.durationMs ?? this.defaultDurationMs;
    if (Number.isFinite(durationMs) && durationMs > 0) {
      this.timer = setTimeout(() => {
        this.clear();
      }, durationMs);
    }
  }

  /**
   * Removes any active highlight overlay and cancels its auto-dismiss timer.
   */
  clear(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.overlay) {
      this.overlay.remove();
      this.overlay = null;
    }
  }

  /**
   * Releases overlay DOM nodes and timers.
   */
  dispose(): void {
    this.clear();
  }

  private createIgnoredElement(doc: Document, tagName: string): HTMLElement {
    const el = doc.createElement(tagName);
    el.setAttribute(this.ignoreAttribute, 'true');
    return el;
  }
}
