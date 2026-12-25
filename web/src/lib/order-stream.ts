import { clockTime, STATUS_LABEL } from './format.ts';
import { type StreamEvent, takeEvents } from './sse.ts';
import type { Order, OrderStatus } from './types.ts';

// Live order tracking, as far as it needs no browser: reading the events of
// GET /api/orders/:id/events, telling news from a repeat, keeping the connection up, and the
// line the conversation shows for a change. `state/use-order.ts` supplies the request (it
// has the token) and listens for the browser coming back online.

/** While the stream has been down this long, the order is asked for the ordinary way instead. */
export const BEHIND_AFTER_MS = 10_000;
export const FALLBACK_POLL_MS = 10_000;
/**
 * The server writes a comment line every 15 seconds. Silence much longer than that means the
 * connection is dead even though nothing has said so, which is common on a phone.
 */
export const SILENCE_LIMIT_MS = 40_000;
/** A request for the stream that has had no answer for this long is given up and made again. */
export const OPEN_LIMIT_MS = 15_000;
/** A stream that has stayed up this long is working; only then do retries start short again. */
export const STEADY_AFTER_MS = 10_000;

export type OrderStreamEvent =
  /** The order as it stands. `id` names what it shows; the same id means the same news. */
  | { type: 'status'; id: string; order: Order }
  /** The server is ending the stream and says why. */
  | { type: 'error'; code: string };

function toOrderEvent(event: StreamEvent): OrderStreamEvent | null {
  if (event.type === 'error') return { type: 'error', code: String(event.code ?? '') };
  if (event.type !== 'status' || typeof event.id !== 'string') return null;
  const order = event.order as Partial<Order> | null | undefined;
  if (typeof order !== 'object' || order === null) return null;
  if (typeof order.order_id !== 'string' || typeof order.status !== 'string') return null;
  return { type: 'status', id: event.id, order: order as Order };
}

/**
 * Takes the whole order events out of `buffer` and returns them with the unfinished rest.
 * Anything that is not one of the two kinds above is left out; the stream goes on.
 */
export function takeOrderEvents(buffer: string): { events: OrderStreamEvent[]; rest: string } {
  const { events, rest } = takeEvents(buffer);
  return {
    events: events.map(toOrderEvent).filter((event) => event !== null),
    rest,
  };
}

/**
 * Tells news from a repeat. Every connection starts with the order as it stands, so after a
 * reconnect the first event is usually one this page has applied already. The returned
 * function says whether an id is new, and remembers it.
 */
export function createNewsFilter(): (id: string) => boolean {
  const applied = new Set<string>();
  return (id) => {
    if (applied.has(id)) return false;
    applied.add(id);
    return true;
  };
}

const RETRY_DELAYS_MS = [1000, 2000, 5000];
const LATER_RETRY_MS = 10_000;

/** How long to wait before the next try: 1 s, 2 s, 5 s, then every 10 s. `failures` counts from 0. */
export function retryDelayMs(failures: number): number {
  return RETRY_DELAYS_MS[failures] ?? LATER_RETRY_MS;
}

export interface Stage {
  status: OrderStatus;
  at: string;
}

/**
 * The stages an order has reached since the page last heard of it, oldest first, each with
 * the server's own time for it. Nothing is news when the order is seen for the first time or
 * is a different order: only a change to the order on screen is.
 */
export function stagesSince(before: Order | null, after: Order | null): Stage[] {
  if (!before || !after || before.order_id !== after.order_id) return [];
  const known = new Set<OrderStatus>([before.status]);
  for (const stage of before.timeline ?? []) known.add(stage.status);
  return (after.timeline ?? []).filter((stage) => !known.has(stage.status));
}

/** `Order update · Accepted by the restaurant · 1:01 pm`: the server's status and time, nothing more. */
export function orderUpdateText(stage: Stage): string {
  return `Order update · ${STATUS_LABEL[stage.status]} · ${clockTime(stage.at)}`;
}

type Timer = ReturnType<typeof setTimeout> | undefined;

export interface OrderFollowing {
  /** Opens the stream: one request to GET /api/orders/:id/events with the person's token. */
  open: (signal: AbortSignal) => Promise<Response>;
  /** The order as the stream just reported it, when that is news. */
  onOrder: (order: Order) => void;
  /** True once the stream has been down for a while, false when it is back. */
  onBehind: (behind: boolean) => void;
  /** Asks for the order with an ordinary request: the fallback while the stream is down. */
  ask: () => void;
}

/** What one connection ended with, which decides what happens next. */
type StreamEnd = 'dropped' | 'finished' | 'signed-out' | 'not-found';

const isFinished = (order: Order) => order.status === 'DELIVERED' || order.status === 'CANCELLED';

/**
 * Follows one order on the server's event stream until the order is finished or `stop` is
 * called.
 *
 * When the connection drops it is opened again after 1 s, 2 s, 5 s and then every 10 s, or
 * at once with `retryNow` (the browser is back online). If it stays down for ten seconds,
 * the order is asked for the ordinary way every ten seconds until the stream is back, and
 * `onBehind` says so: the ticket is never left showing old news as if it were new.
 */
export function followOrder({ open, onOrder, onBehind, ask }: OrderFollowing): {
  retryNow: () => void;
  stop: () => void;
} {
  const isNews = createNewsFilter();
  let stopped = false;
  let request: AbortController | null = null;
  let failures = 0;
  // False from a request being sent until its answer starts.
  let answered = false;
  let steady: Timer;
  let retry: Timer;
  let silence: Timer;
  // Runs from the first failure until the stream is back; when it fires, the fallback starts.
  let behind: Timer;
  let poll: Timer;

  const stopFallback = () => {
    clearTimeout(behind);
    clearInterval(poll);
    behind = undefined;
  };

  const streamIsBack = () => {
    // A stream that ends straight after each first event must not be reopened every second:
    // the waits grow until one has stayed up for a while.
    steady ??= setTimeout(() => {
      failures = 0;
    }, STEADY_AFTER_MS);
    stopFallback();
    onBehind(false);
  };

  const streamIsDown = () => {
    if (behind !== undefined) return;
    behind = setTimeout(() => {
      onBehind(true);
      ask();
      poll = setInterval(ask, FALLBACK_POLL_MS);
    }, BEHIND_AFTER_MS);
  };

  /** One connection, from opening it to its end. */
  const read = async (signal: AbortSignal): Promise<StreamEnd> => {
    // No answer at all is a dead connection too; without this the browser may wait minutes.
    silence = setTimeout(() => request?.abort(), OPEN_LIMIT_MS);
    const response = await open(signal);
    answered = true;
    if (response.status === 401) return 'signed-out';
    if (response.status === 404) return 'not-found';
    // Anything else that is not a stream (too many open, a server still starting) is tried again.
    if (!response.ok || !response.body) return 'dropped';

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      // Whatever the server writes, a keep-alive comment included, shows the connection is
      // alive. One that says nothing for too long is given up and opened again.
      clearTimeout(silence);
      silence = setTimeout(() => request?.abort(), SILENCE_LIMIT_MS);
      const { done, value } = await reader.read();
      if (done || stopped) return 'dropped';
      buffer += decoder.decode(value, { stream: true });
      const taken = takeOrderEvents(buffer);
      buffer = taken.rest;
      for (const event of taken.events) {
        if (event.type === 'error') return event.code === 'UNAUTHENTICATED' ? 'signed-out' : 'dropped';
        streamIsBack();
        if (isNews(event.id)) onOrder(event.order);
        if (isFinished(event.order)) return 'finished';
      }
    }
  };

  const connect = async () => {
    if (stopped || request) return;
    clearTimeout(retry);
    answered = false;
    request = new AbortController();
    let end: StreamEnd = 'dropped';
    try {
      end = await read(request.signal);
    } catch {
      // Could not be opened, broke off, or went silent: all are a dropped connection.
    }
    clearTimeout(silence);
    clearTimeout(steady);
    steady = undefined;
    // Lets go of a response that was left before its end.
    request.abort();
    request = null;
    if (stopped) return;
    if (end === 'dropped') {
      streamIsDown();
      retry = setTimeout(() => void connect(), retryDelayMs(failures));
      failures += 1;
      return;
    }
    // Nothing more will come: the order is finished, is not this person's, or the token is
    // no longer accepted. An ordinary request meets the same refusal of a token, and that is
    // where the app signs the person out.
    stopped = true;
    stopFallback();
    // Nothing is being reconnected any more, so the note that says so comes down.
    onBehind(false);
    if (end === 'signed-out') ask();
  };

  void connect();

  return {
    retryNow: () => {
      failures = 0;
      // A request sent before the network came back may never be answered: start over.
      if (request && !answered) request.abort();
      else void connect();
    },
    stop: () => {
      stopped = true;
      request?.abort();
      clearTimeout(retry);
      clearTimeout(silence);
      clearTimeout(steady);
      stopFallback();
    },
  };
}
