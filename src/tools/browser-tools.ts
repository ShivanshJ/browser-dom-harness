import type {
  BrowserToolName,
  DomActionOp,
  ToolResult,
  ToolTransport,
} from '../core/types.js';

const VALID_DOM_OPS: ReadonlySet<DomActionOp> = new Set([
  'click',
  'input',
  'select',
  'scroll',
  'press_key',
]);

const TARGETED_DOM_OPS: ReadonlySet<DomActionOp> = new Set([
  'click',
  'input',
  'select',
]);

const VALUE_REQUIRED_DOM_OPS: ReadonlySet<DomActionOp> = new Set([
  'input',
  'select',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalidArgs(error: string): ToolResult {
  return { ok: false, errorCode: 'INVALID_ARGS', error };
}

function validateDomActionArgs(args: Record<string, unknown>): ToolResult | null {
  if (typeof args.op !== 'string' || !VALID_DOM_OPS.has(args.op as DomActionOp)) {
    return invalidArgs(
      'dom_action requires "op" to be one of: click, input, select, scroll, press_key.',
    );
  }

  const op = args.op as DomActionOp;
  if (TARGETED_DOM_OPS.has(op)) {
    if (typeof args.index !== 'number' || !Number.isInteger(args.index)) {
      return invalidArgs(`dom_action "${op}" requires an integer "index" argument.`);
    }
  } else if (
    args.index !== undefined &&
    (typeof args.index !== 'number' || !Number.isInteger(args.index))
  ) {
    return invalidArgs(`dom_action "${op}" "index" must be an integer when provided.`);
  }

  if (
    TARGETED_DOM_OPS.has(op) &&
    (typeof args.target !== 'string' || !args.target.trim())
  ) {
    return invalidArgs(
      `dom_action "${op}" requires "target": the visible text or label of the element at that index, copied from the latest snapshot.`,
    );
  }

  if (VALUE_REQUIRED_DOM_OPS.has(op) && typeof args.value !== 'string') {
    return invalidArgs(`dom_action "${op}" requires a string "value" argument.`);
  }

  if (
    op === 'press_key' &&
    (typeof args.value !== 'string' || !args.value.trim())
  ) {
    return invalidArgs(
      'dom_action "press_key" requires a non-empty string "value" argument.',
    );
  }

  if (op === 'scroll') {
    if (
      args.direction !== undefined &&
      args.direction !== 'up' &&
      args.direction !== 'down'
    ) {
      return invalidArgs('dom_action "scroll" "direction" must be "up" or "down".');
    }
    if (
      args.pages !== undefined &&
      (typeof args.pages !== 'number' ||
        !Number.isFinite(args.pages) ||
        args.pages <= 0)
    ) {
      return invalidArgs('dom_action "scroll" "pages" must be a positive number.');
    }
  }

  return null;
}

function validateBrowserToolArgs(
  name: BrowserToolName,
  args: Record<string, unknown>,
): ToolResult | null {
  switch (name) {
    case 'inspect_dom':
      return null;
    case 'navigate':
      if (typeof args.path !== 'string' || !args.path.trim()) {
        return invalidArgs('navigate requires a non-empty string "path" argument.');
      }
      return null;
    case 'dom_action':
      return validateDomActionArgs(args);
    case 'highlight':
      if (typeof args.index !== 'number' || !Number.isInteger(args.index)) {
        return invalidArgs('highlight requires an integer "index" argument.');
      }
      if (typeof args.message !== 'string' || !args.message.trim()) {
        return invalidArgs(
          'highlight requires a non-empty string "message" argument.',
        );
      }
      return null;
    default:
      return {
        ok: false,
        errorCode: 'UNKNOWN_TOOL',
        error: `Unknown browser tool "${String(name)}".`,
      };
  }
}

/**
 * Validates browser tool arguments before forwarding to a ToolTransport and catches transport errors safely.
 */
export async function executeBrowserToolValidated(
  transport: ToolTransport,
  name: BrowserToolName,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ToolResult> {
  const normalizedArgs = args === undefined ? {} : args;
  if (!isPlainObject(normalizedArgs)) {
    return invalidArgs(`Tool "${name}" arguments must be a JSON object.`);
  }

  const validationError = validateBrowserToolArgs(name, normalizedArgs);
  if (validationError) {
    return validationError;
  }

  try {
    return await transport.executeBrowserTool(name, normalizedArgs, signal);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      errorCode: 'ACTION_FAILED',
      error: `Browser tool "${name}" failed: ${message}`,
    };
  }
}
