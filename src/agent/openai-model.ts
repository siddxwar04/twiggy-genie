import {
  type ChatMessage,
  type ChatModel,
  ModelError,
  type ModelReply,
  type ModelRequest,
  type ToolCall,
} from './model.ts';

// The OpenAI provider, written against the Chat Completions API with plain `fetch`.
// It is one request per model step and no SDK, so every field that goes out or comes back
// is visible in this file. When the caller wants the text as it is written, the answer is
// asked for as a stream of server-sent events and read piece by piece.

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
  /** How long to wait before the one second try. Shortened in tests. */
  retryWaitMs?: number;
  /**
   * The provider's limit on requests in one minute, when it has a low one. A request that
   * would pass it waits for room, so a busy minute makes a turn slower and does not fail it.
   */
  requestsPerMinute?: number;
  /** The clock, replaced in tests. */
  now?: () => number;
}

// A busy moment at the provider (a refused connection, a 429 or a 5xx) often passes within a
// second, so a request is tried once more after a short wait. Asking the model again repeats
// no tool call: tools run only after an answer has arrived. A provider that asks for a longer
// wait (an exhausted daily quota, for example) is not waited for; the failure is reported.
const RETRY_WAIT_MS = 800;
const LONGEST_WAIT_HONOURED_MS = 3000;

/** The wait the provider asked for in `retry-after` (seconds), or null when it gave none we can read. */
function askedWaitMs(response: Response): number | null {
  const seconds = Number(response.headers.get('retry-after'));
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

/** Waits, unless the turn is stopped first. True when the wait was completed. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const stop = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', stop, { once: true });
  });
}

const ONE_MINUTE_MS = 60_000;

/**
 * Keeps the requests of this process within `perMinute` in any one minute. The returned
 * function waits until there is room and then counts the request; it answers false when the
 * turn was stopped while waiting, or when the wait would be longer than `longestWaitMs`.
 */
function requestPacer(perMinute: number, now: () => number) {
  const sentAt: number[] = [];
  return async (signal: AbortSignal | undefined, longestWaitMs = ONE_MINUTE_MS): Promise<boolean> => {
    for (;;) {
      const time = now();
      while (sentAt.length > 0 && time - (sentAt[0] as number) >= ONE_MINUTE_MS) sentAt.shift();
      if (sentAt.length < perMinute) {
        sentAt.push(time);
        return true;
      }
      // Room appears when the oldest counted request is a minute old.
      const wait = ONE_MINUTE_MS - (time - (sentAt[0] as number)) + 50;
      if (wait > longestWaitMs || !(await pause(wait, signal))) return false;
    }
  };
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
                ...(call.providerExtra ? { extra_content: call.providerExtra } : {}),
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
      // Kept as it came: the provider checks it when the call is sent back.
      ...(isRecord(call.extra_content) ? { providerExtra: call.extra_content } : {}),
    });
  }
  return result;
}

function readCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function usageFrom(data: unknown): ModelReply['usage'] | null {
  if (!isRecord(data) || !isRecord(data.usage)) return null;
  return {
    inputTokens: readCount(data.usage.prompt_tokens),
    outputTokens: readCount(data.usage.completion_tokens),
  };
}

/**
 * Which call a streamed part belongs to. A provider that splits a call numbers its parts
 * (`index`) and names the call (`id`) on the first part only. One that sends each call whole
 * may give no number, or number every call 0. So: a part with an id already seen continues
 * that call; a part whose number is taken by a call with another id begins a new call; a
 * part with neither number nor id continues the last call.
 */
function positionOf(part: Record<string, unknown>, calls: (Record<string, unknown> | undefined)[]): number {
  const id = typeof part.id === 'string' && part.id !== '' ? part.id : null;
  if (id !== null) {
    const sameCall = calls.findIndex((call) => call?.id === id);
    if (sameCall >= 0) return sameCall;
  }
  if (typeof part.index === 'number') {
    const there = calls[part.index];
    const taken = there !== undefined && typeof there.id === 'string' && id !== null && there.id !== id;
    return taken ? calls.length : part.index;
  }
  return id !== null ? calls.length : calls.length - 1;
}

/**
 * Reads a streamed answer: lines of `data: {json}`, each carrying the next piece (`delta`)
 * of the one message being written, then `data: [DONE]`. Text is handed to `onText` as it
 * arrives. A tool call can come whole or in parts; parts of the same call share an `index`,
 * and their argument strings are joined before they are parsed.
 */
async function readStream(response: Response, onText: (piece: string) => void): Promise<ModelReply> {
  if (!response.body) throw new ModelError('The model provider sent an answer that could not be read.');
  let text = '';
  let usage: ModelReply['usage'] = { inputTokens: 0, outputTokens: 0 };
  let sawAMessage = false;
  const calls: (Record<string, unknown> | undefined)[] = [];

  const takeChunk = (chunk: unknown) => {
    usage = usageFrom(chunk) ?? usage;
    const choice = isRecord(chunk) && Array.isArray(chunk.choices) ? chunk.choices[0] : null;
    const delta = isRecord(choice) && isRecord(choice.delta) ? choice.delta : null;
    if (!delta) return;
    sawAMessage = true;
    if (typeof delta.content === 'string' && delta.content !== '') {
      text += delta.content;
      onText(delta.content);
    }
    const parts = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
    for (const part of parts) {
      if (!isRecord(part)) continue;
      const position = positionOf(part, calls);
      if (position < 0) continue;
      let call = calls[position];
      if (!call) {
        call = { function: { arguments: '' } };
        calls[position] = call;
      }
      const made = call.function as Record<string, unknown>;
      if (typeof part.id === 'string') call.id = part.id;
      if (isRecord(part.extra_content)) call.extra_content = part.extra_content;
      if (isRecord(part.function)) {
        if (typeof part.function.name === 'string') made.name = part.function.name;
        if (typeof part.function.arguments === 'string') {
          made.arguments = `${made.arguments}${part.function.arguments}`;
        }
      }
    }
  };

  /** Reads one line of the stream. True once the provider has said the answer is complete. */
  const takeLine = (line: string): boolean => {
    if (!line.startsWith('data:')) return false;
    const payload = line.slice('data:'.length).trim();
    if (payload === '[DONE]') return true;
    if (payload === '') return false;
    try {
      takeChunk(JSON.parse(payload));
    } catch {
      // One unreadable line is skipped; an answer with nothing readable fails below.
    }
    return false;
  };

  const decoder = new TextDecoder();
  let unread = '';
  let complete = false;
  try {
    // Leaving the loop also lets go of the connection: a provider that keeps it open after
    // "[DONE]" must not hold the turn until its time limit.
    for await (const bytes of response.body) {
      unread += decoder.decode(bytes as Uint8Array, { stream: true });
      for (let lineEnd = unread.indexOf('\n'); lineEnd >= 0 && !complete; lineEnd = unread.indexOf('\n')) {
        complete = takeLine(unread.slice(0, lineEnd).trim());
        unread = unread.slice(lineEnd + 1);
      }
      if (complete) break;
    }
    // A last line that was not ended by a line break still counts.
    if (!complete) takeLine(unread.trim());
  } catch (error) {
    // A stop asked for by the caller is passed on as it is; a broken connection is the provider's trouble.
    if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) throw error;
    throw new ModelError('The model provider stopped answering.', { retryable: true });
  }
  if (!sawAMessage) throw new ModelError('The model provider sent an answer that could not be read.');
  return { text, toolCalls: readToolCalls({ tool_calls: calls.filter(Boolean) }), usage };
}

export function createOpenAiModel(options: OpenAiModelOptions): ChatModel {
  const send = options.fetch ?? fetch;
  const endpoint = `${(options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '')}/chat/completions`;
  const room = options.requestsPerMinute
    ? requestPacer(options.requestsPerMinute, options.now ?? Date.now)
    : null;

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
        tool_choice: request.toolChoice ?? 'auto',
        // This model family calls functions on Chat Completions only with reasoning switched off.
        reasoning_effort: 'none',
        max_completion_tokens: MAX_OUTPUT_TOKENS,
        // The token counts of a streamed answer come only when they are asked for.
        ...(request.onText ? { stream: true, stream_options: { include_usage: true } } : {}),
      };

      const ask = () =>
        send(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${options.apiKey}` },
          body: JSON.stringify(body),
          signal: request.signal,
        });
      const shortWait = options.retryWaitMs ?? RETRY_WAIT_MS;

      let response: Response | null = null;
      // The status of a refused first try, kept so that it is not lost if the second try is not made.
      let refusedWith: number | null = null;
      for (const lastTry of [false, true]) {
        // The second try is only worth a short wait for room: after a long one the turn is over anyway.
        if (room && !(await room(request.signal, lastTry ? LONGEST_WAIT_HONOURED_MS : undefined))) {
          throw refusedWith === null
            ? new ModelError('The model provider could not be reached.', { retryable: true })
            : new ModelError(`The model provider answered with status ${refusedWith}.`, {
                status: refusedWith,
                retryable: true,
              });
        }
        try {
          response = await ask();
        } catch {
          if (!lastTry && (await pause(shortWait, request.signal))) continue;
          // The cause is not attached: a network error can carry the request, and the request carries the key.
          throw new ModelError('The model provider could not be reached.', { retryable: true });
        }
        if (response.ok) break;

        // The provider's error text is not read: it can repeat parts of the request.
        await response.body?.cancel().catch(() => undefined);
        // 429 is a rate limit or an exhausted quota; 5xx is the provider's own trouble.
        const passing = response.status === 429 || response.status >= 500;
        refusedWith = response.status;
        const wait = askedWaitMs(response) ?? shortWait;
        if (!lastTry && passing && wait <= LONGEST_WAIT_HONOURED_MS && (await pause(wait, request.signal))) {
          continue;
        }
        throw new ModelError(`The model provider answered with status ${response.status}.`, {
          status: response.status,
          retryable: passing,
        });
      }
      if (!response) throw new ModelError('The model provider could not be reached.', { retryable: true });

      // A server that does not stream answers a streaming request with one JSON body; that is read as before.
      const streamed = (response.headers.get('content-type') ?? '').includes('text/event-stream');
      if (request.onText && streamed) return readStream(response, request.onText);

      const data: unknown = await response.json().catch(() => null);
      const choice = isRecord(data) && Array.isArray(data.choices) ? data.choices[0] : null;
      const message = isRecord(choice) && isRecord(choice.message) ? choice.message : null;
      if (!message) throw new ModelError('The model provider sent an answer that could not be read.');

      return {
        text: typeof message.content === 'string' ? message.content : '',
        toolCalls: readToolCalls(message),
        usage: usageFrom(data) ?? { inputTokens: 0, outputTokens: 0 },
      };
    },
  };
}
