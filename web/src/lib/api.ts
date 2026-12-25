import { takeEvents } from './sse.ts';
import type { ChatEvent } from './types.ts';

// Every call to the server goes through this file. The token is kept in memory and in
// sessionStorage (gone when the tab closes) and travels only in the Authorization header,
// never in an address.

const TOKEN_KEY = 'twiggy-genie.token';

let token: string | null = sessionStorage.getItem(TOKEN_KEY);
let onSignedOut: () => void = () => undefined;

export function getToken(): string | null {
  return token;
}

export function setToken(next: string | null): void {
  token = next;
  if (next === null) sessionStorage.removeItem(TOKEN_KEY);
  else sessionStorage.setItem(TOKEN_KEY, next);
}

/** Called once by the app: what to do when the server says the token is no longer valid. */
export function whenSignedOut(handler: () => void): void {
  onSignedOut = handler;
}

/** A refusal from the server, or a request that never reached it (`code: 'NETWORK'`). */
export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  /** The whole answer: a refusal may carry facts such as the existing order. */
  readonly body: Record<string, unknown>;

  constructor(code: string, message: string, status: number, body: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.body = body;
  }
}

async function toApiError(response: Response): Promise<ApiError> {
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  const error = (body.error ?? {}) as { code?: string; message?: string };
  return new ApiError(
    error.code ?? 'INTERNAL_ERROR',
    error.message ?? 'Something went wrong on the server.',
    response.status,
    body,
  );
}

async function send(method: string, path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        // A recording travels as it is, under its own type; everything else is JSON.
        ...(body === undefined
          ? {}
          : { 'content-type': body instanceof Blob ? body.type : 'application/json' }),
      },
      body: body === undefined ? undefined : body instanceof Blob ? body : JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError('NETWORK', 'The server could not be reached. Check your connection.', 0);
  }
  if (response.ok) return response;
  const failure = await toApiError(response);
  // Signing in with a wrong password is also a 401; only a rejected token signs the person out.
  if (response.status === 401 && token && !path.startsWith('/auth/')) onSignedOut();
  throw failure;
}

/** One JSON request. Throws `ApiError` when the server refuses or cannot be reached. */
export async function api<Result>(method: string, path: string, body?: unknown): Promise<Result> {
  const response = await send(method, path, body);
  return (await response.json()) as Result;
}

/** Sends one short recording and returns its words. They are only put into the message box. */
export async function transcribe(recording: Blob, signal?: AbortSignal): Promise<string> {
  const response = await send('POST', '/voice', recording, signal);
  const body = (await response.json()) as { text?: unknown };
  return typeof body.text === 'string' ? body.text : '';
}

/**
 * Opens the event stream of one order. The response is returned as it is: the follower in
 * order-stream.ts reads the events and decides what a refusal means (retry, stop, signed out).
 * Read with `fetch`, like the chat's stream: the browser's EventSource cannot send the
 * Authorization header, and the token must never be put in an address instead.
 */
export function openOrderEvents(orderId: string, signal: AbortSignal): Promise<Response> {
  return fetch(`/api/orders/${encodeURIComponent(orderId)}/events`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    signal,
  });
}

/** Sends one chat message and calls `onEvent` for each event of the answer as it arrives. */
export async function streamChat(
  body: unknown,
  onEvent: (event: ChatEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  const response = await send('POST', '/chat', body, signal);
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const taken = takeEvents(buffer);
    buffer = taken.rest;
    for (const event of taken.events) onEvent(event as ChatEvent);
  }
}
