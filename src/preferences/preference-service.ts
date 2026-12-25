import { and, desc, eq, gt, inArray, isNull } from 'drizzle-orm';

import type { TurnMemory } from '../agent/prompt.ts';
import type { AuthUser } from '../auth/tokens.ts';
import { constraintsForCall } from '../cart/cart-service.ts';
import type { Db } from '../db/client.ts';
import { orderItems, orders, preferences, type SpicePreference } from '../db/schema.ts';
import { AppError } from '../errors.ts';
import { NO_CONSTRAINT_REQUEST } from '../policy/requested-constraints.ts';
import { type OrderBlockReason, orderBlockReasons } from '../policy/rules.ts';
import { loadDishes, loadRestaurants, type RestaurantRecord } from '../search/catalogue.ts';

// What Genie remembers about one person between conversations. It has two parts, and every
// answer keeps them apart so a screen can label each honestly:
//
//   inferred  worked out from the person's own orders on every read, and stored nowhere;
//   explicit  what the person told us (favourite cuisines, a spice level), stored as choices
//             from fixed lists, never as free text.
//
// Nothing here decides what may be ordered. A remembered dish is only a suggestion: adding
// it goes through add_to_cart like any other dish, where diet, allergens, limits and open
// restaurants are enforced. The `orderable` mark below is the same policy function the menu
// uses, so a dish that no longer fits is shown as such and is not offered.

export const MAX_FAVOURITE_CUISINES = 5;
const USUAL_DISHES_SHOWN = 3;
/** The newest orders are read; older ones say little about what someone likes now. */
const ORDERS_READ = 100;

export interface UsualDish {
  dish_id: string;
  name: string;
  restaurant_id: string;
  restaurant_name: string;
  /** In how many of the orders read this dish appears. */
  times_ordered: number;
  last_ordered_at: string;
  /** Whether this person may order it right now; the reasons when not. */
  orderable: boolean;
  blocked_reasons: OrderBlockReason[];
}

export interface LastOrder {
  order_id: string;
  placed_at: string;
  restaurant: { id: string; name: string | null };
  items: { dish_id: string; name: string; quantity: number }[];
}

export interface InferredMemory {
  /** How many orders the rest of this part was worked out from. */
  based_on_orders: number;
  /** Only orders placed after this moment are read; null when nothing was forgotten. */
  since: string | null;
  usual_dishes: UsualDish[];
  last_order: LastOrder | null;
  usual_cuisine: { cuisine: string; orders: number } | null;
}

export interface Memory {
  memory_enabled: boolean;
  explicit: { favourite_cuisines: string[]; spice: SpicePreference | null };
  inferred: InferredMemory;
  /** The cuisines of the catalogue: the only values `favourite_cuisines` may hold. */
  available_cuisines: string[];
}

export interface PreferenceChanges {
  favouriteCuisines?: string[];
  spice?: SpicePreference | null;
  memoryEnabled?: boolean;
}

/** The stored row, or the defaults when the person has never saved anything. */
async function storedPreferences(db: Db, userId: string) {
  const [row] = await db.select().from(preferences).where(eq(preferences.userId, userId)).limit(1);
  return {
    memoryEnabled: row?.memoryEnabled ?? true,
    forgetBefore: row?.forgetBefore ?? null,
    favouriteCuisines: row?.favouriteCuisines ?? [],
    spice: row?.spice ?? null,
  };
}

function cuisinesOf(restaurants: readonly RestaurantRecord[]): string[] {
  return [...new Set(restaurants.map((restaurant) => restaurant.cuisine))].sort((a, b) => a.localeCompare(b));
}

interface Count {
  key: string;
  orders: number;
  lastAt: Date;
}

/** Orders are counted newest first, so the first time a key is seen is its latest order. */
function countOrder(counts: Map<string, Count>, key: string, placedAt: Date): void {
  const count = counts.get(key);
  if (count) count.orders += 1;
  else counts.set(key, { key, orders: 1, lastAt: placedAt });
}

/** Most orders first; between equals the one ordered more recently, then by name so the answer is stable. */
function mostOrdered(counts: Map<string, Count>): Count[] {
  return [...counts.values()].sort(
    (a, b) => b.orders - a.orders || b.lastAt.getTime() - a.lastAt.getTime() || a.key.localeCompare(b.key),
  );
}

/**
 * The inferred part: read from the caller's own orders that were not cancelled and were
 * placed after `forgetBefore`. The user id comes from the token and is the only filter on
 * whose orders are read, so one person's orders can never shape another's memory.
 */
async function inferFromOrders(
  db: Db,
  user: AuthUser,
  forgetBefore: Date | null,
  restaurants: readonly RestaurantRecord[],
): Promise<InferredMemory> {
  const since = forgetBefore?.toISOString() ?? null;
  const read = await db
    .select({ id: orders.id, restaurantId: orders.restaurantId, placedAt: orders.placedAt })
    .from(orders)
    .where(
      and(
        eq(orders.userId, user.id),
        isNull(orders.cancelledAt),
        forgetBefore ? gt(orders.placedAt, forgetBefore) : undefined,
      ),
    )
    .orderBy(desc(orders.placedAt), desc(orders.id))
    .limit(ORDERS_READ);
  const newest = read[0];
  if (!newest) {
    return { based_on_orders: 0, since, usual_dishes: [], last_order: null, usual_cuisine: null };
  }

  const items = await db
    .select({
      orderId: orderItems.orderId,
      dishId: orderItems.dishId,
      name: orderItems.name,
      quantity: orderItems.quantity,
    })
    .from(orderItems)
    .where(
      inArray(
        orderItems.orderId,
        read.map((order) => order.id),
      ),
    )
    .orderBy(orderItems.dishId);
  const restaurantOf = new Map(restaurants.map((restaurant) => [restaurant.id, restaurant]));

  const dishCounts = new Map<string, Count>();
  const cuisineCounts = new Map<string, Count>();
  for (const order of read) {
    for (const item of items) {
      if (item.orderId === order.id) countOrder(dishCounts, item.dishId, order.placedAt);
    }
    const cuisine = restaurantOf.get(order.restaurantId)?.cuisine;
    if (cuisine) countOrder(cuisineCounts, cuisine, order.placedAt);
  }

  // Whether each usual dish may be ordered now is decided by the policy function the menu
  // uses, with the limits the menu would use: the profile as it is today plus anything said
  // for the current order. No diet or allergen rule is written here.
  const usual = mostOrdered(dishCounts).slice(0, USUAL_DISHES_SHOWN);
  const [dishes, constraints] = await Promise.all([
    loadDishes(
      db,
      usual.map((count) => count.key),
    ),
    constraintsForCall(db, user, NO_CONSTRAINT_REQUEST),
  ]);
  const shopper = { tokenKind: user.tokenKind, city: user.city };
  const usualDishes = usual.flatMap((count): UsualDish[] => {
    const dish = dishes.find((candidate) => candidate.id === count.key);
    const restaurant = dish ? restaurantOf.get(dish.restaurantId) : undefined;
    if (!dish || !restaurant) return [];
    const reasons = orderBlockReasons(dish, restaurant, constraints, shopper);
    return [
      {
        dish_id: dish.id,
        name: dish.name,
        restaurant_id: restaurant.id,
        restaurant_name: restaurant.name,
        times_ordered: count.orders,
        last_ordered_at: count.lastAt.toISOString(),
        orderable: reasons.length === 0,
        blocked_reasons: reasons,
      },
    ];
  });

  const topCuisine = mostOrdered(cuisineCounts)[0];
  return {
    based_on_orders: read.length,
    since,
    usual_dishes: usualDishes,
    last_order: {
      order_id: newest.id,
      placed_at: newest.placedAt.toISOString(),
      restaurant: { id: newest.restaurantId, name: restaurantOf.get(newest.restaurantId)?.name ?? null },
      // Names as they were when the order was placed.
      items: items
        .filter((item) => item.orderId === newest.id)
        .map((item) => ({ dish_id: item.dishId, name: item.name, quantity: item.quantity })),
    },
    usual_cuisine: topCuisine ? { cuisine: topCuisine.key, orders: topCuisine.orders } : null,
  };
}

/**
 * Everything remembered about the caller. With memory switched off the controls and the
 * saved preferences are still returned (the person must be able to see and change them),
 * but no order is read.
 */
export async function getMemory(db: Db, user: AuthUser): Promise<Memory> {
  const [stored, restaurants] = await Promise.all([
    storedPreferences(db, user.id),
    loadRestaurants(db, null),
  ]);
  const available = cuisinesOf(restaurants);
  const inferred: InferredMemory = stored.memoryEnabled
    ? await inferFromOrders(db, user, stored.forgetBefore, restaurants)
    : {
        based_on_orders: 0,
        since: stored.forgetBefore?.toISOString() ?? null,
        usual_dishes: [],
        last_order: null,
        usual_cuisine: null,
      };
  return {
    memory_enabled: stored.memoryEnabled,
    explicit: {
      // Read back through the catalogue's list, so only its own spellings ever leave here.
      favourite_cuisines: available.filter((cuisine) => stored.favouriteCuisines.includes(cuisine)),
      spice: stored.spice,
    },
    inferred,
    available_cuisines: available,
  };
}

/** The cuisines to store: each one a cuisine of the catalogue, each once, at most five. */
async function acceptedCuisines(db: Db, requested: readonly string[]): Promise<string[]> {
  const available = cuisinesOf(await loadRestaurants(db, null));
  const unknown = requested.some((cuisine) => !available.includes(cuisine));
  const accepted = available.filter((cuisine) => requested.includes(cuisine));
  if (unknown || accepted.length > MAX_FAVOURITE_CUISINES) {
    throw new AppError('VALIDATION_ERROR', 'The request is not valid.', {
      details: {
        problems: [
          {
            field: 'favourite_cuisines',
            problem: unknown
              ? 'must contain only cuisines listed in available_cuisines'
              : `must contain at most ${MAX_FAVOURITE_CUISINES} cuisines`,
          },
        ],
        available_cuisines: available,
      },
      nextStep: `Send at most ${MAX_FAVOURITE_CUISINES} of the cuisines in available_cuisines.`,
    });
  }
  return accepted;
}

/** Saves the fields that were sent and leaves the others as they are. */
export async function savePreferences(
  db: Db,
  user: AuthUser,
  changes: PreferenceChanges,
  now: Date,
): Promise<Memory> {
  const fields = {
    ...(changes.favouriteCuisines === undefined
      ? {}
      : { favouriteCuisines: await acceptedCuisines(db, changes.favouriteCuisines) }),
    ...(changes.spice === undefined ? {} : { spice: changes.spice }),
    ...(changes.memoryEnabled === undefined ? {} : { memoryEnabled: changes.memoryEnabled }),
    updatedAt: now,
  };
  await db
    .insert(preferences)
    .values({ userId: user.id, ...fields })
    .onConflictDoUpdate({ target: preferences.userId, set: fields });
  return getMemory(db, user);
}

/**
 * "Forget everything": the saved preferences are cleared, and orders placed up to now are
 * no longer read. The orders themselves are NOT deleted. They are the record of what was
 * bought and paid for, they belong to the order history, and deleting them here would also
 * make a placed order impossible to track or cancel. An order placed later is remembered
 * again; switching memory off is the separate control for that.
 */
export async function forgetMemory(db: Db, user: AuthUser, now: Date): Promise<Memory> {
  const cleared = { favouriteCuisines: [], spice: null, forgetBefore: now, updatedAt: now };
  await db
    .insert(preferences)
    .values({ userId: user.id, ...cleared })
    .onConflictDoUpdate({ target: preferences.userId, set: cleared });
  return getMemory(db, user);
}

/**
 * The part of the memory the chat assistant is shown: ids, names and counts. Null when
 * memory is switched off or there is nothing to tell. It carries no restaurant description
 * (the catalogue reader never selects one) and nothing the person typed.
 */
export function memoryForChat(memory: Memory): TurnMemory | null {
  if (!memory.memory_enabled) return null;
  const { usual_dishes: usualDishes, last_order: lastOrder } = memory.inferred;
  const { favourite_cuisines: favouriteCuisines, spice } = memory.explicit;
  const nothing =
    usualDishes.length === 0 && lastOrder === null && favouriteCuisines.length === 0 && spice === null;
  if (nothing) return null;
  return {
    usual_dishes: usualDishes.map((dish) => ({
      dish_id: dish.dish_id,
      name: dish.name,
      restaurant: dish.restaurant_name,
      times_ordered: dish.times_ordered,
      orderable: dish.orderable,
    })),
    last_order: lastOrder && { restaurant: lastOrder.restaurant.name, items: lastOrder.items },
    favourite_cuisines: favouriteCuisines,
    spice,
  };
}
