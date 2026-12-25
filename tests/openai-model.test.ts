import { afterEach, describe, expect, it, vi } from 'vitest';

import { ModelError } from '../src/agent/model.ts';
import { createOpenAiModel } from '../src/agent/openai-model.ts';

// The OpenAI client is tested against a stand-in for `fetch`. No test reaches the network,
// and the key used here is made up.

const KEY = 'sk-test-not-a-real-key';

function fakeFetch(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const send = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  }) as typeof fetch;
  return { send, calls };
}

const TOOLS = [
  {
    name: 'add_to_cart',
    description: 'Adds a dish.',
    parameters: { type: 'object', properties: { dish_id: { type: 'string' } } },
  },
];

describe('the OpenAI client', () => {
  it('sends the model, the messages and the tools in the Chat Completions shape, with reasoning off', async () => {
    const { send, calls } = fakeFetch(200, { choices: [{ message: { role: 'assistant', content: 'Hi' } }] });
    const model = createOpenAiModel({ apiKey: KEY, model: 'gpt-6-luna', fetch: send });
    await model.complete({
      messages: [
        { role: 'system', text: 'rules' },
        { role: 'user', text: 'a dosa' },
        {
          role: 'assistant',
          text: '',
          toolCalls: [{ id: 'call_1', name: 'add_to_cart', arguments: { dish_id: 'D9001' } }],
        },
        { role: 'tool', callId: 'call_1', content: '{"ok":true}' },
      ],
      tools: TOOLS,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://api.openai.com/v1/chat/completions');
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${KEY}`);
    const sent = JSON.parse(String(calls[0]?.init.body));
    expect(sent.model).toBe('gpt-6-luna');
    expect(sent.reasoning_effort).toBe('none');
    expect(sent.tool_choice).toBe('auto');
    expect(sent.max_completion_tokens).toBeGreaterThan(0);
    expect(sent.tools).toEqual([
      {
        type: 'function',
        function: { name: 'add_to_cart', description: 'Adds a dish.', parameters: TOOLS[0]?.parameters },
      },
    ]);
    expect(sent.messages).toEqual([
      { role: 'system', content: 'rules' },
      { role: 'user', content: 'a dosa' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'add_to_cart', arguments: '{"dish_id":"D9001"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: '{"ok":true}' },
    ]);
    // The key travels in the header only.
    expect(String(calls[0]?.init.body)).not.toContain(KEY);
  });

  it('asks for an answer in words when the turn has no step left for a tool', async () => {
    const { send, calls } = fakeFetch(200, { choices: [{ message: { role: 'assistant', content: 'Hi' } }] });
    const model = createOpenAiModel({ apiKey: KEY, model: 'm', fetch: send });
    await model.complete({ messages: [{ role: 'user', text: 'hello' }], tools: [], toolChoice: 'none' });
    expect((JSON.parse(String(calls[0]?.init.body)) as { tool_choice: string }).tool_choice).toBe('none');
  });

  it('reads text, tool calls and token counts from the answer', async () => {
    const { send } = fakeFetch(200, {
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_9',
                type: 'function',
                function: { name: 'add_to_cart', arguments: '{"dish_id":"D9001","quantity":2}' },
              },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 812, completion_tokens: 31, total_tokens: 843 },
    });
    const reply = await createOpenAiModel({ apiKey: KEY, model: 'm', fetch: send }).complete({
      messages: [{ role: 'user', text: 'two dosas' }],
      tools: TOOLS,
    });
    expect(reply.text).toBe('');
    expect(reply.toolCalls).toEqual([
      { id: 'call_9', name: 'add_to_cart', arguments: { dish_id: 'D9001', quantity: 2 } },
    ]);
    expect(reply.usage).toEqual({ inputTokens: 812, outputTokens: 31 });
  });

  it.each([
    ['not JSON at all', '{dish_id: D9001'],
    ['a JSON list', '["D9001"]'],
    ['a JSON string', '"D9001"'],
  ])('turns tool arguments that are %s into an empty object', async (_label, args) => {
    const { send } = fakeFetch(200, {
      choices: [
        {
          message: {
            tool_calls: [{ id: 'c', type: 'function', function: { name: 'add_to_cart', arguments: args } }],
          },
        },
      ],
    });
    const reply = await createOpenAiModel({ apiKey: KEY, model: 'm', fetch: send }).complete({
      messages: [{ role: 'user', text: 'x' }],
      tools: TOOLS,
    });
    expect(reply.toolCalls).toEqual([{ id: 'c', name: 'add_to_cart', arguments: {} }]);
  });

  it.each([
    [401, false],
    [429, true],
    [500, true],
    [503, true],
    [400, false],
  ])(
    'status %i becomes a ModelError (retryable: %s) that carries no provider text',
    async (status, retryable) => {
      const { send } = fakeFetch(status, { error: { message: `Incorrect API key provided: ${KEY}` } });
      const attempt = createOpenAiModel({ apiKey: KEY, model: 'm', fetch: send, retryWaitMs: 5 }).complete({
        messages: [{ role: 'user', text: 'x' }],
        tools: [],
      });
      const error = await attempt.catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ModelError);
      expect((error as ModelError).status).toBe(status);
      expect((error as ModelError).retryable).toBe(retryable);
      expect((error as ModelError).message).not.toContain(KEY);
      expect((error as ModelError).message).not.toContain('Incorrect');
    },
  );

  it("returns a provider's extra fields on a tool call unchanged, and adds none of its own", async () => {
    const signed = { google: { thought_signature: 'opaque-value' } };
    const { send, calls } = fakeFetch(200, {
      choices: [
        {
          message: {
            role: 'assistant',
            tool_calls: [
              {
                id: 'call_a',
                type: 'function',
                function: { name: 'add_to_cart', arguments: '{"dish_id":"D9001"}' },
                extra_content: signed,
              },
              {
                id: 'call_b',
                type: 'function',
                function: { name: 'add_to_cart', arguments: '{"dish_id":"D9002"}' },
              },
            ],
          },
        },
      ],
    });
    const model = createOpenAiModel({
      apiKey: KEY,
      model: 'another-model',
      baseUrl: 'https://other.example/v1/',
      fetch: send,
    });
    const reply = await model.complete({ messages: [{ role: 'user', text: 'two dishes' }], tools: TOOLS });
    expect(reply.toolCalls).toEqual([
      { id: 'call_a', name: 'add_to_cart', arguments: { dish_id: 'D9001' }, providerExtra: signed },
      { id: 'call_b', name: 'add_to_cart', arguments: { dish_id: 'D9002' } },
    ]);

    // The next request carries the call back exactly as the provider signed it.
    await model.complete({
      messages: [
        { role: 'user', text: 'two dishes' },
        { role: 'assistant', text: '', toolCalls: reply.toolCalls },
        { role: 'tool', callId: 'call_a', content: '{"ok":true}' },
        { role: 'tool', callId: 'call_b', content: '{"ok":true}' },
      ],
      tools: TOOLS,
    });
    expect(calls[1]?.url).toBe('https://other.example/v1/chat/completions');
    const sent = JSON.parse(String(calls[1]?.init.body)).messages[1].tool_calls;
    expect(sent[0]).toEqual({
      id: 'call_a',
      type: 'function',
      function: { name: 'add_to_cart', arguments: '{"dish_id":"D9001"}' },
      extra_content: signed,
    });
    expect(sent[1]).not.toHaveProperty('extra_content');
  });

  it('invariant 15: a network failure becomes a ModelError without the key or the cause', async () => {
    const send = (async () => {
      throw new Error(`connect failed for Bearer ${KEY}`);
    }) as unknown as typeof fetch;
    const error = (await createOpenAiModel({ apiKey: KEY, model: 'm', fetch: send, retryWaitMs: 5 })
      .complete({ messages: [{ role: 'user', text: 'x' }], tools: [] })
      .catch((caught: unknown) => caught)) as ModelError;
    expect(error).toBeInstanceOf(ModelError);
    expect(error.retryable).toBe(true);
    expect(error.message).not.toContain(KEY);
    expect(error.cause).toBeUndefined();
  });

  describe('one more try after a short wait', () => {
    const GOOD = {
      choices: [{ message: { content: 'ok' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    };
    /** Answers with each given response in turn; `'down'` is a connection that fails. */
    function fetchInTurn(answers: ({ status: number; retryAfter?: string } | 'down')[]) {
      let calls = 0;
      const send = (async () => {
        const answer = answers[Math.min(calls, answers.length - 1)];
        calls += 1;
        if (answer === 'down' || answer === undefined) throw new TypeError('fetch failed');
        return new Response(JSON.stringify(answer.status === 200 ? GOOD : { error: {} }), {
          status: answer.status,
          headers: answer.retryAfter ? { 'retry-after': answer.retryAfter } : {},
        });
      }) as typeof fetch;
      return { send, count: () => calls };
    }
    const ask = (send: typeof fetch, signal?: AbortSignal) =>
      createOpenAiModel({ apiKey: KEY, model: 'm', fetch: send, retryWaitMs: 5 }).complete({
        messages: [{ role: 'user', text: 'hi' }],
        tools: [],
        signal,
      });

    it.each([
      ['a 429', { status: 429 }],
      ['a 503', { status: 503 }],
      ['a failed connection', 'down' as const],
      ['a 429 that asks for one second', { status: 429, retryAfter: '1' }],
    ])('%s followed by a good answer is not a failure', async (_name, first) => {
      const { send, count } = fetchInTurn([first, { status: 200 }]);
      expect((await ask(send)).text).toBe('ok');
      expect(count()).toBe(2);
    });

    it('tries twice and no more', async () => {
      const { send, count } = fetchInTurn([{ status: 503 }]);
      await expect(ask(send)).rejects.toMatchObject({ status: 503, retryable: true });
      expect(count()).toBe(2);
    });

    it('does not wait for a provider that asks for a long wait, such as a used-up daily quota', async () => {
      const { send, count } = fetchInTurn([{ status: 429, retryAfter: '862' }, { status: 200 }]);
      await expect(ask(send)).rejects.toMatchObject({ status: 429 });
      expect(count()).toBe(1);
    });

    it('does not try again after a refusal that would be the same again', async () => {
      const { send, count } = fetchInTurn([{ status: 401 }, { status: 200 }]);
      await expect(ask(send)).rejects.toMatchObject({ status: 401, retryable: false });
      expect(count()).toBe(1);
    });

    it('does not try again once the turn has been stopped', async () => {
      const { send, count } = fetchInTurn([{ status: 503 }, { status: 200 }]);
      await expect(ask(send, AbortSignal.abort())).rejects.toBeInstanceOf(ModelError);
      expect(count()).toBe(1);
    });
  });

  it('an answer with no message is an error, not an empty reply', async () => {
    const { send } = fakeFetch(200, { choices: [] });
    await expect(
      createOpenAiModel({ apiKey: KEY, model: 'm', fetch: send }).complete({
        messages: [{ role: 'user', text: 'x' }],
        tools: [],
      }),
    ).rejects.toBeInstanceOf(ModelError);
  });
});

describe('the limit on requests in one minute', () => {
  afterEach(() => vi.useRealTimers());

  const ANSWER = { choices: [{ message: { role: 'assistant', content: 'Hi' } }] };
  const request = (signal?: AbortSignal) => ({
    messages: [{ role: 'user' as const, text: 'hello' }],
    tools: [],
    signal,
  });

  it('lets requests through at once while there is room, and makes the next one wait until a minute has passed', async () => {
    vi.useFakeTimers();
    const { send, calls } = fakeFetch(200, ANSWER);
    const model = createOpenAiModel({ apiKey: KEY, model: 'm', fetch: send, requestsPerMinute: 2 });

    await model.complete(request());
    await vi.advanceTimersByTimeAsync(10_000);
    await model.complete(request());
    expect(calls).toHaveLength(2);

    let answered = false;
    const third = model.complete(request()).then(() => {
      answered = true;
    });
    // 30 seconds after the first request there is still no room.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(calls).toHaveLength(2);
    expect(answered).toBe(false);
    // The first request is a minute old after 30 seconds more.
    await vi.advanceTimersByTimeAsync(30_100);
    await third;
    expect(calls).toHaveLength(3);
  });

  it('a turn that is stopped while waiting for room ends with a ModelError and sends nothing', async () => {
    vi.useFakeTimers();
    const { send, calls } = fakeFetch(200, ANSWER);
    const model = createOpenAiModel({ apiKey: KEY, model: 'm', fetch: send, requestsPerMinute: 1 });
    await model.complete(request());

    const stopper = new AbortController();
    const waiting = model.complete(request(stopper.signal)).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5_000);
    stopper.abort();
    const error = await waiting;
    expect(error).toBeInstanceOf(ModelError);
    expect(calls).toHaveLength(1);
  });

  it('a refused request is not tried again when there is no room soon; the status is reported at once', async () => {
    vi.useFakeTimers();
    const { send, calls } = fakeFetch(429, { error: { message: 'slow down' } });
    const model = createOpenAiModel({
      apiKey: KEY,
      model: 'm',
      fetch: send,
      requestsPerMinute: 1,
      retryWaitMs: 5,
    });

    const outcome = model.complete(request()).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(100);
    const error = (await outcome) as ModelError;
    expect(error).toBeInstanceOf(ModelError);
    expect(error.status).toBe(429);
    expect(error.retryable).toBe(true);
    // The one request of this minute was used; the second try would have waited a minute.
    expect(calls).toHaveLength(1);
  });

  it('without the setting nothing waits', async () => {
    const { send, calls } = fakeFetch(200, ANSWER);
    const model = createOpenAiModel({ apiKey: KEY, model: 'm', fetch: send });
    await Promise.all(Array.from({ length: 30 }, () => model.complete(request())));
    expect(calls).toHaveLength(30);
  });
});

describe('an answer read as it is written', () => {
  /** A streamed answer: the given `data:` payloads, cut into network pieces at the given size. */
  function streamOf(payloads: unknown[], pieceSize = 17) {
    const text = `${payloads.map((payload) => `data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\r\n\r\n`).join('')}`;
    const bytes = new TextEncoder().encode(text);
    const calls: { init: RequestInit }[] = [];
    const send = (async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push({ init: init ?? {} });
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let at = 0; at < bytes.length; at += pieceSize)
            controller.enqueue(bytes.slice(at, at + pieceSize));
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch;
    return { send, calls };
  }
  const piece = (delta: unknown, usage?: unknown) => ({ choices: [{ delta }], ...(usage ? { usage } : {}) });

  it('hands each piece of text to the caller in order and returns the whole text with the token counts', async () => {
    const { send, calls } = streamOf([
      piece({ role: 'assistant', content: 'Two dosas ' }, { prompt_tokens: 50, completion_tokens: 2 }),
      piece({ content: 'for ₹180, ' }, { prompt_tokens: 50, completion_tokens: 5 }),
      piece({ content: 'about 30 minutes.' }, { prompt_tokens: 50, completion_tokens: 9 }),
      piece({}, { prompt_tokens: 50, completion_tokens: 9 }),
      '[DONE]',
    ]);
    const model = createOpenAiModel({ apiKey: KEY, model: 'm', fetch: send });
    const pieces: string[] = [];
    const reply = await model.complete({
      messages: [{ role: 'user', text: 'two dosas' }],
      tools: TOOLS,
      onText: (text) => pieces.push(text),
    });

    expect(pieces).toEqual(['Two dosas ', 'for ₹180, ', 'about 30 minutes.']);
    expect(reply.text).toBe('Two dosas for ₹180, about 30 minutes.');
    expect(reply.toolCalls).toEqual([]);
    expect(reply.usage).toEqual({ inputTokens: 50, outputTokens: 9 });
    const sent = JSON.parse(String(calls[0]?.init.body));
    expect(sent.stream).toBe(true);
    expect(sent.stream_options).toEqual({ include_usage: true });
  });

  it('does not ask for a stream when the caller does not want the pieces', async () => {
    const { send, calls } = fakeFetch(200, { choices: [{ message: { role: 'assistant', content: 'Hi' } }] });
    await createOpenAiModel({ apiKey: KEY, model: 'm', fetch: send }).complete({
      messages: [{ role: 'user', text: 'hi' }],
      tools: TOOLS,
    });
    expect(JSON.parse(String(calls[0]?.init.body)).stream).toBeUndefined();
  });

  it('reads a tool call that arrives whole, with the fields the provider wants back', async () => {
    const { send } = streamOf([
      piece({
        role: 'assistant',
        tool_calls: [
          {
            id: 'call_a',
            type: 'function',
            function: { name: 'add_to_cart', arguments: '{"dish_id":"D9001"}' },
            extra_content: { google: { thought_signature: 'sig' } },
          },
        ],
      }),
      piece({}),
      '[DONE]',
    ]);
    const pieces: string[] = [];
    const reply = await createOpenAiModel({ apiKey: KEY, model: 'm', fetch: send }).complete({
      messages: [{ role: 'user', text: 'a dosa' }],
      tools: TOOLS,
      onText: (text) => pieces.push(text),
    });
    expect(pieces).toEqual([]);
    expect(reply.toolCalls).toEqual([
      {
        id: 'call_a',
        name: 'add_to_cart',
        arguments: { dish_id: 'D9001' },
        providerExtra: { google: { thought_signature: 'sig' } },
      },
    ]);
  });

  it('joins a tool call that arrives in parts, and keeps two calls apart', async () => {
    const { send } = streamOf([
      piece({ tool_calls: [{ index: 0, id: 'call_a', function: { name: 'add_to_cart', arguments: '' } }] }),
      piece({ tool_calls: [{ index: 0, function: { arguments: '{"dish_id":' } }] }),
      piece({
        tool_calls: [
          { index: 1, id: 'call_b', function: { name: 'add_to_cart', arguments: '{"dish_id":"D9002"}' } },
        ],
      }),
      piece({ tool_calls: [{ index: 0, function: { arguments: '"D9001"}' } }] }),
      '[DONE]',
    ]);
    const reply = await createOpenAiModel({ apiKey: KEY, model: 'm', fetch: send }).complete({
      messages: [{ role: 'user', text: 'both' }],
      tools: TOOLS,
      onText: () => undefined,
    });
    expect(reply.toolCalls).toEqual([
      { id: 'call_a', name: 'add_to_cart', arguments: { dish_id: 'D9001' } },
      { id: 'call_b', name: 'add_to_cart', arguments: { dish_id: 'D9002' } },
    ]);
  });

  const ask = (send: typeof fetch) =>
    createOpenAiModel({ apiKey: KEY, model: 'm', fetch: send }).complete({
      messages: [{ role: 'user', text: 'both' }],
      tools: TOOLS,
      onText: () => undefined,
    });
  const whole = (id: string, dishId: string, index?: number) => ({
    ...(index === undefined ? {} : { index }),
    id,
    function: { name: 'add_to_cart', arguments: JSON.stringify({ dish_id: dishId }) },
  });

  it('keeps two whole calls apart when the provider numbers both of them 0', async () => {
    const { send } = streamOf([
      piece({ tool_calls: [whole('call_a', 'D9001', 0)] }),
      piece({ tool_calls: [whole('call_b', 'D9002', 0)] }),
      '[DONE]',
    ]);
    expect((await ask(send)).toolCalls).toEqual([
      { id: 'call_a', name: 'add_to_cart', arguments: { dish_id: 'D9001' } },
      { id: 'call_b', name: 'add_to_cart', arguments: { dish_id: 'D9002' } },
    ]);
  });

  it('joins a call split without numbers when every part repeats its id', async () => {
    const { send } = streamOf([
      piece({ tool_calls: [{ id: 'call_a', function: { name: 'add_to_cart', arguments: '{"dish_id":' } }] }),
      piece({ tool_calls: [{ id: 'call_a', function: { arguments: '"D9001"}' } }] }),
      '[DONE]',
    ]);
    expect((await ask(send)).toolCalls).toEqual([
      { id: 'call_a', name: 'add_to_cart', arguments: { dish_id: 'D9001' } },
    ]);
  });

  it('returns at the end marker even if the provider leaves the connection open', async () => {
    let cancelled = false;
    const send = (async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const lines = `data: ${JSON.stringify(piece({ content: 'Done.' }))}\n\ndata: [DONE]\n\n`;
          controller.enqueue(new TextEncoder().encode(lines));
          // Never closed: without the end marker the read would wait for the turn's time limit.
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch;
    const reply = await ask(send);
    expect(reply.text).toBe('Done.');
    expect(cancelled).toBe(true);
  });

  it('reads a last line that no line break ends', async () => {
    const send = (async () => {
      const text = `data: ${JSON.stringify(piece({ content: 'Hel' }))}\n\ndata: ${JSON.stringify(piece({ content: 'lo' }))}`;
      return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch;
    expect((await ask(send)).text).toBe('Hello');
  });

  it('reads one JSON answer from a server that does not stream', async () => {
    const { send } = fakeFetch(200, { choices: [{ message: { role: 'assistant', content: 'Hi' } }] });
    const pieces: string[] = [];
    const reply = await createOpenAiModel({ apiKey: KEY, model: 'm', fetch: send }).complete({
      messages: [{ role: 'user', text: 'hi' }],
      tools: TOOLS,
      onText: (text) => pieces.push(text),
    });
    expect(reply.text).toBe('Hi');
    expect(pieces).toEqual([]);
  });

  it('a stream with nothing readable in it is an error, not an empty reply', async () => {
    const { send } = streamOf(['not json', '[DONE]']);
    const model = createOpenAiModel({ apiKey: KEY, model: 'm', fetch: send });
    await expect(
      model.complete({ messages: [{ role: 'user', text: 'hi' }], tools: TOOLS, onText: () => undefined }),
    ).rejects.toBeInstanceOf(ModelError);
  });

  it('a stream that breaks off is a ModelError that may be tried again', async () => {
    const send = (async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(`data: ${JSON.stringify(piece({ content: 'Two ' }))}\n\n`),
          );
          controller.error(new Error('socket hang up'));
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch;
    const failure = await createOpenAiModel({ apiKey: KEY, model: 'm', fetch: send })
      .complete({ messages: [{ role: 'user', text: 'hi' }], tools: TOOLS, onText: () => undefined })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ModelError);
    expect((failure as ModelError).retryable).toBe(true);
    expect(String((failure as ModelError).message)).not.toContain('socket');
  });
});
