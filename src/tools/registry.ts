import type {
  ApiActionHandler,
  PlanStep,
  ToolCall,
  ToolResult,
  ToolSchema,
  ToolTransport,
} from '../core/types.js';
import { filterSnapshotContent } from '../core/snapshot-filter.js';
import { executeApiAction } from './api-tool.js';
import { executeBrowserToolValidated } from './browser-tools.js';
import type { PlanManager } from './plan-tool.js';

export interface ToolRegistryOptions {
  apiHandlers?: Record<string, ApiActionHandler>;
  transport: ToolTransport;
  planManager: PlanManager;
}

export interface ToolRegistry {
  schemas: ToolSchema[];
  execute(call: ToolCall, signal?: AbortSignal): Promise<ToolResult>;
}

type ToolExecutor = (
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<ToolResult> | ToolResult;

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

/**
 * Kept terse on purpose: schemas are resent on every turn. Names and parameter names should
 * explain themselves, so descriptions only add what the model cannot infer.
 */
export const CORE_TOOL_SCHEMAS: readonly ToolSchema[] = [
  {
    name: 'get_current_page',
    description:
      'Compact snapshot of interactive controls with sample previews for multi-row tables/lists. Pass query to keep matching lines, or use get_full_page when you need all table rows/cell text.',
    parameters: obj({ query: { type: 'string' } }),
  },
  {
    name: 'get_full_page',
    description:
      'Full DOM snapshot expanding all visible table/list rows and cell text (use when compact previews hide data you need). Pass query to filter full text.',
    parameters: obj({ query: { type: 'string' } }),
  },
  {
    name: 'navigate',
    description: 'Go to an in-app route, e.g. "/account".',
    parameters: obj({ path: { type: 'string' } }, ['path']),
  },
  {
    name: 'dom_action',
    description: 'Act on the page. click/input/select/hover need index.',
    parameters: obj(
      {
        op: {
          type: 'string',
          enum: ['click', 'input', 'select', 'hover', 'scroll', 'press_key', 'wait'],
        },
        index: { type: 'integer' },
        value: {
          type: 'string',
          description: 'Text to type, option to select, or key/shortcut to press (e.g. "Enter", "Control+k", "Shift+Enter").',
        },
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        pages: { type: 'number' },
        ms: { type: 'number', description: 'Milliseconds to wait for op="wait" (max 3000).' },
      },
      ['op'],
    ),
  },
  {
    name: 'highlight',
    description: 'Point the user at an element with a tooltip.',
    parameters: obj({ index: { type: 'integer' }, message: { type: 'string' } }, ['index', 'message']),
  },
  {
    name: 'update_plan',
    description: 'Optional checklist for long multi-step tasks. Send the full list each time.',
    parameters: obj(
      {
        steps: {
          type: 'array',
          items: obj(
            {
              id: { type: 'string' },
              title: { type: 'string' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'blocked', 'skipped'] },
              note: { type: 'string' },
            },
            ['id', 'title', 'status'],
          ),
        },
      },
      ['steps'],
    ),
  },
];

function buildApiToolSchema(actionNames: string[]): ToolSchema {
  return {
    name: 'call_api',
    description: 'Run an app API action instead of clicking through the UI.',
    parameters: obj({ action: { type: 'string', enum: actionNames }, args: { type: 'object' } }, ['action']),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Pages at or below this line count are already tiny; filtering them risks dropping values and costs extra turns. */
const MIN_LINES_TO_FILTER = 40;
const INDEXED_ELEMENT_LINE = /^\s*\*?\[\d+\]/m;

/** Trims the snapshot to lines matching the query; the full page stays when short or nothing matches. */
function applyPageQuery(result: ToolResult, query: unknown): ToolResult {
  if (!result.ok || !result.snapshot || typeof query !== 'string' || !query.trim()) {
    return result;
  }
  const totalLines = result.snapshot.content.split('\n').length;
  if (totalLines <= MIN_LINES_TO_FILTER) {
    return {
      ...result,
      result: {
        ...(isPlainObject(result.result) ? result.result : {}),
        filter: {
          query,
          skipped: true,
          totalLines,
          note: 'Page is already short; full page returned.',
        },
      },
    };
  }
  const outcome = filterSnapshotContent(result.snapshot.content, query);
  const hasInteractive = outcome ? INDEXED_ELEMENT_LINE.test(outcome.content) : false;
  const filter = outcome
    ? {
        query,
        matchedLines: outcome.matched,
        keptLines: outcome.keptLines,
        totalLines: outcome.total,
        ...(!hasInteractive
          ? {
              note: 'No interactive controls matched this query; omit query or call get_full_page to inspect all controls.',
            }
          : {}),
      }
    : { query, matchedLines: 0, totalLines, note: 'Nothing matched; the full page is shown.' };
  return {
    ...result,
    result: { ...(isPlainObject(result.result) ? result.result : {}), filter },
    snapshot: outcome
      ? { ...result.snapshot, content: outcome.content }
      : result.snapshot,
  };
}

/**
 * Creates the tool registry with JSON schemas and safe runtime argument validation.
 * `call_api` is offered only when the host registered API handlers.
 */
export function createToolRegistry(options: ToolRegistryOptions): ToolRegistry {
  const apiHandlers = options.apiHandlers ?? {};
  const apiActionNames = Object.keys(apiHandlers);
  const schemas = [...CORE_TOOL_SCHEMAS];
  if (apiActionNames.length > 0) {
    schemas.push(buildApiToolSchema(apiActionNames));
  }

  const executors: Record<string, ToolExecutor> = {
    get_current_page: async (args, signal) =>
      applyPageQuery(
        await executeBrowserToolValidated(options.transport, 'get_current_page', args, signal),
        args.query,
      ),
    get_full_page: async (args, signal) =>
      applyPageQuery(
        await executeBrowserToolValidated(options.transport, 'get_full_page', args, signal),
        args.query,
      ),
    navigate: (args, signal) =>
      executeBrowserToolValidated(options.transport, 'navigate', args, signal),
    dom_action: (args, signal) =>
      executeBrowserToolValidated(options.transport, 'dom_action', args, signal),
    highlight: (args, signal) =>
      executeBrowserToolValidated(options.transport, 'highlight', args, signal),
    update_plan: (args) => options.planManager.setSteps(args.steps as PlanStep[]),
  };
  if (apiActionNames.length > 0) {
    executors.call_api = (args, signal) =>
      executeApiAction(
        apiHandlers,
        args.action as string,
        args.args as Record<string, unknown> | undefined,
        signal,
      );
  }

  return {
    schemas: schemas.map((schema) => ({ ...schema })),
    async execute(call: ToolCall, signal?: AbortSignal): Promise<ToolResult> {
      if (!Object.prototype.hasOwnProperty.call(executors, call.name)) {
        return {
          ok: false,
          errorCode: 'UNKNOWN_TOOL',
          error: `Unknown tool "${call.name}".`,
        };
      }

      const rawArgs = call.arguments === undefined ? {} : call.arguments;
      if (!isPlainObject(rawArgs)) {
        return {
          ok: false,
          errorCode: 'INVALID_ARGS',
          error: `Tool "${call.name}" arguments must be a JSON object.`,
        };
      }

      try {
        return await executors[call.name](rawArgs, signal);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          errorCode: 'ACTION_FAILED',
          error: `Tool "${call.name}" failed unexpectedly: ${message}`,
        };
      }
    },
  };
}
