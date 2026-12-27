import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { authenticate } from '../src/auth/tokens.ts';
import { importDataset } from '../src/catalog/import.ts';
import { orders } from '../src/db/schema.ts';
import {
  MAX_STREAMS_FOR_EVERYONE,
  MAX_STREAMS_PER_USER,
  nextStageAt,
  openOrderStreamCount,
  orderEventId,
  streamsAreFull,
} from '../src/http/order-events-routes.ts';
import { followOrder } from '../web/src/lib/order-stream.ts';
import { fixtureCopy } from './fixtures/catalogue.ts';
import { callToolRaw, type Json, startTestApp, type TestApp } from './helpers/test-app.ts';

// The live order stream, GET /api/orders/:id/events, over real HTTP.
//
// The server keeps real time here. A test that needs an order to move writes that order's
// stage times a few hundred milliseconds ahead, exactly where placing an order stores them,
// and then reads the stream until the server ends it. Nothing waits for a fixed time.

let app: TestApp;
beforeAll(async () => {
  app = await startTestApp();
  await importDataset(app.database.db, fixtureCopy());
});
afterAll(async () => {
  await app.close();
});

const NONVEG = { diet: 'nonveg', allergens: [], city: 'Bengaluru' };
const ALL_STATUSES = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
/** Far enough ahead that a stage does not arrive during a test. */
const LATER = 60_000;

/** A user who has just placed an order for one Plain Dosa. It stays PLACED for twenty seconds. */
async function shopperWithOrder() {
  const token = await app.mintToken(NONVEG);
  const user = await authenticate(app.database.db, token);
  if (!user) throw new Error('token did not authenticate');
  const call = async (name: string, args: Json = {}) =>
    (await callToolRaw(app.baseUrl, token, name, args)).structuredContent as Json;
  await call('add_to_cart', { dish_id: 'D9001' });
  const confirmationId = (await call('preview_order')).confirmation_id as string;
  const orderId = (await call('place_order', { confirmation_id: confirmationId })).order_id as string;
  expect(orderId).toMatch(/^ord_/);
  return { token, user, call, confirmationId, orderId };
}

/** Moves the stages still to come: each is given as milliseconds from now. */
async function stagesIn(
  orderId: string,
  ms: { accepted: number; preparing: number; out: number; delivered: number },
) {
  const at = (fromNow: number) => new Date(Date.now() + fromNow);
  await app.database.db
    .update(orders)
    .set({
      acceptedAt: at(ms.accepted),
      preparingAt: at(ms.preparing),
      outForDeliveryAt: at(ms.out),
      deliveredAt: at(ms.delivered),
    })
    .where(eq(orders.id, orderId));
}

const eventsUrl = (orderId: string) => `${app.baseUrl}/api/orders/${orderId}/events`;
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

interface StreamedEvent {
  /** The `id:` line of the event, when it has one. */
  lineId: string | null;
  type: string;
  data: Json;
}

const openStops: AbortController[] = [];
afterEach(async () => {
  for (const stop of openStops.splice(0)) stop.abort();
  // Every test leaves the server with no stream open, so one test's count is not another's.
  await vi.waitFor(() => expect(openOrderStreamCount()).toBe(0));
});

/** Opens the stream and reads it one event at a time, as the web app does: fetch, not EventSource. */
async function follow(token: string, orderId: string) {
  const stop = new AbortController();
  openStops.push(stop);
  const response = await fetch(eventsUrl(orderId), { headers: bearer(token), signal: stop.signal });
  expect(response.status).toBe(200);
  if (!response.body) throw new Error('the stream has no body');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  /** The next event, or null once the server has ended the stream. Comment lines are skipped. */
  const next = async (): Promise<StreamedEvent | null> => {
    for (;;) {
      const end = buffer.indexOf('\n\n');
      if (end < 0) {
        const { done, value } = await reader.read();
        if (done) return null;
        buffer += decoder.decode(value, { stream: true });
        continue;
      }
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const type = /^event: (.+)$/m.exec(block)?.[1];
      const data = /^data: (.+)$/m.exec(block)?.[1];
      if (type && data) {
        return { lineId: /^id: (.+)$/m.exec(block)?.[1] ?? null, type, data: JSON.parse(data) as Json };
      }
    }
  };

  /** Everything up to the end of the stream. */
  const rest = async () => {
    const events: StreamedEvent[] = [];
    for (let event = await next(); event; event = await next()) events.push(event);
    return events;
  };

  return { response, next, rest, stop: () => stop.abort() };
}

const logged = () => app.logLines.map((line) => JSON.parse(line) as Json);

describe('opening the order stream', () => {
  it('answers 401 without a valid token, and opens no stream', async () => {
    const { orderId } = await shopperWithOrder();
    for (const headers of [{}, bearer('tg_not-a-real-token')]) {
      const response = await fetch(eventsUrl(orderId), { headers });
      expect(response.status).toBe(401);
      expect(response.headers.get('content-type')).toContain('application/json');
      expect(((await response.json()) as Json).error.code).toBe('UNAUTHENTICATED');
    }
    expect(openOrderStreamCount()).toBe(0);
  });

  it('invariant 1: another user’s order answers the same 404 as an unknown id, and no stream', async () => {
    const owner = await shopperWithOrder();
    const other = await shopperWithOrder();

    const theirs = await fetch(eventsUrl(owner.orderId), { headers: bearer(other.token) });
    const unknown = await fetch(eventsUrl(`ord_${'0'.repeat(24)}`), { headers: bearer(other.token) });
    expect(theirs.status).toBe(404);
    expect(theirs.headers.get('content-type')).toContain('application/json');
    const theirsBody = (await theirs.json()) as Json;
    expect(theirsBody.error.code).toBe('NOT_FOUND');
    // Nothing in the answer tells the two cases apart.
    expect(theirsBody).toEqual(await unknown.json());
    expect(JSON.stringify(theirsBody)).not.toContain(owner.orderId);
    expect(openOrderStreamCount(other.user.id)).toBe(0);
  });

  it('sends the order as it stands in the first event, with the headers of an event stream', async () => {
    const { token, call, orderId } = await shopperWithOrder();
    const stream = await follow(token, orderId);
    expect(stream.response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(stream.response.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(stream.response.headers.get('x-accel-buffering')).toBe('no');

    const first = await stream.next();
    expect(first?.type).toBe('status');
    const tracked = await call('track_order', { order_id: orderId });
    // The whole view the orders service gives, not a summary: a reconnect needs no other request.
    for (const field of ['order_id', 'status', 'total', 'restaurant', 'items', 'placed_at', 'timeline']) {
      expect(first?.data.order[field]).toEqual(tracked[field]);
    }
    expect(first?.data.order).toMatchObject({ order_id: orderId, status: 'PLACED', can_cancel: true });
  });

  it('gives an order that is already delivered one event, and then the end', async () => {
    const { token, orderId } = await shopperWithOrder();
    await stagesIn(orderId, { accepted: -4, preparing: -3, out: -2, delivered: -1 });
    const events = await (await follow(token, orderId)).rest();
    expect(events.map((event) => event.data.order.status)).toEqual(['DELIVERED']);
  });
});

describe('following an order', () => {
  it('delivers every later status in order up to DELIVERED, then ends the stream', async () => {
    const { token, orderId } = await shopperWithOrder();
    await stagesIn(orderId, { accepted: 400, preparing: 650, out: 900, delivered: 1150 });
    const events = await (await follow(token, orderId)).rest();

    expect(events.every((event) => event.type === 'status')).toBe(true);
    expect(events.map((event) => event.data.order.status)).toEqual(ALL_STATUSES);
    const last = events.at(-1)?.data.order;
    expect(last).toMatchObject({ order_id: orderId, status: 'DELIVERED', can_cancel: false, eta_minutes: 0 });
    expect(last.timeline.map((stage: Json) => stage.status)).toEqual(ALL_STATUSES);
  });

  it('delivers CANCELLED for an order cancelled elsewhere, then ends the stream', async () => {
    const { token, call, orderId } = await shopperWithOrder();
    await stagesIn(orderId, { accepted: 400, preparing: LATER, out: LATER, delivered: LATER });
    const stream = await follow(token, orderId);
    expect((await stream.next())?.data.order.status).toBe('PLACED');

    expect((await call('cancel_order', { order_id: orderId })).status).toBe('CANCELLED');
    const events = await stream.rest();
    expect(events.map((event) => event.data.order.status)).toEqual(['CANCELLED']);
    expect(events[0]?.data.order).toMatchObject({ can_cancel: false, eta_minutes: 0 });
    expect(events[0]?.data.order.cancelled_at).toEqual(expect.any(String));
  });

  it('gives every event an id: the same state has the same id, a new state a new one', async () => {
    const { token, orderId } = await shopperWithOrder();
    await stagesIn(orderId, { accepted: 400, preparing: 650, out: LATER, delivered: LATER });

    // Two connections at the same moment, as after a reconnect: the first events say the same thing.
    const one = await follow(token, orderId);
    const again = await follow(token, orderId);
    const first = await one.next();
    const repeated = await again.next();
    expect(first?.data.id).toBe(orderEventId(first?.data.order));
    expect(first?.lineId).toBe(first?.data.id);
    expect(repeated?.data.id).toBe(first?.data.id);

    // A client that remembers the ids it has applied takes each state once from the two streams.
    const applied = new Set([first?.data.id]);
    const news: string[] = [];
    for (const stream of [one, again]) {
      for (let count = 0; count < 2; count += 1) {
        const event = await stream.next();
        if (!event || applied.has(event.data.id)) continue;
        applied.add(event.data.id);
        news.push(event.data.order.status);
      }
    }
    expect(news).toEqual(['ACCEPTED', 'PREPARING']);
  });

  it('stops with an UNAUTHENTICATED error event once the token no longer works', async () => {
    const registered = await fetch(`${app.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'stream@example.test', password: 'correct horse battery', ...NONVEG }),
    });
    const token = ((await registered.json()) as Json).token as string;
    const call = async (name: string, args: Json = {}) =>
      (await callToolRaw(app.baseUrl, token, name, args)).structuredContent as Json;
    await call('add_to_cart', { dish_id: 'D9001' });
    const preview = await call('preview_order');
    const orderId = (await call('place_order', { confirmation_id: preview.confirmation_id })).order_id;
    await stagesIn(orderId, { accepted: 600, preparing: LATER, out: LATER, delivered: LATER });

    const stream = await follow(token, orderId);
    expect((await stream.next())?.data.order.status).toBe('PLACED');
    const loggedOut = await fetch(`${app.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: bearer(token),
    });
    expect(loggedOut.status).toBe(200);

    const events = await stream.rest();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'error', data: { code: 'UNAUTHENTICATED', retryable: false } });
  });
});

describe('what a stream costs the server', () => {
  it('clears its timers and gives back its place when the client disconnects', async () => {
    const { token, user, orderId } = await shopperWithOrder();
    const stream = await follow(token, orderId);
    await stream.next();
    expect(openOrderStreamCount(user.id)).toBe(1);

    stream.stop();
    // The count drops in the same step that clears the stream's three timers.
    await vi.waitFor(() => expect(openOrderStreamCount(user.id)).toBe(0));
    const closed = logged().find((line) => line.msg === 'order stream closed' && line.orderId === orderId);
    expect(closed).toMatchObject({ userId: user.id, reason: 'client_gone', ms: expect.any(Number) });
  });

  it('holds no place for clients that leave around the moment the stream starts', async () => {
    const { user, token, orderId } = await shopperWithOrder();
    // Requests given up at slightly different moments: before the order is read, while it is
    // being read, and just after the first event. None may keep a place afterwards.
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const leaving = new AbortController();
      const request = fetch(`${app.baseUrl}/api/orders/${orderId}/events`, {
        headers: { authorization: `Bearer ${token}` },
        signal: leaving.signal,
      }).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, attempt * 2));
      leaving.abort();
      await request;
    }
    await vi.waitFor(() => expect(openOrderStreamCount(user.id)).toBe(0), { timeout: 3000 });
  });

  it('refuses a stream beyond the number for one account, and beyond the number for everyone', () => {
    const limits = { perUser: 3, everyone: 10 };
    expect(streamsAreFull(0, 0, limits)).toBeNull();
    expect(streamsAreFull(2, 9, limits)).toBeNull();
    expect(streamsAreFull(3, 3, limits)).toMatchObject({ limit: 3 });
    expect(streamsAreFull(0, 10, limits)).toMatchObject({ limit: 10 });
    // The real numbers: a few per account, and a bound for all accounts together.
    expect(streamsAreFull(MAX_STREAMS_PER_USER, MAX_STREAMS_PER_USER)).not.toBeNull();
    expect(streamsAreFull(0, MAX_STREAMS_FOR_EVERYONE)).not.toBeNull();
    expect(streamsAreFull(0, MAX_STREAMS_FOR_EVERYONE - 1)).toBeNull();
  });

  it('lets one user hold a few streams and answers 429 beyond that, without touching other users', async () => {
    const { token, user, orderId } = await shopperWithOrder();
    const streams = [];
    for (let count = 0; count < MAX_STREAMS_PER_USER; count += 1) streams.push(await follow(token, orderId));
    expect(openOrderStreamCount(user.id)).toBe(MAX_STREAMS_PER_USER);

    const refused = await fetch(eventsUrl(orderId), { headers: bearer(token) });
    expect(refused.status).toBe(429);
    expect(((await refused.json()) as Json).error).toMatchObject({
      code: 'RATE_LIMITED',
      retryable: true,
      details: { max_open_streams: MAX_STREAMS_PER_USER },
    });
    expect(openOrderStreamCount(user.id)).toBe(MAX_STREAMS_PER_USER);

    const other = await shopperWithOrder();
    expect((await (await follow(other.token, other.orderId)).next())?.type).toBe('status');

    // A place is free again as soon as one of the streams is closed.
    streams[0]?.stop();
    await vi.waitFor(() => expect(openOrderStreamCount(user.id)).toBe(MAX_STREAMS_PER_USER - 1));
    expect((await (await follow(token, orderId)).next())?.type).toBe('status');
  });

  it('invariant 15: logs the opening and the closing with ids and duration, never a token or a confirmation', async () => {
    const { token, user, confirmationId, orderId } = await shopperWithOrder();
    await stagesIn(orderId, { accepted: -4, preparing: -3, out: -2, delivered: -1 });
    await (await follow(token, orderId)).rest();
    await vi.waitFor(() => expect(openOrderStreamCount(user.id)).toBe(0));

    const lines = logged().filter((line) => line.orderId === orderId);
    expect(lines.map((line) => line.msg)).toEqual(['order stream opened', 'order stream closed']);
    expect(lines[0]).toMatchObject({ userId: user.id, status: 'DELIVERED' });
    expect(lines[1]).toMatchObject({ userId: user.id, reason: 'order_finished', ms: expect.any(Number) });
    expect(lines[0]?.requestId).toEqual(expect.any(String));

    const log = app.logLines.join('');
    expect(log).not.toContain(token);
    expect(log).not.toContain(confirmationId);
    expect(log).not.toContain('Bearer');
  });
});

describe('the web app’s follower on the real stream', () => {
  /** Follows an order the way the web app does, with the request it makes, and records what it is told. */
  function followAsTheApp(token: string, orderId: string) {
    const stop = new AbortController();
    openStops.push(stop);
    const applied: string[] = [];
    const asked: string[] = [];
    let requests = 0;
    const follower = followOrder({
      open: (signal) => {
        requests += 1;
        return fetch(eventsUrl(orderId), {
          headers: bearer(token),
          signal: AbortSignal.any([signal, stop.signal]),
        });
      },
      onOrder: (order) => applied.push(order.status),
      onBehind: () => undefined,
      ask: () => asked.push(orderId),
    });
    stop.signal.addEventListener('abort', () => follower.stop());
    return { applied, asked, requests: () => requests };
  }

  it('applies every status once up to DELIVERED and then opens no further connection', async () => {
    const { token, user, orderId } = await shopperWithOrder();
    // The stream sends the status it finds each time it wakes, so a stage that comes and goes while
    // the machine is busy is never sent. The stages are half a second apart to leave room for a slow
    // one: with 250 ms between them a CI run once skipped ACCEPTED.
    await stagesIn(orderId, { accepted: 500, preparing: 1000, out: 1500, delivered: 2000 });
    const followed = followAsTheApp(token, orderId);

    await vi.waitFor(() => expect(followed.applied.at(-1)).toBe('DELIVERED'), { timeout: 8000 });
    expect(followed.applied).toEqual(ALL_STATUSES);
    await vi.waitFor(() => expect(openOrderStreamCount(user.id)).toBe(0));
    expect(followed.requests()).toBe(1);
    expect(followed.asked).toEqual([]);
  });

  it('stops when the person is signed out mid-stream, and makes the one ordinary request', async () => {
    const registered = await fetch(`${app.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'follower@example.test', password: 'correct horse battery', ...NONVEG }),
    });
    const token = ((await registered.json()) as Json).token as string;
    const call = async (name: string, args: Json = {}) =>
      (await callToolRaw(app.baseUrl, token, name, args)).structuredContent as Json;
    await call('add_to_cart', { dish_id: 'D9001' });
    const preview = await call('preview_order');
    const orderId = (await call('place_order', { confirmation_id: preview.confirmation_id })).order_id;
    await stagesIn(orderId, { accepted: 600, preparing: LATER, out: LATER, delivered: LATER });

    const followed = followAsTheApp(token, orderId);
    await vi.waitFor(() => expect(followed.applied).toEqual(['PLACED']));
    await fetch(`${app.baseUrl}/api/auth/logout`, { method: 'POST', headers: bearer(token) });

    await vi.waitFor(() => expect(followed.asked).toEqual([orderId]), { timeout: 5000 });
    expect(followed.applied).toEqual(['PLACED']);
    expect(followed.requests()).toBe(1);
  });
});

describe('when the stream wakes up', () => {
  const at = (seconds: number) => new Date(Date.UTC(2026, 11, 22, 10, 0, seconds));
  const times = {
    placedAt: at(0),
    acceptedAt: at(20),
    preparingAt: at(40),
    outForDeliveryAt: at(900),
    deliveredAt: at(1500),
  };

  it('is the earliest stored stage time still ahead of the clock', () => {
    expect(nextStageAt(times, at(0))).toEqual(at(20));
    expect(nextStageAt(times, at(19))).toEqual(at(20));
    // A stage that is due exactly now has been reached; the next one is waited for.
    expect(nextStageAt(times, at(20))).toEqual(at(40));
    expect(nextStageAt(times, at(41))).toEqual(at(900));
    expect(nextStageAt(times, at(900))).toEqual(at(1500));
  });

  it('is never, once the last stage has passed', () => {
    expect(nextStageAt(times, at(1500))).toBeNull();
    expect(nextStageAt(times, at(9999))).toBeNull();
  });
});
