import type {
  BrowserToolName,
  DomActionOp,
  ToolResult,
  ToolTransport,
} from '../core/types.js';

const VALID_DOM_OPS: ReadonlySet<DomActionOp> = new Set([
  'click',
  'right_click',
  'drag_and_drop',
  'input',
  'select',
  'hover',
  'scroll',
  'press_key',
  'wait',
]);

const TARGETED_DOM_OPS: ReadonlySet<DomActionOp> = new Set([
  'click',
  'right_click',
  'drag_and_drop',
  'input',
  'select',
  'hover',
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
      'dom_action requires "op" to be one of: click, right_click, drag_and_drop, input, select, hover, scroll, press_key, wait.',
    );
  }

  const op = args.op as DomActionOp;
  const isReplay = isPlainObject(args.locator);
  if (TARGETED_DOM_OPS.has(op) && !isReplay) {
    if (typeof args.index !== 'number' || !Number.isInteger(args.index)) {
      return invalidArgs(`dom_action "${op}" requires an integer "index" argument.`);
    }
  } else if (
    args.index !== undefined &&
    (typeof args.index !== 'number' || !Number.isInteger(args.index))
  ) {
    return invalidArgs(`dom_action "${op}" "index" must be an integer when provided.`);
  }

  if (op === 'drag_and_drop') {
    if (typeof args.targetIndex !== 'number' || !Number.isInteger(args.targetIndex)) {
      return invalidArgs('dom_action "drag_and_drop" requires an integer "targetIndex" argument.');
    }
  } else if (
    args.targetIndex !== undefined &&
    (typeof args.targetIndex !== 'number' || !Number.isInteger(args.targetIndex))
  ) {
    return invalidArgs(`dom_action "${op}" "targetIndex" must be an integer when provided.`);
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
      args.direction !== 'down' &&
      args.direction !== 'left' &&
      args.direction !== 'right'
    ) {
      return invalidArgs(
        'dom_action "scroll" "direction" must be "up", "down", "left", or "right".',
      );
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

  if (op === 'wait' && args.ms !== undefined) {
    if (typeof args.ms !== 'number' || !Number.isFinite(args.ms) || args.ms < 0) {
      return invalidArgs('dom_action "wait" "ms" must be a non-negative number.');
    }
  }

  return null;
}

function validateQueryTableArgs(args: Record<string, unknown>): ToolResult | null {
  if (
    args.index !== undefined &&
    (typeof args.index !== 'number' || !Number.isInteger(args.index))
  ) {
    return invalidArgs('query_table "index" must be an integer when provided.');
  }

  if (args.where !== undefined) {
    if (!isPlainObject(args.where)) {
      return invalidArgs('query_table "where" must be a plain object mapping column names to string values.');
    }
    for (const [key, value] of Object.entries(args.where)) {
      if (typeof value !== 'string') {
        return invalidArgs(`query_table "where.${key}" must be a string.`);
      }
    }
  }

  if (args.match !== undefined && args.match !== 'exact' && args.match !== 'contains') {
    return invalidArgs('query_table "match" must be "exact" or "contains".');
  }

  if (
    args.groupBy !== undefined &&
    (typeof args.groupBy !== 'string' || !args.groupBy.trim())
  ) {
    return invalidArgs('query_table "groupBy" must be a non-empty string when provided.');
  }

  if (
    args.limit !== undefined &&
    (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 0)
  ) {
    return invalidArgs('query_table "limit" must be a non-negative integer when provided.');
  }

  return null;
}

function validateFilterViewArgs(args: Record<string, unknown>): ToolResult | null {
  if (args.reset !== undefined && typeof args.reset !== 'boolean') {
    return invalidArgs('filter_view "reset" must be a boolean when provided.');
  }
  if (args.reset === true) return null;

  if (
    args.keepIndices !== undefined &&
    (!Array.isArray(args.keepIndices) ||
      !args.keepIndices.every((item) => typeof item === 'number' && Number.isInteger(item)))
  ) {
    return invalidArgs('filter_view "keepIndices" must be an array of integers.');
  }
  if (
    args.keepTexts !== undefined &&
    (!Array.isArray(args.keepTexts) ||
      !args.keepTexts.every((item) => typeof item === 'string' && item.trim().length > 0))
  ) {
    return invalidArgs('filter_view "keepTexts" must be an array of non-empty strings.');
  }

  const hasTargets =
    (Array.isArray(args.keepIndices) && args.keepIndices.length > 0) ||
    (Array.isArray(args.keepTexts) && args.keepTexts.length > 0);
  return hasTargets
    ? null
    : invalidArgs('filter_view requires a non-empty "keepIndices" or "keepTexts" array, or reset=true.');
}

function validateBrowserToolArgs(
  name: BrowserToolName,
  args: Record<string, unknown>,
): ToolResult | null {
  switch (name) {
    case 'get_current_page':
    case 'get_full_page':
      if (args.query !== undefined && typeof args.query !== 'string') {
        return invalidArgs(`${name} "query" must be a string when provided.`);
      }
      return null;
    case 'query_table':
      return validateQueryTableArgs(args);
    case 'filter_view':
      return validateFilterViewArgs(args);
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
