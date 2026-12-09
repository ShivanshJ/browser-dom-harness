import type {
  ChatMessage,
  LlmClient,
  LlmResponse,
  ToolCall,
  ToolSchema,
} from '../core/types.js';

export interface OpenAiClientConfig {
  baseURL: string;
  apiKey: string;
  model: string;
  fetchImpl?: typeof fetch;
  headers?: Record<string, string>;
}

interface OpenAiWireToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

interface OpenAiWireMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_call_id?: string;
  tool_calls?: OpenAiWireToolCall[];
}

interface OpenAiResponseChoice {
  message?: {
    content?: string | null;
    tool_calls?: Array<{
      id?: string;
      function?: {
        name?: string;
        arguments?: unknown;
      };
    }>;
  };
}

interface OpenAiResponsePayload {
  choices?: OpenAiResponseChoice[];
  usage?: {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    prompt_tokens_details?: {
      cached_tokens?: unknown;
    };
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveCompletionsUrl(baseURL: string): string {
  const trimmed = baseURL.replace(/\/+$/, '');
  return trimmed.endsWith('/chat/completions')
    ? trimmed
    : `${trimmed}/chat/completions`;
}

function serializeMessage(message: ChatMessage): OpenAiWireMessage {
  if (message.role === 'tool') {
    return {
      role: 'tool',
      tool_call_id: message.toolCallId ?? '',
      content: message.content,
    };
  }

  if (message.role === 'assistant' && message.toolCalls?.length) {
    return {
      role: 'assistant',
      content: message.content.length > 0 ? message.content : null,
      tool_calls: message.toolCalls.map((call) => ({
        id: call.id,
        type: 'function',
        function: {
          name: call.name,
          arguments: JSON.stringify(call.arguments ?? {}),
        },
      })),
    };
  }

  return {
    role: message.role,
    content: message.content,
  };
}

function serializeTools(tools: readonly ToolSchema[]) {
  return tools.map((tool) => ({
    type: 'function' as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

function parseToolArguments(raw: unknown): Record<string, unknown> {
  if (isPlainObject(raw)) {
    return raw;
  }
  if (typeof raw !== 'string' || !raw.trim()) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function extractErrorDetail(response: Response): Promise<string> {
  const rawText = await response.text().catch(() => '');
  if (!rawText) {
    return '';
  }
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (
      isPlainObject(parsed) &&
      isPlainObject(parsed.error) &&
      typeof parsed.error.message === 'string'
    ) {
      return parsed.error.message;
    }
  } catch {
    // Fall back to plain response text when error body is not JSON.
  }
  return rawText;
}

function extractUsage(
  usage: OpenAiResponsePayload['usage'],
): LlmResponse['usage'] {
  if (!usage) {
    return undefined;
  }
  return {
    promptTokens:
      typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : undefined,
    completionTokens:
      typeof usage.completion_tokens === 'number'
        ? usage.completion_tokens
        : undefined,
    cachedTokens:
      typeof usage.prompt_tokens_details?.cached_tokens === 'number'
        ? usage.prompt_tokens_details.cached_tokens
        : undefined,
  };
}

/**
 * Zero-dependency OpenAI-compatible Chat Completions client defaulting to sequential tool calls.
 */
export class OpenAiCompatibleClient implements LlmClient {
  private readonly endpointUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly config: OpenAiClientConfig) {
    this.endpointUrl = resolveCompletionsUrl(config.baseURL);
    this.fetchFn =
      config.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  async complete(input: {
    messages: ChatMessage[];
    tools: ToolSchema[];
    parallelToolCalls: boolean;
    signal?: AbortSignal;
  }): Promise<LlmResponse> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(this.config.apiKey.trim()
        ? { Authorization: `Bearer ${this.config.apiKey}` }
        : {}),
      ...(this.config.headers ?? {}),
    };

    const body: Record<string, unknown> = {
      model: this.config.model,
      messages: input.messages.map(serializeMessage),
    };

    if (input.tools.length > 0) {
      body.tools = serializeTools(input.tools);
      body.parallel_tool_calls = input.parallelToolCalls;
    }

    const response = await this.fetchFn(this.endpointUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: input.signal,
    });

    if (!response.ok) {
      const detail = await extractErrorDetail(response);
      const statusLabel = `${response.status} ${response.statusText}`.trim();
      throw new Error(
        `OpenAI-compatible request failed (${statusLabel})${detail ? `: ${detail}` : ''}`,
      );
    }

    const data = (await response.json()) as OpenAiResponsePayload;
    const message = data.choices?.[0]?.message;
    if (!message) {
      throw new Error(
        'OpenAI-compatible response contained no choices[0].message.',
      );
    }

    const toolCalls: ToolCall[] = Array.isArray(message.tool_calls)
      ? message.tool_calls.map((tc, index) => ({
          id: typeof tc.id === 'string' && tc.id ? tc.id : `call_${index}`,
          name: typeof tc.function?.name === 'string' ? tc.function.name : '',
          arguments: parseToolArguments(tc.function?.arguments),
        }))
      : [];

    return {
      content: typeof message.content === 'string' ? message.content : '',
      toolCalls,
      usage: extractUsage(data.usage),
    };
  }
}
