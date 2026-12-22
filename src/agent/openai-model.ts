import {
  type ChatMessage,
  type ChatModel,
  ModelError,
  type ModelReply,
  type ModelRequest,
  type ToolCall,
} from './model.ts';

// The OpenAI provider, written against the Chat Completions API with plain `fetch`.
// It is one request and one response per model step: no streaming and no SDK, so every
// field that goes out or comes back is visible in this file.

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
/** Room for a short reply plus a few tool calls. Reasoning is off, so none is spent on it. */
const MAX_OUTPUT_TOKENS = 1200;

export interface OpenAiModelOptions {
  apiKey: string;
  model: string;
  /** Where the API lives. Any server that speaks the same protocol can be used. */
  baseUrl?: string;
  /** Replaced in tests, so no test ever reaches the network. */
  fetch?: typeof fetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Our message shape to the wire shape. An assistant turn with tool calls must be sent back as it was. */
function toWireMessage(message: ChatMessage): Record<string, unknown> {
  switch (message.role) {
    case 'system':
    case 'user':
      return { role: message.role, content: message.text };
    case 'assistant':
      return {
        role: 'assistant',
        content: message.text === '' ? null : message.text,
        ...(message.toolCalls.length > 0
          ? {
              tool_calls: message.toolCalls.map((call) => ({
                id: call.id,
                type: 'function',
                function: { name: call.name, arguments: JSON.stringify(call.arguments) },
              })),
            }
          : {}),
      };
    case 'tool':
      return { role: 'tool', tool_call_id: message.callId, content: message.content };
  }
}

/**
 * The model writes tool arguments as a JSON string and "does not always generate valid JSON".
 * Anything that is not a JSON object becomes an empty object; the tool then answers with its
 * own validation error, which the model can read and correct.
 */
function parseArguments(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string') return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function readToolCalls(message: Record<string, unknown>): ToolCall[] {
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  const result: ToolCall[] = [];
  for (const call of calls) {
    if (!isRecord(call) || !isRecord(call.function)) continue;
    if (typeof call.id !== 'string' || typeof call.function.name !== 'string') continue;
    result.push({
      id: call.id,
      name: call.function.name,
      arguments: parseArguments(call.function.arguments),
    });
  }
  return result;
}

function readCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export function createOpenAiModel(options: OpenAiModelOptions): ChatModel {
  const send = options.fetch ?? fetch;
  const endpoint = `${(options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '')}/chat/completions`;

  return {
    name: options.model,

    async complete(request: ModelRequest): Promise<ModelReply> {
      const body = {
        model: options.model,
        messages: request.messages.map(toWireMessage),
        tools: request.tools.map((tool) => ({
          type: 'function',
          function: { name: tool.name, description: tool.description, parameters: tool.parameters },
        })),
        tool_choice: 'auto',
        // This model family calls functions on Chat Completions only with reasoning switched off.
        reasoning_effort: 'none',
        max_completion_tokens: MAX_OUTPUT_TOKENS,
      };

      let response: Response;
      try {
        response = await send(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${options.apiKey}` },
          body: JSON.stringify(body),
          signal: request.signal,
        });
      } catch {
        // The cause is not attached: a network error can carry the request, and the request carries the key.
        throw new ModelError('The model provider could not be reached.', { retryable: true });
      }

      if (!response.ok) {
        // The provider's error text is not read: it can repeat parts of the request.
        await response.body?.cancel().catch(() => undefined);
        // 429 is a rate limit or an exhausted quota; 5xx is the provider's own trouble.
        throw new ModelError(`The model provider answered with status ${response.status}.`, {
          status: response.status,
          retryable: response.status === 429 || response.status >= 500,
        });
      }

      const data: unknown = await response.json().catch(() => null);
      const choice = isRecord(data) && Array.isArray(data.choices) ? data.choices[0] : null;
      const message = isRecord(choice) && isRecord(choice.message) ? choice.message : null;
      if (!message) throw new ModelError('The model provider sent an answer that could not be read.');

      const usage = isRecord(data) && isRecord(data.usage) ? data.usage : {};
      return {
        text: typeof message.content === 'string' ? message.content : '',
        toolCalls: readToolCalls(message),
        usage: {
          inputTokens: readCount(usage.prompt_tokens),
          outputTokens: readCount(usage.completion_tokens),
        },
      };
    },
  };
}
