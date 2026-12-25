import { Router } from 'express';

import { authenticate } from '../auth/tokens.ts';
import type { Db } from '../db/client.ts';
import { AppError, toAppError } from '../errors.ts';
import type { Logger } from '../logger.ts';
import { orderStageTimes, trackOrder } from '../orders/order-service.ts';
import type { OrderSettings, StageTimes } from '../policy/lifecycle.ts';
import { currentUser, requireUser } from './account-routes.ts';

// Live order tracking.
//
//   GET /api/orders/:id/events    the order's status, pushed as server-sent events
//
// The status of an order is a comparison of its stored stage times with the clock, so
// nothing has to run in the background to move it. A stream therefore only needs one timer:
// it sleeps until the next stored stage time, asks the orders service where the order
// stands, sends that, and sleeps again. The stream decides nothing; every event is exactly
// what `trackOrder` answers for the caller.

export interface OrderEventsDeps {
  db: Db;
  settings: OrderSettings;
  logger: Logger;
}

/** One account may follow this many orders live at once (a few tabs). */
export const MAX_STREAMS_PER_USER = 3;
/**
 * Streams open for all accounts together. Each costs a few small reads every fifteen seconds;
 * this many stay well inside what one small instance and its database connections carry.
 */
export const MAX_STREAMS_FOR_EVERYONE = 200;
/**
 * A cancellation has no stored time to wait for, so the order is also looked at this often.
 * Each look is a handful of primary-key reads (the token, the order, its items, its
 * restaurant) per open stream: small next to the five-second polling this replaced.
 */
const RECHECK_MS = 15_000;
const HEARTBEAT_MS = 15_000;
/** No stream lives longer than this, whatever the order says. */
const MAX_STREAM_MS = 2 * 60 * 60 * 1000;
/** How long past the estimated delivery a stream may stay open. */
const AFTER_DELIVERY_MS = 60_000;

// How many streams each user has open. The service is one process, so this count is the
// whole truth; after a restart every stream is gone and so is the count.
const openStreams = new Map<string, number>();

/** Open order streams, for one user or for everyone. Tests use it to see a closed stream released. */
export function openOrderStreamCount(userId?: string): number {
  if (userId !== undefined) return openStreams.get(userId) ?? 0;
  let total = 0;
  for (const count of openStreams.values()) total += count;
  return total;
}

/**
 * Why one more stream cannot be opened, or null when it can. One account gets a few; all
 * accounts together get a number the instance can carry, because any token may follow its
 * orders and each open stream reads the order again every few seconds.
 */
export function streamsAreFull(
  openForUser: number,
  openForEveryone: number,
  limits = { perUser: MAX_STREAMS_PER_USER, everyone: MAX_STREAMS_FOR_EVERYONE },
): { message: string; limit: number } | null {
  if (openForUser >= limits.perUser) {
    return { message: 'Too many live order updates are open for this account.', limit: limits.perUser };
  }
  if (openForEveryone >= limits.everyone) {
    return {
      message: 'Live order updates are busy right now. The order can still be read.',
      limit: limits.everyone,
    };
  }
  return null;
}

function releaseStream(userId: string): void {
  const left = (openStreams.get(userId) ?? 1) - 1;
  if (left > 0) openStreams.set(userId, left);
  else openStreams.delete(userId);
}

type OrderView = Awaited<ReturnType<typeof trackOrder>>;

const isFinished = (view: OrderView) => view.status === 'DELIVERED' || view.status === 'CANCELLED';

/**
 * Names what an event shows: the status and the minutes still to go. Two events with the
 * same id say the same thing, so a client that reconnects can drop the one it already has.
 */
export function orderEventId(view: Pick<OrderView, 'status' | 'eta_minutes'>): string {
  return `${view.status}:${view.eta_minutes}`;
}

/** The moment the status next changes by itself: the earliest stored stage time still ahead. */
export function nextStageAt(times: StageTimes, now: Date): Date | null {
  const ahead = [times.acceptedAt, times.preparingAt, times.outForDeliveryAt, times.deliveredAt]
    .map((at) => at.getTime())
    .filter((at) => at > now.getTime());
  return ahead.length > 0 ? new Date(Math.min(...ahead)) : null;
}

export function orderEventsRoutes(deps: OrderEventsDeps): Router {
  const { db, settings, logger } = deps;
  const router = Router();

  // An evaluation token may follow its orders too: the stream only reads.
  router.get('/orders/:id/events', requireUser(db), async (req, res) => {
    const user = currentUser(res);
    const token = String(res.locals.token);

    // Before anything is streamed: an unknown id and someone else's order are the same
    // ordinary 404, decided by the orders service like every other read of an order.
    const first = await trackOrder(db, user, String(req.params.id), settings);
    const orderId = first.order_id;
    // Stored at placement and never changed, so they are read once.
    const times = await orderStageTimes(db, user, orderId);

    // The person may have left while the order was being read. A response that has already
    // closed does not report its closing to a listener added afterwards, so a place taken
    // now might not be given back until the order is finished.
    if (res.closed) return;

    // Counted and checked in one step, with no `await` in between, so two requests arriving
    // together cannot both take the last place.
    const alreadyOpen = openOrderStreamCount(user.id);
    const full = streamsAreFull(alreadyOpen, openOrderStreamCount());
    if (full) {
      throw new AppError('RATE_LIMITED', full.message, {
        retryable: true,
        details: { max_open_streams: full.limit },
        nextStep:
          'Close another page that is following an order, or read the order with GET /api/orders/{id}.',
      });
    }
    openStreams.set(user.id, alreadyOpen + 1);

    // From here on the answer is a stream: an `id:`, an `event:` and a `data:` line per event.
    res.status(200);
    res.setHeader('content-type', 'text/event-stream; charset=utf-8');
    res.setHeader('cache-control', 'no-cache, no-transform');
    // Tells a buffering proxy in front of us to pass each event on at once.
    res.setHeader('x-accel-buffering', 'no');
    res.flushHeaders();

    const openedAt = performance.now();
    let open = true;
    let lastId: string | null = null;
    let nextLook: NodeJS.Timeout | undefined;

    const write = (chunk: string) => {
      if (open) res.write(chunk);
    };
    /** Sends the order as it stands, unless that is exactly what the last event said. */
    const sendStatus = (view: OrderView) => {
      const id = orderEventId(view);
      if (id === lastId) return;
      lastId = id;
      write(`id: ${id}\nevent: status\ndata: ${JSON.stringify({ id, order: view })}\n\n`);
    };
    const sendError = (error: AppError) => {
      const { code, message, retryable } = error;
      write(`event: error\ndata: ${JSON.stringify({ code, message, retryable })}\n\n`);
    };

    /** The one way a stream ends: every timer is cleared and the user's place is given back. */
    const close = (reason: string) => {
      if (!open) return;
      open = false;
      clearTimeout(nextLook);
      clearTimeout(lifetime);
      clearInterval(heartbeat);
      releaseStream(user.id);
      logger.info(
        { userId: user.id, orderId, reason, ms: Math.round(performance.now() - openedAt) },
        'order stream closed',
      );
      res.end();
    };

    /** Sleeps until the next stage is due, but never longer than the regular look. */
    const sleep = () => {
      const now = settings.now();
      const due = nextStageAt(times, now);
      const untilDue = due ? due.getTime() - now.getTime() : RECHECK_MS;
      nextLook = setTimeout(() => void look(), Math.min(untilDue, RECHECK_MS));
    };

    /** Asks where the order stands now, and sends it if that is news. */
    const look = async () => {
      try {
        // The token is checked again each time: after a log-out, or once it has expired,
        // the stream says so and stops instead of going on for someone no longer signed in.
        const caller = await authenticate(db, token);
        if (!open) return;
        if (!caller) {
          sendError(new AppError('UNAUTHENTICATED', 'A valid bearer token is required.'));
          close('signed_out');
          return;
        }
        const view = await trackOrder(db, caller, orderId, settings);
        if (!open) return;
        sendStatus(view);
        if (isFinished(view)) close('order_finished');
        else sleep();
      } catch (error) {
        // The stream has started, so this cannot become an HTTP error any more.
        if (!(error instanceof AppError)) logger.error({ err: error }, 'order stream failed');
        sendError(toAppError(error));
        close('error');
      }
    };

    // `res`, not `req`: the request of a GET is "closed" as soon as it has been read, while
    // the response closes when the person leaves the page or the connection drops.
    res.on('close', () => close('client_gone'));
    // A comment line keeps the connection open through a quiet stretch.
    const heartbeat = setInterval(() => write(': waiting\n\n'), HEARTBEAT_MS);
    const untilDelivered = times.deliveredAt.getTime() - settings.now().getTime();
    const lifetime = setTimeout(
      () => close('lifetime'),
      Math.min(MAX_STREAM_MS, Math.max(0, untilDelivered) + AFTER_DELIVERY_MS),
    );

    logger.info({ userId: user.id, orderId, status: first.status }, 'order stream opened');
    // The first event is the whole order, so a client that reconnects needs no other request.
    sendStatus(first);
    if (isFinished(first)) close('order_finished');
    else sleep();
  });

  return router;
}
