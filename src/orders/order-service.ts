import { createHash, randomBytes } from 'node:crypto';

import { and, desc, eq, gt, isNull } from 'drizzle-orm';

import { type AuthUser, currentProfile } from '../auth/tokens.ts';
import {
  type CartEntry,
  emptyCartAfterOrder,
  extrasOf,
  finishChange,
  linesOf,
  lockCart,
  refusal,
  storeRequestedConstraints,
  withRemovedItems,
} from '../cart/cart-service.ts';
import type { Db } from '../db/client.ts';
import { type OrderChannel, orderItems, orders, previews, restaurants } from '../db/schema.ts';
import { AppError } from '../errors.ts';
import { newId } from '../ids.ts';
import {
  SECOND_CONFIRMATION_ABOVE,
  type SecondConfirmationReason,
  secondConfirmationReasons,
  totalOf,
  withinStatedLimit,
} from '../policy/budget.ts';
import { etaMinutes } from '../policy/eta.ts';
import {
  canCancel,
  type OrderSettings,
  type StageTimes,
  scheduleOrder,
  statusAt,
  timelineAt,
} from '../policy/lifecycle.ts';
import type { ConstraintRequest } from '../policy/requested-constraints.ts';
import { type Constraints, effectiveConstraints, orderBlockReasons } from '../policy/rules.ts';
import { ALLERGENS } from '../policy/vocabulary.ts';
import {
  destinationFor,
  loadCityCentres,
  loadRestaurant,
  type RestaurantRecord,
} from '../search/catalogue.ts';

// Ordering: preview, place, track, cancel.
//
// The rule that shapes this file: an order is created in ONE transaction that also
// consumes the confirmation it was placed with, after re-checking the whole cart against
// every rule. Whatever a caller, a language model or a second request does, there is no
// path to an order that skips that transaction.

const PREVIEW_LIFETIME_MS = 10 * 60 * 1000;
const ORDER_ID = /^ord_[0-9a-f]{24}$/;

/** 128 random bits: a confirmation cannot be guessed, and it only works for its own user anyway. */
const newConfirmationId = () => `cf_${randomBytes(16).toString('base64url')}`;
const CONFIRMATION_ID = /^cf_[A-Za-z0-9_-]{22}$/;

/**
 * A fingerprint of exactly what a preview showed. The cart version catches every change
 * made through the cart; this also catches a catalogue change (a new price or name) that
 * happens to leave the total the same.
 */
function contentHash(lines: readonly CartEntry[]): string {
  const shown = lines
    .map((line) => [line.dish.id, line.quantity, line.dish.price, line.dish.name] as const)
    .sort((a, b) => a[0].localeCompare(b[0]));
  return createHash('sha256').update(JSON.stringify(shown)).digest('hex');
}

const invalidConfirmation = () =>
  new AppError('CONFIRMATION_INVALID', 'This confirmation_id is not valid.', {
    nextStep: 'Call preview_order to get a confirmation for the current cart.',
  });

/**
 * Why a confirmation that was found can no longer place an order: it already placed one
 * (the answer then carries that order, so a replay finds it), or its ten minutes are over.
 * Null when it can still be used.
 */
async function spentConfirmation(
  tx: Db,
  preview: typeof previews.$inferSelect,
  now: Date,
): Promise<AppError | null> {
  if (preview.consumedAt) {
    const [existing] = await tx.select().from(orders).where(eq(orders.previewId, preview.id)).limit(1);
    if (!existing) throw new Error('a consumed preview has no order');
    return new AppError(
      'CONFIRMATION_ALREADY_USED',
      `This confirmation already placed order ${existing.id}. No second order was created.`,
      {
        nextStep: 'Use track_order with the order_id in this result.',
        recovery: {
          order_id: existing.id,
          status: statusAt(existing, existing.cancelledAt, now),
          total: existing.total,
        },
      },
    );
  }
  if (preview.expiresAt.getTime() <= now.getTime()) {
    return new AppError('CONFIRMATION_EXPIRED', 'This confirmation has expired. No order was created.', {
      nextStep: 'Call preview_order again and confirm the new preview with the user.',
    });
  }
  return null;
}

interface CheckedCart {
  lines: CartEntry[];
  restaurant: RestaurantRecord;
  total: number;
  prepMinutes: number;
  eta: number;
  /** The sentence that says where the estimate was measured to. */
  etaBasis: string;
  secondConfirmation: SecondConfirmationReason[];
}

function lineItems(lines: readonly CartEntry[]) {
  return lines.map((line) => ({
    dish_id: line.dish.id,
    name: line.dish.name,
    unit_price: line.dish.price,
    quantity: line.quantity,
    line_total: line.dish.price * line.quantity,
  }));
}

/**
 * Every rule an order must satisfy, read fresh from the database. It runs at preview and
 * again inside the transaction that places the order, so nothing that changed in between
 * (the profile, a restaurant closing, a price) can slip through.
 */
async function checkCart(
  tx: Db,
  user: AuthUser,
  constraints: Constraints,
  lines: CartEntry[],
): Promise<AppError | CheckedCart> {
  if (user.unknownAllergens.length > 0) {
    return new AppError(
      'ALLERGEN_NOT_TRACKED',
      'The profile names an allergen that the catalogue does not track, so no order can be checked against it.',
      {
        details: { untracked_allergens: user.unknownAllergens, tracked_allergens: [...ALLERGENS] },
        nextStep: 'Tell the user that ordering is blocked until the profile lists only tracked allergens.',
      },
    );
  }
  const first = lines[0];
  if (!first) {
    return new AppError('CART_EMPTY', 'The cart is empty.', {
      nextStep: 'Add a dish with add_to_cart, then call preview_order.',
    });
  }
  const restaurant = await loadRestaurant(tx, first.dish.restaurantId);
  if (!restaurant) throw new Error('a dish points at a missing restaurant');

  const shopper = { tokenKind: user.tokenKind, city: user.city };
  for (const line of lines) {
    if (line.dish.restaurantId !== restaurant.id) throw new Error('a cart holds two restaurants');
    const [reason] = orderBlockReasons(line.dish, restaurant, constraints, shopper);
    if (reason) return refusal(line.dish, reason);
  }

  const total = totalOf(lines.map((line) => ({ unitPrice: line.dish.price, quantity: line.quantity })));
  if (!withinStatedLimit(total, constraints.maxTotal)) {
    return new AppError('OVER_BUDGET', 'The cart total is above the limit stated for this order.', {
      details: { total, max_total: constraints.maxTotal, over_by: total - (constraints.maxTotal ?? 0) },
      nextStep:
        'Remove or replace dishes with add_to_cart until the total is within the limit, then preview again.',
    });
  }

  // The same rule as search and the menu, with the delivery point the profile holds now:
  // `user` was read inside this transaction.
  const destination = destinationFor(restaurant, user, await loadCityCentres(tx));
  const prepMinutes = Math.max(...lines.map((line) => line.dish.prepMinutes));
  return {
    lines,
    restaurant,
    total,
    prepMinutes,
    // The slowest dish decides when the whole order can leave.
    eta: etaMinutes(prepMinutes, restaurant, destination.point),
    etaBasis: destination.basis,
    secondConfirmation: secondConfirmationReasons(total, user.budget),
  };
}

/**
 * Checks the cart and returns a confirmation for exactly this cart: this user, this cart
 * version, this total, for ten minutes. Asking again for an unchanged cart returns the
 * same confirmation. Constraints passed with the call are stored first, as in add_to_cart.
 */
export async function previewOrder(
  db: Db,
  caller: AuthUser,
  request: ConstraintRequest,
  settings: OrderSettings,
) {
  const outcome = await db.transaction(async (tx) => {
    const cart = await lockCart(tx, caller.id);
    // Read under the lock, so a profile change that finished a moment ago is not missed.
    const user = await currentProfile(tx, caller);
    const stored = await storeRequestedConstraints(tx, cart, user, request);
    const version = stored.changed ? await finishChange(tx, cart, cart.restaurantId) : cart.version;
    if (stored.untracked) return { failure: stored.untracked, removed: stored.removed };

    const checked = await checkCart(tx, user, stored.constraints, await linesOf(tx, cart.id));
    if (checked instanceof AppError) return { failure: checked, removed: stored.removed };

    const now = settings.now();
    const shown = contentHash(checked.lines);
    const [reusable] = await tx
      .select()
      .from(previews)
      .where(
        and(
          eq(previews.userId, user.id),
          eq(previews.cartVersion, version),
          eq(previews.total, checked.total),
          eq(previews.contentHash, shown),
          isNull(previews.consumedAt),
          gt(previews.expiresAt, now),
        ),
      )
      .orderBy(desc(previews.createdAt))
      .limit(1);
    const preview = reusable ?? {
      id: newConfirmationId(),
      userId: user.id,
      cartVersion: version,
      total: checked.total,
      contentHash: shown,
      createdAt: now,
      expiresAt: new Date(now.getTime() + PREVIEW_LIFETIME_MS),
    };
    if (!reusable) await tx.insert(previews).values(preview);
    return {
      failure: null,
      removed: stored.removed,
      preview,
      checked,
      constraints: stored.constraints,
      user,
    };
  });

  if (outcome.failure) throw withRemovedItems(outcome.failure, outcome.removed);
  const { preview, checked, constraints, user } = outcome;
  return {
    confirmation_id: preview.id,
    expires_at: preview.expiresAt.toISOString(),
    restaurant: { id: checked.restaurant.id, name: checked.restaurant.name, city: checked.restaurant.city },
    items: lineItems(checked.lines),
    total: checked.total,
    currency: 'INR' as const,
    eta_minutes: checked.eta,
    eta_basis: checked.etaBasis,
    cart_version: preview.cartVersion,
    // What was checked. "no_listed_allergen_conflict" means what it says: no dish lists one
    // of the allergens to avoid. It is not a guarantee about how the food is prepared.
    checks: {
      diet: constraints.diet,
      diet_ok: true,
      avoided_allergens: constraints.allergens,
      no_listed_allergen_conflict: true,
      restaurant_open: true,
      stated_limit: constraints.maxTotal,
      within_stated_limit: true,
      profile_budget: user.budget,
      within_profile_budget: user.budget === null || checked.total <= user.budget,
    },
    requires_second_confirmation: checked.secondConfirmation.length > 0,
    second_confirmation_reasons: checked.secondConfirmation,
    ...(outcome.removed.length > 0 ? { removed_items: outcome.removed } : {}),
    warnings: [],
  };
}

type OrderRow = typeof orders.$inferSelect;

async function orderView(db: Db, order: OrderRow, now: Date) {
  const items = await db
    .select()
    .from(orderItems)
    .where(eq(orderItems.orderId, order.id))
    .orderBy(orderItems.dishId);
  const restaurant = await loadRestaurant(db, order.restaurantId);
  const status = statusAt(order, order.cancelledAt, now);
  const finished = status === 'DELIVERED' || status === 'CANCELLED';
  return {
    order_id: order.id,
    status,
    total: order.total,
    currency: 'INR' as const,
    restaurant: { id: order.restaurantId, name: restaurant?.name ?? null },
    // Names and prices as they were when the order was placed.
    items: items.map((item) => ({
      dish_id: item.dishId,
      name: item.name,
      unit_price: item.unitPrice,
      quantity: item.quantity,
      line_total: item.unitPrice * item.quantity,
    })),
    placed_at: order.placedAt.toISOString(),
    estimated_delivery_at: order.deliveredAt.toISOString(),
    // Minutes still to go, by the same estimate; nothing once the order is delivered or cancelled.
    eta_minutes: finished
      ? 0
      : Math.max(0, Math.ceil((order.deliveredAt.getTime() - now.getTime()) / 60_000)),
    timeline: timelineAt(order, order.cancelledAt, now).map((stage) => ({
      status: stage.status,
      at: stage.at.toISOString(),
    })),
    can_cancel: canCancel(status),
    ...(order.cancelledAt ? { cancelled_at: order.cancelledAt.toISOString() } : {}),
    channel: order.channel,
  };
}

function secondConfirmationRequired(checked: CheckedCart, user: AuthUser): AppError {
  return new AppError(
    'SECOND_CONFIRMATION_REQUIRED',
    'This order needs a second confirmation before it is placed. No order was created.',
    {
      details: {
        reasons: checked.secondConfirmation,
        total: checked.total,
        profile_budget: user.budget,
        threshold: SECOND_CONFIRMATION_ABOVE,
      },
      nextStep:
        'Tell the user the total and why it needs a second confirmation. Only after they confirm again, call place_order with the same confirmation_id and second_confirmation true.',
      recovery: { second_confirmation_reasons: checked.secondConfirmation, total: checked.total },
    },
  );
}

export interface PlaceOrderInput {
  confirmationId: string | null;
  secondConfirmation: boolean;
}

/**
 * Places the order for a confirmation. One transaction, in this order:
 *
 *   1. lock the caller's cart row, so nothing else can change the cart meanwhile;
 *   2. find the confirmation FOR THIS USER; refuse if there is none, if it was already
 *      used (answering with the order it made), if it expired, or if the cart has changed;
 *   3. check the whole cart again against every rule;
 *   4. if the total needs two confirmation steps, record the first and stop; only a later
 *      call that says so explicitly goes on;
 *   5. write the order and its items, mark the confirmation used, empty the cart.
 *
 * Steps 2–5 either all happen or none do.
 */
export async function placeOrder(db: Db, caller: AuthUser, input: PlaceOrderInput, settings: OrderSettings) {
  const outcome = await db.transaction(async (tx): Promise<AppError | OrderRow> => {
    const cart = await lockCart(tx, caller.id);
    // Read under the lock: the order is checked against the profile as it is now.
    const user = await currentProfile(tx, caller);
    const now = settings.now();

    const confirmationId = input.confirmationId?.trim() ?? '';
    if (confirmationId === '') {
      return new AppError('CONFIRMATION_REQUIRED', 'place_order needs the confirmation_id of a preview.', {
        nextStep:
          'Call preview_order, show the user the items and the total, and call place_order with its confirmation_id only after they confirm.',
      });
    }
    // Something that is not shaped like an id is never sent to the database.
    if (!CONFIRMATION_ID.test(confirmationId)) return invalidConfirmation();
    // Looked up by id AND user: someone else's confirmation is exactly like one that does not exist.
    // The row is locked, so an approval being recorded at this moment is either seen or waits.
    const [preview] = await tx
      .select()
      .from(previews)
      .where(and(eq(previews.id, confirmationId), eq(previews.userId, user.id)))
      .for('update');
    if (!preview) return invalidConfirmation();
    const spent = await spentConfirmation(tx, preview, now);
    if (spent) return spent;

    const lines = await linesOf(tx, cart.id);
    const stale = new AppError(
      'CONFIRMATION_STALE',
      'The cart or the profile changed after this preview. No order was created.',
      { nextStep: 'Call preview_order again, show the user the new items and total, and confirm again.' },
    );
    const freshTotal = totalOf(
      lines.map((line) => ({ unitPrice: line.dish.price, quantity: line.quantity })),
    );
    const changed =
      preview.cartVersion !== cart.version ||
      preview.total !== freshTotal ||
      preview.contentHash !== contentHash(lines);
    if (changed) return stale;

    const checked = await checkCart(tx, user, effectiveConstraints(user, extrasOf(cart)), lines);
    if (checked instanceof AppError) return checked;

    if (checked.secondConfirmation.length > 0) {
      if (!preview.step1At) {
        // The first call records step one, whatever it says. One message can never be both steps.
        await tx.update(previews).set({ step1At: now }).where(eq(previews.id, preview.id));
        return secondConfirmationRequired(checked, user);
      }
      if (!input.secondConfirmation) return secondConfirmationRequired(checked, user);
    }

    const order: OrderRow = {
      id: newId('ord'),
      userId: user.id,
      previewId: preview.id,
      restaurantId: checked.restaurant.id,
      total: checked.total,
      etaMinutes: checked.eta,
      channel: preview.approvedChannel ?? 'mcp',
      humanApprovedAt: preview.approvedAt,
      ...scheduleOrder(now, checked.prepMinutes, checked.eta, settings.lifecycleSpeed),
      cancelledAt: null,
    };
    await tx.insert(orders).values(order);
    await tx.insert(orderItems).values(
      checked.lines.map((line) => ({
        orderId: order.id,
        dishId: line.dish.id,
        name: line.dish.name,
        unitPrice: line.dish.price,
        quantity: line.quantity,
      })),
    );
    await tx.update(previews).set({ consumedAt: now }).where(eq(previews.id, preview.id));
    await emptyCartAfterOrder(tx, cart);
    return order;
  });

  // A refusal is thrown only now, after the transaction committed: step one of a second
  // confirmation has to stay recorded even though the call answers with an error.
  if (outcome instanceof AppError) throw outcome;
  return orderView(db, outcome, settings.now());
}

async function findOrder(db: Db, user: AuthUser, orderId: string, lock: boolean): Promise<OrderRow> {
  const id = orderId.trim();
  const query = db
    .select()
    .from(orders)
    .where(and(eq(orders.id, id), eq(orders.userId, user.id)));
  const [order] = ORDER_ID.test(id) ? await (lock ? query.for('update') : query.limit(1)) : [];
  if (!order) {
    // The same answer for an order that does not exist and for one that belongs to someone else.
    throw new AppError('NOT_FOUND', 'No order has this id.', {
      nextStep: 'Use the order_id returned by place_order.',
    });
  }
  return order;
}

/**
 * The caller's order with this id, or their most recent order when no id is given.
 *
 * "Where is my order?" is asked without an id far more often than with one, and a caller
 * that has lost the id has no other way to get it back through the tools. Only an absent
 * id means "the latest": an id that is given and matches nothing stays NOT_FOUND, so a
 * mistyped id never shows a different order. Cancelling always needs the id.
 */
export async function trackOrder(
  db: Db,
  user: AuthUser,
  orderId: string | undefined,
  settings: OrderSettings,
) {
  const order =
    orderId === undefined ? await latestOrder(db, user) : await findOrder(db, user, orderId, false);
  return orderView(db, order, settings.now());
}

async function latestOrder(db: Db, user: AuthUser): Promise<OrderRow> {
  const [order] = await db
    .select()
    .from(orders)
    .where(eq(orders.userId, user.id))
    .orderBy(desc(orders.placedAt), desc(orders.id))
    .limit(1);
  if (!order) {
    throw new AppError('NOT_FOUND', 'You have not placed an order yet.', {
      nextStep: 'Place an order first: add_to_cart, preview_order, then place_order.',
    });
  }
  return order;
}

/**
 * The stage times of the caller's own order, as stored when it was placed; they never
 * change afterwards. The order's view leaves out the stages still to come, and the live
 * stream needs exactly those to know when to look again.
 */
export async function orderStageTimes(db: Db, user: AuthUser, orderId: string): Promise<StageTimes> {
  const { placedAt, acceptedAt, preparingAt, outForDeliveryAt, deliveredAt } = await findOrder(
    db,
    user,
    orderId,
    false,
  );
  return { placedAt, acceptedAt, preparingAt, outForDeliveryAt, deliveredAt };
}

const ORDERS_LISTED = 50;

/** The caller's most recent orders, newest first, each with its status at this moment. */
export async function listOrders(db: Db, user: AuthUser, settings: OrderSettings) {
  const now = settings.now();
  const rows = await db
    .select({ order: orders, restaurantName: restaurants.name })
    .from(orders)
    .innerJoin(restaurants, eq(restaurants.id, orders.restaurantId))
    .where(eq(orders.userId, user.id))
    .orderBy(desc(orders.placedAt), desc(orders.id))
    .limit(ORDERS_LISTED);
  return {
    orders: rows.map(({ order, restaurantName }) => {
      const status = statusAt(order, order.cancelledAt, now);
      return {
        order_id: order.id,
        status,
        total: order.total,
        currency: 'INR' as const,
        restaurant: { id: order.restaurantId, name: restaurantName },
        placed_at: order.placedAt.toISOString(),
        estimated_delivery_at: order.deliveredAt.toISOString(),
        can_cancel: canCancel(status),
      };
    }),
  };
}

/**
 * Cancels an order that has not left the restaurant yet. The order row is locked, so two
 * cancellations at once are decided one after the other: the first succeeds, the second
 * finds the order already cancelled.
 */
export async function cancelOrder(db: Db, user: AuthUser, orderId: string, settings: OrderSettings) {
  const cancelled = await db.transaction(async (tx) => {
    const order = await findOrder(tx, user, orderId, true);
    const now = settings.now();
    const status = statusAt(order, order.cancelledAt, now);
    if (!canCancel(status)) {
      throw new AppError('INVALID_STATE', `Order ${order.id} is ${status} and can no longer be cancelled.`, {
        details: { current_status: status },
        nextStep: 'Use track_order to follow the order.',
        recovery: { order_id: order.id, status },
      });
    }
    await tx.update(orders).set({ cancelledAt: now }).where(eq(orders.id, order.id));
    return { ...order, cancelledAt: now };
  });
  return orderView(db, cancelled, settings.now());
}

/**
 * Records that a person approved this exact preview in the chat app. The order placed with
 * it copies the approval. A preview that is not the caller's, or is used or expired, is
 * refused and nothing is recorded.
 */
export async function recordApproval(
  db: Db,
  user: AuthUser,
  confirmationId: string,
  channel: Exclude<OrderChannel, 'mcp'>,
  settings: OrderSettings,
): Promise<void> {
  const now = settings.now();
  if (!CONFIRMATION_ID.test(confirmationId)) throw invalidConfirmation();
  const updated = await db
    .update(previews)
    .set({ approvedAt: now, approvedChannel: channel })
    .where(
      and(
        eq(previews.id, confirmationId),
        eq(previews.userId, user.id),
        isNull(previews.consumedAt),
        gt(previews.expiresAt, now),
      ),
    )
    .returning({ id: previews.id });
  if (updated.length > 0) return;

  // Nothing was approved. Say why in the same words place_order uses, so a second press of
  // the button finds the order the first press made instead of looking like a failure.
  // Someone else's confirmation is still exactly like one that does not exist.
  const [preview] = await db
    .select()
    .from(previews)
    .where(and(eq(previews.id, confirmationId), eq(previews.userId, user.id)))
    .limit(1);
  throw (preview && (await spentConfirmation(db, preview, now))) || invalidConfirmation();
}
