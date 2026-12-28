import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build as viteBuild } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const LIVE_PROFILE_DIR = path.join(os.homedir(), '.browser-dom-harness-live-profile');

function normalizeUrl(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return null;
  let candidate = trimmed;
  if (/^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/|$)/i.test(candidate)) {
    candidate = `http://${candidate}`;
  } else if (
    !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate) ||
    /^[a-zA-Z0-9.-]+:\d+(?:\/|$)/.test(candidate)
  ) {
    candidate = `https://${candidate}`;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

async function bundlePageRuntime() {
  const output = await viteBuild({
    configFile: false,
    logLevel: 'silent',
    root: repoRoot,
    build: {
      write: false,
      minify: false,
      sourcemap: false,
      lib: {
        entry: path.resolve(repoRoot, 'demo/pw-page-runtime.ts'),
        name: 'DomHarnessPlaywrightRuntime',
        formats: ['iife'],
        fileName: () => 'pw-page-runtime.iife.js',
      },
      rollupOptions: {
        output: {
          inlineDynamicImports: true,
        },
      },
    },
  });

  const chunks = Array.isArray(output) ? output : [output];
  for (const item of chunks) {
    if ('output' in item) {
      for (const file of item.output) {
        if (file.type === 'chunk') {
          return file.code;
        }
      }
    }
  }
  throw new Error('Failed to bundle demo/pw-page-runtime.ts');
}

async function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, data) {
  res.statusCode = statusCode;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}

function clampViewport(width, height) {
  const w = Math.max(360, Math.min(1920, Math.round(Number(width) || 1100)));
  const h = Math.max(320, Math.min(1200, Math.round(Number(height) || 760)));
  return { width: w, height: h };
}

export function liveBrowserPlugin() {
  let runtimeBundlePromise = null;
  let context = null;
  let fallbackBrowser = null;
  let activePage = null;
  let cdpSession = null;
  let screencastRunning = false;
  let launchPromise = null;
  let viewport = { width: 1100, height: 760 };
  let lastFrame = null;
  let requestCounter = 0;

  /** @type {Set<import('node:http').ServerResponse>} */
  const sseClients = new Set();

  const broadcastEvent = (eventName, payload) => {
    const serialized = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(serialized);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  const getRuntimeBundle = () => {
    if (!runtimeBundlePromise) {
      runtimeBundlePromise = bundlePageRuntime();
    }
    return runtimeBundlePromise;
  };

  const broadcastStatus = async (loading = false) => {
    if (!activePage || activePage.isClosed()) {
      broadcastEvent('status', { connected: false, url: '', title: '', loading: false });
      return;
    }
    const url = activePage.url();
    let title = '';
    try {
      title = await activePage.title();
    } catch {
      // Mid-navigation.
    }
    broadcastEvent('status', { connected: true, url, title, loading });
  };

  const stopScreencast = async () => {
    screencastRunning = false;
    if (cdpSession) {
      const prev = cdpSession;
      cdpSession = null;
      await prev.send('Page.stopScreencast').catch(() => {});
      await prev.detach().catch(() => {});
    }
  };

  const startScreencastOnActivePage = async () => {
    if (!activePage || activePage.isClosed() || sseClients.size === 0) {
      return;
    }
    await stopScreencast();
    if (!context || !activePage || activePage.isClosed()) {
      return;
    }

    try {
      const session = await context.newCDPSession(activePage);
      cdpSession = session;
      screencastRunning = true;

      session.on('Page.screencastFrame', (params) => {
        if (cdpSession !== session) {
          return;
        }
        const frame = {
          data: params.data,
          width: params.metadata?.deviceWidth ?? viewport.width,
          height: params.metadata?.deviceHeight ?? viewport.height,
        };
        lastFrame = frame;
        broadcastEvent('frame', frame);
        void session
          .send('Page.screencastFrameAck', { sessionId: params.sessionId })
          .catch(() => {});
      });

      await session.send('Page.startScreencast', {
        format: 'jpeg',
        quality: 78,
        maxWidth: viewport.width,
        maxHeight: viewport.height,
        everyNthFrame: 1,
      });
    } catch {
      screencastRunning = false;
    }
  };

  const attachPageListeners = (page) => {
    page.on('framenavigated', (frame) => {
      if (page === activePage && frame === page.mainFrame()) {
        void broadcastStatus(false);
      }
    });
    page.on('load', () => {
      if (page === activePage) {
        void broadcastStatus(false);
      }
    });
    page.on('close', () => {
      if (page !== activePage || !context) return;
      const remaining = context.pages().filter((p) => !p.isClosed());
      if (remaining.length > 0) {
        activePage = remaining[remaining.length - 1];
        void startScreencastOnActivePage();
        void broadcastStatus(false);
      } else {
        activePage = null;
        void stopScreencast();
      }
    });
  };

  const ensureBrowser = async (requestedViewport) => {
    if (requestedViewport) {
      viewport = clampViewport(requestedViewport.width, requestedViewport.height);
    }

    if (context && activePage && !activePage.isClosed()) {
      return activePage;
    }

    if (launchPromise) {
      return launchPromise;
    }

    launchPromise = (async () => {
      const runtimeCode = await getRuntimeBundle();
      const launchOptions = {
        headless: true,
        viewport,
        bypassCSP: true,
        deviceScaleFactor: 1,
      };
      try {
        context = await chromium.launchPersistentContext(LIVE_PROFILE_DIR, {
          ...launchOptions,
          channel: 'chrome',
        });
      } catch {
        fallbackBrowser = await chromium.launch({
          headless: true,
          channel: 'chrome',
        });
        context = await fallbackBrowser.newContext({
          viewport,
          bypassCSP: true,
          deviceScaleFactor: 1,
        });
      }

      await context.addInitScript(runtimeCode);

      context.on('page', (newPage) => {
        attachPageListeners(newPage);
        activePage = newPage;
        void newPage.setViewportSize(viewport).catch(() => {});
        void startScreencastOnActivePage();
        void broadcastStatus(true);
      });

      const existing = context.pages().filter((p) => !p.isClosed());
      activePage = existing[0] ?? (await context.newPage());
      await activePage.setViewportSize(viewport).catch(() => {});
      attachPageListeners(activePage);

      if (sseClients.size > 0) {
        await startScreencastOnActivePage();
      }
      return activePage;
    })();

    try {
      return await launchPromise;
    } finally {
      launchPromise = null;
    }
  };

  const ensureRuntimeInstalled = async (page) => {
    const installed = await page.evaluate(() => typeof window.__domHarnessExecute === 'function');
    if (!installed) {
      const code = await getRuntimeBundle();
      await page.evaluate(code);
    }
  };

  const closeBrowser = async () => {
    await stopScreencast();
    lastFrame = null;
    if (context) {
      const prev = context;
      context = null;
      activePage = null;
      await prev.close().catch(() => {});
    }
    if (fallbackBrowser) {
      const prevBrowser = fallbackBrowser;
      fallbackBrowser = null;
      await prevBrowser.close().catch(() => {});
    }
  };

  const executeTool = async (name, args) => {
    const page = await ensureBrowser();

    if (name === 'navigate') {
      const rawPath = typeof args?.path === 'string' ? args.path.trim() : '';
      if (!rawPath) {
        return { ok: false, errorCode: 'INVALID_ARGS', error: 'navigate requires a non-empty path.' };
      }
      const resolved = new URL(rawPath, page.url() || 'https://example.com/').toString();
      await broadcastStatus(true);
      await page.goto(resolved, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await ensureRuntimeInstalled(page);
      await broadcastStatus(false);
      const snap = await page.evaluate(
        (req) => window.__domHarnessExecute(req),
        { requestId: `live-${++requestCounter}`, name: 'get_current_page', args: {} },
      );
      return {
        ok: true,
        result: { navigatedTo: page.url() },
        ...(snap?.result?.snapshot ? { snapshot: snap.result.snapshot } : {}),
      };
    }

    await ensureRuntimeInstalled(page);

    try {
      const response = await page.evaluate(
        (req) => window.__domHarnessExecute(req),
        { requestId: `live-${++requestCounter}`, name, args: args ?? {} },
      );
      return response.result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        message.includes('Execution context was destroyed') ||
        message.includes('Cannot find context') ||
        message.includes('Target closed')
      ) {
        const nextPage = await ensureBrowser();
        await nextPage.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => {});
        await ensureRuntimeInstalled(nextPage);
        await broadcastStatus(false);
        const snap = await nextPage.evaluate(
          (req) => window.__domHarnessExecute(req),
          { requestId: `live-${++requestCounter}`, name: 'get_current_page', args: {} },
        );
        return {
          ok: true,
          result: {
            op: typeof args?.op === 'string' ? args.op : name,
            message: `Action triggered navigation to ${nextPage.url()}`,
          },
          ...(snap?.result?.snapshot ? { snapshot: snap.result.snapshot } : {}),
        };
      }
      return {
        ok: false,
        errorCode: 'ACTION_FAILED',
        error: `Live browser tool error: ${message}`,
      };
    }
  };

  const handleInputEvent = async (body) => {
    if (!activePage || activePage.isClosed()) {
      return;
    }
    const type = body?.type;
    const x = Number(body?.x ?? 0);
    const y = Number(body?.y ?? 0);
    const button = body?.button === 'right' || body?.button === 'middle' ? body.button : 'left';

    switch (type) {
      case 'mousedown':
        await activePage.mouse.move(x, y);
        await activePage.mouse.down({ button });
        break;
      case 'mouseup':
        await activePage.mouse.move(x, y);
        await activePage.mouse.up({ button });
        break;
      case 'click':
        await activePage.mouse.click(x, y, {
          button,
          clickCount: Number(body?.clickCount) || 1,
        });
        break;
      case 'mousemove':
        await activePage.mouse.move(x, y);
        break;
      case 'wheel':
        await activePage.mouse.move(x, y);
        await activePage.mouse.wheel(Number(body?.deltaX ?? 0), Number(body?.deltaY ?? 0));
        break;
      case 'keydown': {
        const key = typeof body?.key === 'string' ? body.key : '';
        if (!key) break;
        const modifiers = [];
        if (body?.ctrlKey) modifiers.push('Control');
        if (body?.metaKey) modifiers.push('Meta');
        if (body?.altKey) modifiers.push('Alt');
        if (body?.shiftKey && key.length > 1) modifiers.push('Shift');

        if (modifiers.length > 0) {
          await activePage.keyboard.press(`${modifiers.join('+')}+${key}`);
        } else if (key.length === 1) {
          await activePage.keyboard.insertText(key);
        } else {
          await activePage.keyboard.press(key);
        }
        break;
      }
      case 'paste': {
        const text = typeof body?.text === 'string' ? body.text : '';
        if (text) {
          await activePage.keyboard.insertText(text);
        }
        break;
      }
      default:
        break;
    }
  };

  return {
    name: 'browser-dom-harness-live-browser',
    configureServer(server) {
      server.httpServer?.on('close', () => {
        void closeBrowser();
      });

      server.middlewares.use(async (req, res, next) => {
        const reqUrl = req.url ?? '';
        if (!reqUrl.startsWith('/__live/')) {
          next();
          return;
        }

        const pathname = new URL(reqUrl, 'http://localhost').pathname;

        if (pathname === '/__live/stream' && req.method === 'GET') {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
          });
          res.write(': connected\n\n');
          sseClients.add(res);

          if (lastFrame) {
            res.write(`event: frame\ndata: ${JSON.stringify(lastFrame)}\n\n`);
          }
          void broadcastStatus(false);

          if (activePage && !activePage.isClosed() && !screencastRunning) {
            void startScreencastOnActivePage();
          }

          const keepalive = setInterval(() => {
            try {
              res.write(': ping\n\n');
            } catch {
              clearInterval(keepalive);
            }
          }, 15_000);

          req.on('close', () => {
            clearInterval(keepalive);
            sseClients.delete(res);
            if (sseClients.size === 0) {
              void stopScreencast();
            }
          });
          return;
        }

        try {
          if (pathname === '/__live/open' && req.method === 'POST') {
            const body = await readJsonBody(req);
            const target = normalizeUrl(body.url);
            if (!target) {
              sendJson(res, 400, { error: 'Please enter a valid http:// or https:// URL.' });
              return;
            }
            const page = await ensureBrowser(
              body.width && body.height ? { width: body.width, height: body.height } : null,
            );
            await broadcastStatus(true);
            await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 30_000 });
            await ensureRuntimeInstalled(page);
            if (sseClients.size > 0 && !screencastRunning) {
              await startScreencastOnActivePage();
            }
            // Grab an immediate frame if screencast hasn't emitted one yet for this page.
            try {
              const buf = await page.screenshot({ type: 'jpeg', quality: 78 });
              const frame = {
                data: buf.toString('base64'),
                width: viewport.width,
                height: viewport.height,
              };
              lastFrame = frame;
              broadcastEvent('frame', frame);
            } catch {
              // Screencast will supply frames.
            }
            const title = await page.title().catch(() => '');
            await broadcastStatus(false);
            sendJson(res, 200, { connected: true, url: page.url(), title });
            return;
          }

          if (pathname === '/__live/reload' && req.method === 'POST') {
            if (!activePage || activePage.isClosed()) {
              sendJson(res, 400, { error: 'No active live page.' });
              return;
            }
            await broadcastStatus(true);
            await activePage.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 });
            await ensureRuntimeInstalled(activePage);
            const title = await activePage.title().catch(() => '');
            await broadcastStatus(false);
            sendJson(res, 200, { connected: true, url: activePage.url(), title });
            return;
          }

          if (pathname === '/__live/back' && req.method === 'POST') {
            if (activePage && !activePage.isClosed()) {
              await activePage.goBack({ waitUntil: 'domcontentloaded', timeout: 10_000 }).catch(() => {});
              await broadcastStatus(false);
            }
            sendJson(res, 200, { ok: true, url: activePage?.url() ?? '' });
            return;
          }

          if (pathname === '/__live/forward' && req.method === 'POST') {
            if (activePage && !activePage.isClosed()) {
              await activePage.goForward({ waitUntil: 'domcontentloaded', timeout: 10_000 }).catch(() => {});
              await broadcastStatus(false);
            }
            sendJson(res, 200, { ok: true, url: activePage?.url() ?? '' });
            return;
          }

          if (pathname === '/__live/resize' && req.method === 'POST') {
            const body = await readJsonBody(req);
            const next = clampViewport(body.width, body.height);
            if (next.width !== viewport.width || next.height !== viewport.height) {
              viewport = next;
              if (activePage && !activePage.isClosed()) {
                await activePage.setViewportSize(viewport).catch(() => {});
                if (sseClients.size > 0) {
                  await startScreencastOnActivePage();
                }
              }
            }
            sendJson(res, 200, { ok: true, ...viewport });
            return;
          }

          if (pathname === '/__live/input' && req.method === 'POST') {
            const body = await readJsonBody(req);
            await handleInputEvent(body);
            sendJson(res, 200, { ok: true });
            return;
          }

          if (pathname === '/__live/tool' && req.method === 'POST') {
            const body = await readJsonBody(req);
            const result = await executeTool(body.name, body.args);
            sendJson(res, 200, result);
            return;
          }

          if (pathname === '/__live/close' && req.method === 'POST') {
            await closeBrowser();
            sendJson(res, 200, { ok: true });
            return;
          }

          sendJson(res, 404, { error: `Unknown live browser route: ${pathname}` });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          sendJson(res, 500, { ok: false, errorCode: 'ACTION_FAILED', error: message });
        }
      });
    },
  };
}
