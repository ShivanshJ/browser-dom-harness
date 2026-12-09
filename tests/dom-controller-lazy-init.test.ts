import { afterEach, describe, expect, it, vi } from 'vitest';

const pageControllerSpies = vi.hoisted(() => ({
  constructed: 0,
  disposed: 0,
}));

vi.mock('@page-agent/page-controller', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@page-agent/page-controller')>();
  class CountingPageController extends actual.PageController {
    constructor(...args: ConstructorParameters<typeof actual.PageController>) {
      super(...args);
      pageControllerSpies.constructed += 1;
    }

    override dispose(): void {
      pageControllerSpies.disposed += 1;
      super.dispose();
    }
  }
  return { ...actual, PageController: CountingPageController };
});

const { BrowserDomController } = await import('../src/browser/dom-controller.js');

describe('BrowserDomController lazy PageController initialization', () => {
  afterEach(() => {
    pageControllerSpies.constructed = 0;
    pageControllerSpies.disposed = 0;
    document.body.innerHTML = '';
  });

  it('does not create a PageController in the constructor', () => {
    const controller = new BrowserDomController({ settleQuietMs: 0 });
    expect(pageControllerSpies.constructed).toBe(0);
    controller.dispose();
    expect(pageControllerSpies.disposed).toBe(0);
  });

  it('shares one PageController across concurrent first calls', async () => {
    document.body.innerHTML = '<button id="go">Go</button>';
    const controller = new BrowserDomController({ settleQuietMs: 0 });

    const results = await Promise.all([
      controller.inspectDom(),
      controller.inspectDom(),
      controller.domAction({ op: 'scroll', direction: 'down' }),
    ]);

    expect(results.map((result) => result.ok)).toEqual([true, true, true]);
    expect(pageControllerSpies.constructed).toBe(1);
    controller.dispose();
    expect(pageControllerSpies.disposed).toBe(1);
  });

  it('disposes a PageController whose initialization finishes after dispose()', async () => {
    const controller = new BrowserDomController({ settleQuietMs: 0 });

    const pending = controller.inspectDom();
    controller.dispose();
    const result = await pending;

    expect(result).toMatchObject({ ok: false, errorCode: 'ACTION_FAILED' });
    expect(pageControllerSpies.constructed).toBe(1);
    expect(pageControllerSpies.disposed).toBe(1);
  });
});
