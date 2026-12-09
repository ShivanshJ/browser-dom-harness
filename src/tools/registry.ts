import type {
  ApiActionHandler,
  AppMap,
  PlanStep,
  ToolCall,
  ToolResult,
  ToolSchema,
  ToolTransport,
} from '../core/types.js';
import { executeApiAction } from './api-tool.js';
import { executeBrowserToolValidated } from './browser-tools.js';
import { inspectPage, searchMap } from './map-tools.js';
import type { PlanManager } from './plan-tool.js';

export interface ToolRegistryOptions {
  appMap: AppMap;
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

const UNIFIED_TOOL_SCHEMAS: readonly ToolSchema[] = [
  {
    name: 'search_map',
    description:
      'Search pages, UI surfaces, elements, and API actions in the App Map. The map is a hint and may be stale. It never proves an element is on the page; only inspect_dom does.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search keyword.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          description: 'Maximum number of matches to return (default 10).',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'inspect_page',
    description:
      'Inspect a specific page from the App Map by exact path and resolve its API actions.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Exact page path (e.g. "/settings").',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'call_api',
    description:
      'Execute a registered application API action directly without navigating in the UI.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          description: 'Registered API action name.',
        },
        args: {
          type: 'object',
          description: 'Optional JSON object of arguments for the action.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'navigate',
    description: 'Navigate the browser page to an in-app route path.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Target route path (e.g. "/account").',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'inspect_dom',
    description:
      'Capture the current indexed DOM snapshot of interactive and disabled elements on the page.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'dom_action',
    description:
      'Perform a live DOM action (click, input, select, scroll, or press_key) using element indices from inspect_dom. The result has an `effect` field describing what changed on the target. Read it before deciding the next step.',
    parameters: {
      type: 'object',
      properties: {
        op: {
          type: 'string',
          enum: ['click', 'input', 'select', 'scroll', 'press_key'],
          description: 'DOM action operation.',
        },
        index: {
          type: 'integer',
          description:
            'Indexed target element from the LATEST snapshot (required for click, input, select). Indices change after every action.',
        },
        target: {
          type: 'string',
          description:
            'Visible text or label of the element at that index, copied from the snapshot (required for click, input, select). The action is rejected if it does not match.',
        },
        value: {
          type: 'string',
          description:
            'Text or key value (required for input, select, press_key).',
        },
        direction: {
          type: 'string',
          enum: ['up', 'down'],
          description: 'Scroll direction when op is "scroll".',
        },
        pages: {
          type: 'number',
          description: 'Number of viewport pages to scroll (default 1).',
        },
      },
      required: ['op'],
      additionalProperties: false,
    },
  },
  {
    name: 'highlight',
    description:
      'Spotlight an indexed DOM element with an explanatory tooltip overlay for the user.',
    parameters: {
      type: 'object',
      properties: {
        index: {
          type: 'integer',
          description: 'Indexed target element from the latest DOM snapshot.',
        },
        message: {
          type: 'string',
          description: 'Short user-facing message shown next to the highlighted element.',
        },
      },
      required: ['index', 'message'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_plan',
    description:
      'Create or update the ordered step checklist for tracking multi-step tasks.',
    parameters: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          description: 'Complete ordered list of plan steps.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              status: {
                type: 'string',
                enum: ['pending', 'in_progress', 'completed', 'blocked', 'skipped'],
              },
              note: { type: 'string' },
            },
            required: ['id', 'title', 'status'],
            additionalProperties: false,
          },
        },
      },
      required: ['steps'],
      additionalProperties: false,
    },
  },
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Creates the unified tool registry with JSON schemas and safe runtime argument validation.
 */
export function createToolRegistry(options: ToolRegistryOptions): ToolRegistry {
  const apiHandlers = options.apiHandlers ?? {};

  const executors: Record<string, ToolExecutor> = {
    search_map: (args) =>
      searchMap(
        options.appMap,
        args.query as string,
        args.limit === undefined ? undefined : (args.limit as number),
      ),
    inspect_page: (args) => inspectPage(options.appMap, args.path as string),
    call_api: (args, signal) =>
      executeApiAction(
        apiHandlers,
        args.action as string,
        args.args as Record<string, unknown> | undefined,
        signal,
      ),
    navigate: (args, signal) =>
      executeBrowserToolValidated(options.transport, 'navigate', args, signal),
    inspect_dom: (args, signal) =>
      executeBrowserToolValidated(options.transport, 'inspect_dom', args, signal),
    dom_action: (args, signal) =>
      executeBrowserToolValidated(options.transport, 'dom_action', args, signal),
    highlight: (args, signal) =>
      executeBrowserToolValidated(options.transport, 'highlight', args, signal),
    update_plan: (args) => options.planManager.setSteps(args.steps as PlanStep[]),
  };

  return {
    schemas: UNIFIED_TOOL_SCHEMAS.map((schema) => ({ ...schema })),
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
