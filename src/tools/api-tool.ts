import type { ApiActionHandler, ToolResult } from '../core/types.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Executes a registered in-memory or backend API action handler with structured error reporting.
 */
export async function executeApiAction(
  handlers: Record<string, ApiActionHandler>,
  action: string,
  args?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ToolResult> {
  if (typeof action !== 'string' || !action.trim()) {
    return {
      ok: false,
      errorCode: 'INVALID_ARGS',
      error: 'call_api requires a non-empty string "action" name.',
    };
  }

  if (!Object.prototype.hasOwnProperty.call(handlers, action)) {
    return {
      ok: false,
      errorCode: 'UNKNOWN_TOOL',
      error: `Unknown API action "${action}".`,
    };
  }

  const handler = handlers[action];
  if (typeof handler !== 'function') {
    return {
      ok: false,
      errorCode: 'UNKNOWN_TOOL',
      error: `API action "${action}" is not callable.`,
    };
  }

  if (args !== undefined && !isPlainObject(args)) {
    return {
      ok: false,
      errorCode: 'INVALID_ARGS',
      error: 'call_api "args" must be a JSON object when provided.',
    };
  }

  try {
    const result = await handler(args ?? {}, signal);
    return { ok: true, result };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      errorCode: 'API_ERROR',
      error: `API action "${action}" failed: ${message}`,
    };
  }
}
