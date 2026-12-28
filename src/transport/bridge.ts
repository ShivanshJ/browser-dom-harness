import type { BrowserDomController } from '../browser/dom-controller.js';
import type {
  BrowserToolName,
  DomActionInput,
  FilterViewInput,
  QueryTableInput,
  ToolResult,
  ToolTransport,
} from '../core/types.js';

const DEFAULT_REMOTE_TIMEOUT_MS = 30_000;

export interface BrowserToolRequest {
  requestId: string;
  name: BrowserToolName;
  args: Record<string, unknown>;
}

export interface BrowserToolResponse {
  requestId: string;
  result: ToolResult;
}

interface PendingRemoteCall {
  resolve: (result: ToolResult) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
  cleanupAbort: () => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function dispatchBrowserTool(
  controller: BrowserDomController,
  name: BrowserToolName,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ToolResult> {
  if (!isPlainObject(args)) {
    return {
      ok: false,
      errorCode: 'INVALID_ARGS',
      error: `Browser tool "${name}" arguments must be a JSON object.`,
    };
  }

  try {
    switch (name) {
      case 'get_current_page':
        return await controller.inspectDom();
      case 'get_full_page':
        return await controller.inspectDom({ full: true });
      case 'query_table':
        return await controller.queryTable(
          args as unknown as QueryTableInput,
          signal,
        );
      case 'filter_view':
        return await controller.filterView(args as unknown as FilterViewInput);
      case 'navigate':
        return await controller.navigate(args.path as string);
      case 'dom_action':
        return await controller.domAction(args as unknown as DomActionInput);
      case 'highlight':
        return await controller.highlight(
          args.index as number,
          args.message as string,
        );
      default:
        return {
          ok: false,
          errorCode: 'UNKNOWN_TOOL',
          error: `Unknown browser tool "${String(name)}".`,
        };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      errorCode: 'ACTION_FAILED',
      error: `Browser tool "${name}" failed: ${message}`,
    };
  }
}

/**
 * In-process ToolTransport forwarding browser tool calls directly to a BrowserDomController.
 */
export class LocalToolTransport implements ToolTransport {
  constructor(private readonly controller: BrowserDomController) {}

  async executeBrowserTool(
    name: BrowserToolName,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    if (signal?.aborted) {
      return {
        ok: false,
        errorCode: 'ACTION_FAILED',
        error: `Browser tool "${name}" was aborted.`,
      };
    }

    return dispatchBrowserTool(this.controller, name, args, signal);
  }
}

/**
 * Async RPC bridge allowing a server-side agent loop to invoke browser-side DOM tools over any message channel.
 */
export class RemoteToolBridge implements ToolTransport {
  private readonly pending = new Map<string, PendingRemoteCall>();
  private readonly timeoutMs: number;
  private nextSequence = 0;

  constructor(
    private readonly send: (req: BrowserToolRequest) => void,
    timeoutMs = DEFAULT_REMOTE_TIMEOUT_MS,
  ) {
    this.timeoutMs = timeoutMs;
  }

  executeBrowserTool(
    name: BrowserToolName,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    if (signal?.aborted) {
      return Promise.reject(new Error(`Browser tool "${name}" was aborted.`));
    }

    const requestId = this.createRequestId();

    return new Promise<ToolResult>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;

      const onAbort = () => {
        const entry = this.takePending(requestId);
        entry?.reject(new Error(`Browser tool "${name}" was aborted.`));
      };

      const cleanupAbort = () => {
        signal?.removeEventListener('abort', onAbort);
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      if (Number.isFinite(this.timeoutMs) && this.timeoutMs > 0) {
        timer = setTimeout(() => {
          const entry = this.takePending(requestId);
          entry?.reject(
            new Error(
              `Browser tool "${name}" timed out after ${this.timeoutMs}ms.`,
            ),
          );
        }, this.timeoutMs);
      }

      this.pending.set(requestId, {
        resolve,
        reject,
        timer,
        cleanupAbort,
      });

      try {
        this.send({ requestId, name, args });
      } catch (err) {
        const entry = this.takePending(requestId);
        const error =
          err instanceof Error ? err : new Error(String(err));
        entry?.reject(error);
      }
    });
  }

  resolveResponse(res: BrowserToolResponse): void {
    const entry = this.takePending(res.requestId);
    entry?.resolve(res.result);
  }

  rejectAll(reason: string): void {
    const ids = Array.from(this.pending.keys());
    for (const id of ids) {
      const entry = this.takePending(id);
      entry?.reject(new Error(reason));
    }
  }

  private takePending(requestId: string): PendingRemoteCall | null {
    const entry = this.pending.get(requestId);
    if (!entry) {
      return null;
    }
    this.pending.delete(requestId);
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
    }
    entry.cleanupAbort();
    return entry;
  }

  private createRequestId(): string {
    this.nextSequence += 1;
    if (
      typeof crypto !== 'undefined' &&
      typeof crypto.randomUUID === 'function'
    ) {
      return crypto.randomUUID();
    }
    return `req-${Date.now().toString(36)}-${this.nextSequence}`;
  }
}

/**
 * Creates a browser-side request handler that executes incoming BrowserToolRequests on a BrowserDomController.
 */
export function createBrowserToolReceiver(
  controller: BrowserDomController,
  sendResponse: (res: BrowserToolResponse) => void,
  options: { allowedTools?: BrowserToolName[] } = {},
): (req: BrowserToolRequest) => Promise<void> {
  return async (req: BrowserToolRequest): Promise<void> => {
    const result = options.allowedTools && !options.allowedTools.includes(req.name)
      ? {
          ok: false as const,
          errorCode: 'UNKNOWN_TOOL' as const,
          error: `Browser tool "${req.name}" is not enabled by this receiver.`,
        }
      : await dispatchBrowserTool(controller, req.name, req.args);
    sendResponse({
      requestId: req.requestId,
      result,
    });
  };
}
