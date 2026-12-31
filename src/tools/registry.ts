import type {
  ApiActionHandler,
  PlanStep,
  ToolCall,
  ToolResult,
  ToolSchema,
  ToolTransport,
} from '../core/types.js';
import { COLLAPSED_PREVIEW_HINT } from '../browser/compact-snapshot.js';
import { filterSnapshotContent } from '../core/snapshot-filter.js';
import { executeApiAction } from './api-tool.js';
import { executeBrowserToolValidated } from './browser-tools.js';
import type { PlanManager } from './plan-tool.js';

export interface ToolRegistryOptions {
  apiHandlers?: Record<string, ApiActionHandler>;
  /** Omit built-in tools by name. Unknown names are ignored. */
  disabledTools?: string[];
  /** App-defined tools exposed directly to the model. Names must not collide with built-ins. */
  customTools?: CustomTool[];
  transport: ToolTransport;
  planManager: PlanManager;
}

export interface CustomTool {
  schema: ToolSchema;
  execute: ToolExecutor;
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
      'Compact snapshot of interactive controls with sample previews for multi-row tables/lists. Pass query only on very large pages; do not re-call when you already have an up-to-date get_full_page snapshot.',
    parameters: obj({ query: { type: 'string' } }),
  },
  {
    name: 'get_full_page',
    description:
      'Full DOM snapshot expanding all visible table/list/card items and text. Omit query to see everything; avoid re-calling unless a page action changed the DOM.',
    parameters: obj({ query: { type: 'string' } }),
  },
  {
    name: 'query_table',
    description:
      'Read-only count/group/filter for HTML <table> or ARIA [role="grid"] elements only (not card grids). Supports string exact/contains matching only (no >/< numeric operators).',
    parameters: obj({
      index: { type: 'integer' },
      where: {
        type: 'object',
        additionalProperties: { type: 'string' },
      },
      match: { type: 'string', enum: ['exact', 'contains'] },
      groupBy: { type: 'string' },
      limit: { type: 'integer' },
    }),
  },
  {
    name: 'navigate',
    description: 'Go to an in-app route, e.g. "/account".',
    parameters: obj({ path: { type: 'string' } }, ['path']),
  },
  {
    name: 'dom_action',
    description: 'Act on the page. click/right_click/input/select/hover need index; drag_and_drop needs index and targetIndex.',
    parameters: obj(
      {
        op: {
          type: 'string',
          enum: ['click', 'right_click', 'drag_and_drop', 'input', 'select', 'hover', 'scroll', 'press_key', 'wait'],
        },
        index: { type: 'integer' },
        targetIndex: {
          type: 'integer',
          description: 'Destination element index for op="drag_and_drop".',
        },
        value: {
          type: 'string',
          description: 'Text to type, option to select (comma-separated for multi-select), or key/shortcut to press (e.g. "Enter", "Control+k", "Shift+Enter").',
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

/** Trims the snapshot to lines matching the query; keeps the full snapshot when short, empty, or when get_full_page drops all interactive controls. */
function applyPageQuery(result: ToolResult, query: unknown, isFullPage = false): ToolResult {
  if (!result.ok || !result.snapshot || typeof query !== 'string' || !query.trim()) {
    return result;
  }
  const totalLines = result.snapshot.content.split('\n').length;
  if (totalLines <= MIN_LINES_TO_FILTER) {
    const hasCollapsedPreview =
      !isFullPage && result.snapshot.content.includes(COLLAPSED_PREVIEW_HINT);
    return {
      ...result,
      result: {
        ...(isPlainObject(result.result) ? result.result : {}),
        filter: {
          query,
          skipped: true,
          totalLines,
          note: hasCollapsedPreview
            ? 'Compact snapshot is short (some containers are collapsed); call get_full_page without query to see all rows.'
            : 'Page is already short; full page returned.',
        },
      },
    };
  }
  const outcome = filterSnapshotContent(result.snapshot.content, query);
  const pageHasInteractive = INDEXED_ELEMENT_LINE.test(result.snapshot.content);
  const hasInteractive = outcome ? INDEXED_ELEMENT_LINE.test(outcome.content) : false;
  const droppedAllInteractiveOnFullPage =
    outcome !== null && isFullPage && pageHasInteractive && !hasInteractive;

  if (!outcome || droppedAllInteractiveOnFullPage) {
    const filter = droppedAllInteractiveOnFullPage
      ? {
          query,
          matchedLines: outcome.matched,
          totalLines,
          fallback: true,
          note: 'Snapshot text query matched no interactive controls; full page returned.',
        }
      : { query, matchedLines: 0, totalLines, note: 'Nothing matched; the full page is shown.' };
    return {
      ...result,
      result: { ...(isPlainObject(result.result) ? result.result : {}), filter },
      snapshot: result.snapshot,
    };
  }

  const filter = {
    query,
    matchedLines: outcome.matched,
    keptLines: outcome.keptLines,
    totalLines: outcome.total,
    ...(!hasInteractive && pageHasInteractive
      ? {
          note: 'No interactive controls matched this snapshot text query; omit query or call get_full_page without query to inspect all controls.',
        }
      : {}),
  };
  return {
    ...result,
    result: { ...(isPlainObject(result.result) ? result.result : {}), filter },
    snapshot: { ...result.snapshot, content: outcome.content },
  };
}

/**
 * Opt-in CustomTool for reversible client-side DOM filtering (`filter_view`).
 * Pass into `customTools: [createFilterViewTool(transport)]` when an app wants the agent
 * to visually hide non-matching cards, list items, or table rows.
 */
export function createFilterViewTool(transport: ToolTransport): CustomTool {
  return {
    schema: {
      name: 'filter_view',
      description:
        'Visually filter a repeating card grid, list, or table in the DOM so only matching items remain visible. Pass keepIndices (element indices) or keepTexts (unique item titles/snippets to keep), or reset=true to restore hidden items.',
      parameters: obj({
        keepIndices: {
          type: 'array',
          items: { type: 'integer' },
        },
        keepTexts: {
          type: 'array',
          items: { type: 'string' },
        },
        reset: { type: 'boolean' },
      }),
    },
    execute: (args, signal) =>
      executeBrowserToolValidated(transport, 'filter_view', args, signal),
  };
}

/**
 * Creates the tool registry with JSON schemas and safe runtime argument validation.
 * `call_api` is offered only when the host registered API handlers.
 */
export function createToolRegistry(options: ToolRegistryOptions): ToolRegistry {
  const apiHandlers = options.apiHandlers ?? {};
  const apiActionNames = Object.keys(apiHandlers);
  const disabledTools = new Set(options.disabledTools ?? []);
  const customTools = options.customTools ?? [];
  const schemas = CORE_TOOL_SCHEMAS.filter((schema) => !disabledTools.has(schema.name));
  if (apiActionNames.length > 0 && !disabledTools.has('call_api')) {
    schemas.push(buildApiToolSchema(apiActionNames));
  }

  const customNames = new Set<string>();
  const reservedNames = new Set([
    ...CORE_TOOL_SCHEMAS.map((schema) => schema.name),
    ...(apiActionNames.length > 0 ? ['call_api'] : []),
  ]);
  for (const tool of customTools) {
    const name = tool.schema.name;
    if (customNames.has(name) || reservedNames.has(name)) {
      throw new Error(`Custom tool name "${name}" is already registered.`);
    }
    customNames.add(name);
    if (!disabledTools.has(name)) schemas.push(tool.schema);
  }

  const executors: Record<string, ToolExecutor> = {
    get_current_page: async (args, signal) =>
      applyPageQuery(
        await executeBrowserToolValidated(options.transport, 'get_current_page', args, signal),
        args.query,
        false,
      ),
    get_full_page: async (args, signal) =>
      applyPageQuery(
        await executeBrowserToolValidated(options.transport, 'get_full_page', args, signal),
        args.query,
        true,
      ),
    query_table: (args, signal) =>
      executeBrowserToolValidated(options.transport, 'query_table', args, signal),
    navigate: (args, signal) =>
      executeBrowserToolValidated(options.transport, 'navigate', args, signal),
    dom_action: (args, signal) =>
      executeBrowserToolValidated(options.transport, 'dom_action', args, signal),
    highlight: (args, signal) =>
      executeBrowserToolValidated(options.transport, 'highlight', args, signal),
    update_plan: (args) => options.planManager.setSteps(args.steps as PlanStep[]),
  };
  if (apiActionNames.length > 0 && !disabledTools.has('call_api')) {
    executors.call_api = (args, signal) =>
      executeApiAction(
        apiHandlers,
        args.action as string,
        args.args as Record<string, unknown> | undefined,
        signal,
      );
  }
  for (const tool of customTools) {
    if (!disabledTools.has(tool.schema.name)) {
      executors[tool.schema.name] = tool.execute;
    }
  }
  for (const name of disabledTools) {
    delete executors[name];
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
