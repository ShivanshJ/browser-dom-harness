import type { BrowserToolName, ToolResult, ToolTransport } from '../src/index.js';
import { normalizeTargetUrl } from './url-utils.js';

export { normalizeTargetUrl };

export interface LiveBrowserSessionOptions {
  onStatusChange?: (
    status: 'loading' | 'ready' | 'error',
    info: { url: string; title?: string; error?: string },
  ) => void;
}

export interface LiveBrowserSession {
  readonly transport: ToolTransport;
  getCurrentUrl(): string;
  load(targetUrl: string): Promise<void>;
  reload(): Promise<void>;
  dispose(): void;
}

class LiveBrowserToolTransport implements ToolTransport {
  async executeBrowserTool(
    name: BrowserToolName,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    try {
      const res = await fetch('/__live/tool', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, args }),
        signal,
      });
      return (await res.json()) as ToolResult;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        errorCode: 'ACTION_FAILED',
        error: `Live browser error: ${message}`,
      };
    }
  }
}

export function mountLiveBrowser(
  container: HTMLElement,
  initialUrl: string,
  options?: LiveBrowserSessionOptions,
): LiveBrowserSession {
  const doc = container.ownerDocument;
  const win = doc.defaultView ?? window;

  let currentUrl = initialUrl;
  let frameWidth = 1100;
  let frameHeight = 760;
  let disposed = false;

  const shell = doc.createElement('div');
  shell.id = 'live-browser-viewer';
  shell.className = 'live-browser-viewer';

  const toolbar = doc.createElement('div');
  toolbar.className = 'live-browser-toolbar';
  toolbar.setAttribute('data-dom-harness-ignore', 'true');

  const backBtn = doc.createElement('button');
  backBtn.type = 'button';
  backBtn.className = 'live-nav-btn';
  backBtn.textContent = '←';
  backBtn.title = 'Back';
  backBtn.setAttribute('aria-label', 'Back');

  const forwardBtn = doc.createElement('button');
  forwardBtn.type = 'button';
  forwardBtn.className = 'live-nav-btn';
  forwardBtn.textContent = '→';
  forwardBtn.title = 'Forward';
  forwardBtn.setAttribute('aria-label', 'Forward');

  const reloadBtn = doc.createElement('button');
  reloadBtn.type = 'button';
  reloadBtn.className = 'live-nav-btn';
  reloadBtn.textContent = '↻';
  reloadBtn.title = 'Reload';
  reloadBtn.setAttribute('aria-label', 'Reload');

  const hint = doc.createElement('span');
  hint.className = 'live-browser-hint';
  hint.textContent = 'Live Chrome stream — click, scroll & type here, or ask the agent on the right';

  toolbar.append(backBtn, forwardBtn, reloadBtn, hint);

  const stage = doc.createElement('div');
  stage.className = 'live-browser-stage';
  stage.tabIndex = 0;
  stage.setAttribute('aria-label', 'Interactive live browser viewport');

  const img = doc.createElement('img');
  img.id = 'live-browser-screen';
  img.className = 'live-browser-screen';
  img.alt = 'Live browser viewport';
  img.draggable = false;

  const overlay = doc.createElement('div');
  overlay.className = 'live-browser-overlay';
  overlay.textContent = 'Starting headless Chrome…';

  stage.append(img, overlay);
  shell.append(toolbar, stage);
  container.replaceChildren(shell);

  const postInput = (payload: Record<string, unknown>) => {
    if (disposed) return;
    void fetch('/__live/input', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }).catch(() => {});
  };

  const toViewportPoint = (clientX: number, clientY: number): { x: number; y: number } | null => {
    const rect = img.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return null;
    }
    const x = Math.max(0, Math.min(frameWidth, ((clientX - rect.left) / rect.width) * frameWidth));
    const y = Math.max(0, Math.min(frameHeight, ((clientY - rect.top) / rect.height) * frameHeight));
    return { x: Math.round(x), y: Math.round(y) };
  };

  const mapButton = (btn: number): 'left' | 'middle' | 'right' => {
    if (btn === 2) return 'right';
    if (btn === 1) return 'middle';
    return 'left';
  };

  img.addEventListener('mousedown', (event) => {
    event.preventDefault();
    stage.focus();
    const pt = toViewportPoint(event.clientX, event.clientY);
    if (!pt) return;
    postInput({ type: 'mousedown', x: pt.x, y: pt.y, button: mapButton(event.button) });
  });

  img.addEventListener('mouseup', (event) => {
    event.preventDefault();
    const pt = toViewportPoint(event.clientX, event.clientY);
    if (!pt) return;
    postInput({ type: 'mouseup', x: pt.x, y: pt.y, button: mapButton(event.button) });
  });

  img.addEventListener('contextmenu', (event) => {
    event.preventDefault();
  });

  let lastMoveSent = 0;
  img.addEventListener('mousemove', (event) => {
    const now = Date.now();
    if (now - lastMoveSent < 60) return;
    lastMoveSent = now;
    const pt = toViewportPoint(event.clientX, event.clientY);
    if (!pt) return;
    postInput({ type: 'mousemove', x: pt.x, y: pt.y });
  });

  let pendingWheelX = 0;
  let pendingWheelY = 0;
  let wheelTimer: ReturnType<typeof setTimeout> | null = null;
  let lastWheelPt: { x: number; y: number } = { x: 100, y: 100 };

  stage.addEventListener(
    'wheel',
    (event) => {
      event.preventDefault();
      const pt = toViewportPoint(event.clientX, event.clientY);
      if (pt) {
        lastWheelPt = pt;
      }
      pendingWheelX += event.deltaX;
      pendingWheelY += event.deltaY;
      if (!wheelTimer) {
        wheelTimer = setTimeout(() => {
          const dx = pendingWheelX;
          const dy = pendingWheelY;
          pendingWheelX = 0;
          pendingWheelY = 0;
          wheelTimer = null;
          postInput({ type: 'wheel', x: lastWheelPt.x, y: lastWheelPt.y, deltaX: dx, deltaY: dy });
        }, 45);
      }
    },
    { passive: false },
  );

  stage.addEventListener('keydown', (event) => {
    // Allow browser Cmd/Ctrl+V paste to flow through the paste event instead.
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'v') {
      return;
    }
    if (event.key === 'Meta' || event.key === 'Control' || event.key === 'Alt' || event.key === 'Shift') {
      return;
    }
    event.preventDefault();
    postInput({
      type: 'keydown',
      key: event.key,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      altKey: event.altKey,
      shiftKey: event.shiftKey,
    });
  });

  stage.addEventListener('paste', (event) => {
    const text = event.clipboardData?.getData('text/plain');
    if (text) {
      event.preventDefault();
      postInput({ type: 'paste', text });
    }
  });

  backBtn.addEventListener('click', () => {
    void fetch('/__live/back', { method: 'POST' }).catch(() => {});
  });
  forwardBtn.addEventListener('click', () => {
    void fetch('/__live/forward', { method: 'POST' }).catch(() => {});
  });
  reloadBtn.addEventListener('click', () => {
    void reload();
  });

  let eventSource: EventSource | null = null;
  if (typeof win.EventSource === 'function') {
    eventSource = new win.EventSource('/__live/stream');
    eventSource.addEventListener('frame', (event) => {
      if (disposed) return;
      try {
        const parsed = JSON.parse((event as MessageEvent<string>).data) as {
          data: string;
          width: number;
          height: number;
        };
        if (parsed.width > 0 && parsed.height > 0) {
          frameWidth = parsed.width;
          frameHeight = parsed.height;
        }
        img.src = `data:image/jpeg;base64,${parsed.data}`;
        overlay.hidden = true;
      } catch {
        // Ignore malformed SSE frame.
      }
    });

    eventSource.addEventListener('status', (event) => {
      if (disposed) return;
      try {
        const parsed = JSON.parse((event as MessageEvent<string>).data) as {
          connected: boolean;
          url: string;
          title?: string;
          loading?: boolean;
        };
        if (parsed.url && parsed.url !== 'about:blank') {
          currentUrl = parsed.url;
          options?.onStatusChange?.(parsed.loading ? 'loading' : 'ready', {
            url: parsed.url,
            title: parsed.title,
          });
        }
      } catch {
        // Ignore malformed status event.
      }
    });
  }

  let resizeTimer: ReturnType<typeof setTimeout> | null = null;
  let resizeObserver: ResizeObserver | null = null;
  const measureStage = () => {
    const rect = stage.getBoundingClientRect();
    const width = Math.max(480, Math.round(rect.width || 1100));
    const height = Math.max(400, Math.round(rect.height || 760));
    return { width, height };
  };

  if (typeof win.ResizeObserver === 'function') {
    resizeObserver = new win.ResizeObserver(() => {
      if (disposed) return;
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        const { width, height } = measureStage();
        void fetch('/__live/resize', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ width, height }),
        }).catch(() => {});
      }, 250);
    });
    resizeObserver.observe(stage);
  }

  const load = async (targetUrl: string) => {
    currentUrl = targetUrl;
    overlay.textContent = `Loading ${targetUrl}…`;
    overlay.hidden = false;
    options?.onStatusChange?.('loading', { url: targetUrl });

    try {
      const { width, height } = measureStage();
      const res = await fetch('/__live/open', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: targetUrl, width, height }),
      });
      const payload = (await res.json()) as { url?: string; title?: string; error?: string };
      if (!res.ok) {
        const errMsg = payload.error || `Failed to open ${targetUrl} (HTTP ${res.status})`;
        overlay.textContent = errMsg;
        overlay.hidden = false;
        options?.onStatusChange?.('error', { url: targetUrl, error: errMsg });
        return;
      }
      if (payload.url) {
        currentUrl = payload.url;
      }
      overlay.hidden = true;
      options?.onStatusChange?.('ready', { url: currentUrl, title: payload.title });
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      overlay.textContent = `Could not reach live browser server: ${errMsg}`;
      overlay.hidden = false;
      options?.onStatusChange?.('error', { url: targetUrl, error: errMsg });
    }
  };

  const reload = async () => {
    options?.onStatusChange?.('loading', { url: currentUrl });
    try {
      const res = await fetch('/__live/reload', { method: 'POST' });
      const payload = (await res.json()) as { url?: string; title?: string };
      if (payload.url) {
        currentUrl = payload.url;
      }
      options?.onStatusChange?.('ready', { url: currentUrl, title: payload.title });
    } catch {
      options?.onStatusChange?.('error', { url: currentUrl, error: 'Reload failed.' });
    }
  };

  void load(initialUrl);

  return {
    transport: new LiveBrowserToolTransport(),
    getCurrentUrl: () => currentUrl,
    load,
    reload,
    dispose: () => {
      disposed = true;
      if (wheelTimer) clearTimeout(wheelTimer);
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeObserver?.disconnect();
      eventSource?.close();
      shell.remove();
      void fetch('/__live/close', { method: 'POST', keepalive: true }).catch(() => {});
    },
  };
}
