import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ModelError } from '../src/agent/model.ts';
import { createOpenAiTranscriber, type Transcriber } from '../src/agent/transcriber.ts';
import { MESSAGES_PER_WINDOW, WINDOW_MS } from '../src/http/chat-limits.ts';
import { MAX_AUDIO_BYTES } from '../src/http/voice-routes.ts';
import { type Json, startTestApp, type TestApp } from './helpers/test-app.ts';

// The microphone button: a recording in, its words out. The transcription service is
// replaced by a stand-in; no test reaches the network, and the key used here is made up.

const KEY = 'sk-test-not-a-real-key';
const CLIP = new Uint8Array(2000).fill(7);

describe('the transcription client', () => {
  function fakeFetch(status: number, body: unknown) {
    const calls: { url: string; init: RequestInit }[] = [];
    const send = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
    }) as typeof fetch;
    return { send, calls };
  }

  it('sends the model and the recording as a file whose name carries its format', async () => {
    const { send, calls } = fakeFetch(200, { text: 'a plain dosa' });
    const client = createOpenAiTranscriber({ apiKey: KEY, model: 'speech-model', fetch: send });
    expect(await client.transcribe(CLIP, 'audio/webm')).toBe('a plain dosa');

    expect(calls[0]?.url).toBe('https://api.openai.com/v1/audio/transcriptions');
    expect(new Headers(calls[0]?.init.headers).get('authorization')).toBe(`Bearer ${KEY}`);
    const form = calls[0]?.init.body as FormData;
    expect(form.get('model')).toBe('speech-model');
    const file = form.get('file') as File;
    expect(file.name).toBe('speech.webm');
    expect(file.size).toBe(CLIP.length);
  });

  it('refuses a kind of recording it has no format for, before anything is sent', async () => {
    const { send, calls } = fakeFetch(200, { text: 'x' });
    const client = createOpenAiTranscriber({ apiKey: KEY, model: 'm', fetch: send });
    await expect(client.transcribe(CLIP, 'video/quicktime')).rejects.toBeInstanceOf(ModelError);
    expect(calls).toHaveLength(0);
  });

  it.each([
    [401, false],
    [429, true],
    [503, true],
  ])(
    'invariant 15: status %i becomes a ModelError that carries no provider text and no key',
    async (status, retryable) => {
      const { send } = fakeFetch(status, { error: { message: `Incorrect API key provided: ${KEY}` } });
      const error = (await createOpenAiTranscriber({ apiKey: KEY, model: 'm', fetch: send })
        .transcribe(CLIP, 'audio/wav')
        .catch((caught: unknown) => caught)) as ModelError;
      expect(error).toBeInstanceOf(ModelError);
      expect(error.status).toBe(status);
      expect(error.retryable).toBe(retryable);
      expect(error.message).not.toContain(KEY);
      expect(error.message).not.toContain('Incorrect');
    },
  );

  it('invariant 15: a network failure carries neither the key nor the cause', async () => {
    const send = (async () => {
      throw new TypeError(`fetch failed for Bearer ${KEY}`);
    }) as typeof fetch;
    const error = (await createOpenAiTranscriber({ apiKey: KEY, model: 'm', fetch: send })
      .transcribe(CLIP, 'audio/wav')
      .catch((caught: unknown) => caught)) as ModelError;
    expect(error.message).not.toContain(KEY);
    expect(error.cause).toBeUndefined();
    expect(error.retryable).toBe(true);
  });

  it('an answer without text is an error, not an empty transcript', async () => {
    const { send } = fakeFetch(200, { something: 'else' });
    const client = createOpenAiTranscriber({ apiKey: KEY, model: 'm', fetch: send });
    await expect(client.transcribe(CLIP, 'audio/wav')).rejects.toBeInstanceOf(ModelError);
  });
});

describe('POST /api/voice', () => {
  const START = new Date('2026-12-24T06:00:00Z');
  let clock = START;
  const heard: { bytes: number; type: string }[] = [];
  let answer: () => Promise<string> = async () => 'a plain dosa';
  const transcriber: Transcriber = {
    name: 'stand-in',
    transcribe: async (audio, mediaType) => {
      heard.push({ bytes: audio.length, type: mediaType });
      return answer();
    },
  };

  let app: TestApp;
  let silent: TestApp;
  beforeAll(async () => {
    app = await startTestApp({ now: () => clock, transcriber });
    silent = await startTestApp({});
  });
  afterAll(async () => {
    await app.close();
    await silent.close();
  });
  beforeEach(() => {
    heard.length = 0;
    answer = async () => 'a plain dosa';
    // Each test starts in a fresh window of the per-person limit.
    clock = new Date(clock.getTime() + WINDOW_MS + 1000);
  });

  let people = 0;
  async function signUp(at: TestApp = app): Promise<string> {
    people += 1;
    const registered = await fetch(`${at.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: `voice${people}@example.test`, password: 'correct horse battery' }),
    });
    return ((await registered.json()) as Json).token as string;
  }
  async function speak(
    token: string | null,
    body: Uint8Array = CLIP,
    type = 'audio/webm',
    at: TestApp = app,
  ) {
    const response = await fetch(`${at.baseUrl}/api/voice`, {
      method: 'POST',
      headers: { 'content-type': type, ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body as Uint8Array<ArrayBuffer>,
    });
    return { status: response.status, body: (await response.json()) as Json, headers: response.headers };
  }

  it('returns the words of a recording, and does nothing else with them', async () => {
    const token = await signUp();
    answer = async () => '  a plain   dosa\nplease ';
    const result = await speak(token, CLIP, 'audio/webm;codecs=opus');
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ ok: true, text: 'a plain dosa please' });
    expect(heard).toEqual([{ bytes: CLIP.length, type: 'audio/webm' }]);

    // Speaking changed nothing: the cart is as empty as before.
    const cart = await fetch(`${app.baseUrl}/api/cart`, { headers: { authorization: `Bearer ${token}` } });
    expect(((await cart.json()) as Json).items).toEqual([]);
  });

  it('invariant 15: neither the words nor the token are written to the log', async () => {
    const token = await signUp();
    answer = async () => 'a very particular sentence';
    await speak(token);
    const log = app.logLines.join('\n');
    expect(log).toContain('recording transcribed');
    expect(log).not.toContain('a very particular sentence');
    expect(log).not.toContain(token);
  });

  it('cuts a transcript to the length of a message', async () => {
    const token = await signUp();
    answer = async () => 'word '.repeat(600);
    expect(String((await speak(token)).body.text).length).toBeLessThanOrEqual(1000);
  });

  it('invariant 1: needs a signed-in web account; an evaluation token is refused', async () => {
    expect((await speak(null)).status).toBe(401);
    expect((await speak('not-a-token')).status).toBe(401);
    const evalToken = await app.mintToken();
    const refused = await speak(evalToken);
    expect(refused.status).toBe(401);
    expect(heard).toHaveLength(0);
  });

  it.each([
    ['text that is not a recording', new TextEncoder().encode('x'.repeat(2000)), 'text/plain'],
    ['JSON', new TextEncoder().encode(JSON.stringify({ text: 'yes'.repeat(700) })), 'application/json'],
    ['a recording too short to hold speech', new Uint8Array(100), 'audio/webm'],
    ['an empty body', new Uint8Array(0), 'audio/webm'],
    ['a recording that is too large', new Uint8Array(MAX_AUDIO_BYTES + 1000), 'audio/webm'],
  ])('refuses %s without asking the service', async (_name, body, type) => {
    const token = await signUp();
    const result = await speak(token, body, type);
    expect(result.status).toBe(400);
    expect((result.body.error as Json).code).toBe('VALIDATION_ERROR');
    expect(heard).toHaveLength(0);
  });

  it('says so when the service fails, without the provider status or text', async () => {
    const token = await signUp();
    answer = async () => {
      throw new ModelError(`The transcription service answered with status 429. ${KEY}`, {
        status: 429,
        retryable: true,
      });
    };
    const result = await speak(token);
    expect(result.status).toBe(503);
    expect(result.body.error).toMatchObject({ code: 'SERVICE_UNAVAILABLE', retryable: true });
    expect(JSON.stringify(result.body)).not.toContain(KEY);
    expect(JSON.stringify(result.body)).not.toContain('429');
  });

  it('is switched off, with a clear answer, on a server without a key', async () => {
    const token = await signUp(silent);
    const result = await speak(token, CLIP, 'audio/webm', silent);
    expect(result.status).toBe(503);
    expect(result.body.error).toMatchObject({ code: 'SERVICE_UNAVAILABLE', retryable: false });
  });

  it('one person cannot send recordings without end', async () => {
    const token = await signUp();
    const other = await signUp();
    for (let clip = 0; clip < MESSAGES_PER_WINDOW; clip += 1) expect((await speak(token)).status).toBe(200);
    const refused = await speak(token);
    expect(refused.status).toBe(429);
    expect((refused.body.error as Json).code).toBe('RATE_LIMITED');
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    // Another person is not held back by it.
    expect((await speak(other)).status).toBe(200);
  });
});
