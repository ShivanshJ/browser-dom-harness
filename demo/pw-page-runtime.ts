import {
  BrowserDomController,
  createBrowserToolReceiver,
  type BrowserToolRequest,
  type BrowserToolResponse,
} from '../src/index.js';

declare global {
  interface Window {
    __domHarnessExecute?: (req: BrowserToolRequest) => Promise<BrowserToolResponse>;
  }
}

function installPlaywrightPageRuntime(): void {
  if (typeof window === 'undefined' || typeof window.__domHarnessExecute === 'function') {
    return;
  }

  const controller = new BrowserDomController({
    navigate: (path: string) => {
      window.location.assign(path);
    },
  });

  window.__domHarnessExecute = (req: BrowserToolRequest): Promise<BrowserToolResponse> =>
    new Promise<BrowserToolResponse>((resolve) => {
      const receiver = createBrowserToolReceiver(controller, (res) => {
        resolve(res);
      });
      void receiver(req);
    });
}

installPlaywrightPageRuntime();
