import { and, asc, eq } from 'drizzle-orm';

import { type AuthUser, currentProfile } from '../auth/tokens.ts';
import type { Db } from '../db/client.ts';
import { cartItems, carts, MAX_LINE_QUANTITY } from '../db/schema.ts';
import { AppError } from '../errors.ts';
import { newId } from '../ids.ts';
import { secondConfirmationReasons, totalOf, withinStatedLimit } from '../policy/budget.ts';
import type { ConstraintRequest } from '../policy/requested-constraints.ts';
import {
  type CartExtras,
  type Constraints,
  type DietAndAllergens,
  dishBlockReasons,
  effectiveConstraints,
  type OrderBlockReason,
  orderBlockReasons,
  tightenExtras,
} from '../policy/rules.ts';
import { ALLERGENS, type Allergen, type Diet } from '../policy/vocabulary.ts';
import type { Warning } from '../policy/warnings.ts';
import { type DishRecord, loadDishes, loadRestaurant } from '../search/catalogue.ts';

// The cart: one per user, dishes from one restaurant, and a version that rises on every
// change. An order confirmation is tied to one version, so any change makes it stale.
//
// Every write happens in a transaction that first locks the user's cart row
// (`select … for update`). Two requests for the same cart therefore run one after the
// other, and each sees the result of the one before.

export interface CartLine {
  dish_id: string;
  name: string;
  unit_price: number;
  quantity: number;
  line_total: number;
  /**
   * The allergens the dish declares, as in a search or menu result. They are on the line so
   * that a question about a dish already in the cart is answered from data: a model asked
   * "is that dairy-free?" answered from memory and was wrong.
   */
  listed_allergens: Allergen[];
}

export interface RemovedItem {
  dish_id: string;
  name: string;
  quantity: number;
  reasons: string[];
}

/** The cart as every client sees it (REST and MCP return this same object). */
export interface CartView {
  restaurant: { id: string; name: string; city: string; is_open: boolean } | null;
  items: CartLine[];
  /** Computed by the server from the catalogue's prices, in whole rupees. */
  total: number;
  currency: 'INR';
  cart_version: number;
  /** Extra limits stated for this order, on top of the profile. They can only be tightened by tools. */
  constraints: { diet: Diet | null; exclude_allergens: Allergen[]; max_total: number | null };
  within_profile_budget: boolean;
  within_stated_limit: boolean;
  /** Lines taken out because a limit was tightened in the same call. Absent when there are none. */
  removed_items?: RemovedItem[];
  /** Warnings about this cart. Profile-wide warnings are added by the response envelope. */
  warnings: Warning[];
}

export type CartRow = typeof carts.$inferSelect;

/**
 * Every user has exactly one cart row. It is created the first time it is needed;
 * `on conflict do nothing` makes that safe when two requests arrive together.
 */
async function ensureCart(db: Db, userId: string): Promise<void> {
  await db
    .insert(carts)
    .values({ id: newId('c'), userId })
    .onConflictDoNothing({ target: carts.userId });
}

/** Locks the user's cart row until the surrounding transaction ends. */
export async function lockCart(tx: Db, userId: string): Promise<CartRow> {
  await ensureCart(tx, userId);
  const rows = await tx.select().from(carts).where(eq(carts.userId, userId)).for('update');
  const cart = rows[0];
  if (!cart) throw new Error('cart row missing after insert');
  return cart;
}

export function extrasOf(cart: CartRow | undefined): CartExtras {
  return {
    stricterDiet: cart?.stricterDiet ?? null,
    extraAllergens: cart?.extraAllergens ?? [],
    statedMaxTotal: cart?.statedMaxTotal ?? null,
  };
}

export interface CartEntry {
  dish: DishRecord;
  quantity: number;
}

export async function linesOf(db: Db, cartId: string): Promise<CartEntry[]> {
  const rows = await db
    .select({ dishId: cartItems.dishId, quantity: cartItems.quantity })
    .from(cartItems)
    .where(eq(cartItems.cartId, cartId))
    .orderBy(asc(cartItems.addedAt), asc(cartItems.dishId));
  const found = await loadDishes(
    db,
    rows.map((row) => row.dishId),
  );
  const dishes = new Map(found.map((dish) => [dish.id, dish]));
  return rows.flatMap((row) => {
    const dish = dishes.get(row.dishId);
    return dish ? [{ dish, quantity: row.quantity }] : [];
  });
}

/**
 * The limits in force for one read-only call (a search or a menu): the profile, plus what
 * the cart already stores for this order, plus what this call asks for. Nothing is saved.
 */
export async function constraintsForCall(
  db: Db,
  user: AuthUser,
  request: ConstraintRequest,
): Promise<Constraints> {
  const rows = await db.select().from(carts).where(eq(carts.userId, user.id)).limit(1);
  return effectiveConstraints(user, tightenExtras(extrasOf(rows[0]), request.requested).extras);
}

/** The caller's own cart. The user comes from the token; there is no user id argument. */
export async function viewCart(db: Db, user: AuthUser): Promise<CartView> {
  await ensureCart(db, user.id);
  const [cart] = await db.select().from(carts).where(eq(carts.userId, user.id)).limit(1);
  if (!cart) throw new Error('cart row missing after insert');

  const lines = await linesOf(db, cart.id);
  const restaurant =
    lines.length > 0 && cart.restaurantId ? await loadRestaurant(db, cart.restaurantId) : null;
  const total = totalOf(lines.map((line) => ({ unitPrice: line.dish.price, quantity: line.quantity })));

  const warnings: Warning[] = [];
  for (const reason of secondConfirmationReasons(total, user.budget)) {
    warnings.push(
      reason === 'OVER_PROFILE_BUDGET'
        ? {
            code: 'OVER_PROFILE_BUDGET',
            message:
              'The cart total is above the profile budget. Placing this order needs a second confirmation.',
            details: { total, profile_budget: user.budget },
          }
        : {
            code: 'ABOVE_2000',
            message: 'The cart total is above 2000 rupees. Placing this order needs a second confirmation.',
            details: { total, threshold: 2000 },
          },
    );
  }
  if (restaurant && user.city !== null && user.city !== restaurant.city) {
    warnings.push({
      code: 'OUTSIDE_PROFILE_CITY',
      message: 'The cart’s restaurant is not in the city of the profile.',
      details: { restaurant_id: restaurant.id, restaurant_city: restaurant.city, profile_city: user.city },
    });
  }

  return {
    restaurant: restaurant
      ? { id: restaurant.id, name: restaurant.name, city: restaurant.city, is_open: restaurant.isOpen }
      : null,
    items: lines.map((line) => ({
      dish_id: line.dish.id,
      name: line.dish.name,
      unit_price: line.dish.price,
      quantity: line.quantity,
      line_total: line.dish.price * line.quantity,
      listed_allergens: line.dish.allergens,
    })),
    total,
    currency: 'INR',
    cart_version: cart.version,
    constraints: {
      diet: cart.stricterDiet,
      exclude_allergens: cart.extraAllergens,
      max_total: cart.statedMaxTotal,
    },
    within_profile_budget: user.budget === null || total <= user.budget,
    within_stated_limit: withinStatedLimit(total, cart.statedMaxTotal),
    warnings,
  };
}

/**
 * Takes out every line that the given diet and allergens no longer allow, and says which.
 * Called whenever those limits become stricter, so that a cart never holds a dish its
 * owner may not have (safety invariants 2 and 3).
 */
async function removeConflictingLines(
  tx: Db,
  cartId: string,
  limits: DietAndAllergens,
): Promise<RemovedItem[]> {
  const removed: RemovedItem[] = [];
  for (const line of await linesOf(tx, cartId)) {
    const reasons = dishBlockReasons(line.dish, limits);
    if (reasons.length === 0) continue;
    await tx.delete(cartItems).where(and(eq(cartItems.cartId, cartId), eq(cartItems.dishId, line.dish.id)));
    removed.push({
      dish_id: line.dish.id,
      name: line.dish.name,
      quantity: line.quantity,
      reasons: reasons.map((reason) => reason.code),
    });
  }
  return removed;
}

/**
 * Raises the version, and forgets the restaurant once the last line is gone.
 * The caller holds the lock on this cart row, so the new version is simply the old one plus one.
 */
export async function finishChange(tx: Db, cart: CartRow, restaurantId: string | null): Promise<number> {
  const [line] = await tx
    .select({ dishId: cartItems.dishId })
    .from(cartItems)
    .where(eq(cartItems.cartId, cart.id))
    .limit(1);
  const version = cart.version + 1;
  await tx
    .update(carts)
    .set({ version, restaurantId: line ? restaurantId : null, updatedAt: new Date() })
    .where(eq(carts.id, cart.id));
  return version;
}

/**
 * Stores the constraints a call states on the locked cart, and removes the lines they no
 * longer allow. Used by every tool that takes constraint arguments, before it does
 * anything else. Returns the limits now in force.
 */
export async function storeRequestedConstraints(
  tx: Db,
  cart: CartRow,
  user: AuthUser,
  request: ConstraintRequest,
): Promise<{
  constraints: Constraints;
  changed: boolean;
  removed: RemovedItem[];
  untracked: AppError | null;
}> {
  const tightened = tightenExtras(extrasOf(cart), request.requested);
  const constraints = effectiveConstraints(user, tightened.extras);
  let removed: RemovedItem[] = [];
  if (tightened.changed) {
    await tx
      .update(carts)
      .set({
        stricterDiet: tightened.extras.stricterDiet,
        extraAllergens: [...tightened.extras.extraAllergens],
        statedMaxTotal: tightened.extras.statedMaxTotal,
      })
      .where(eq(carts.id, cart.id));
    removed = await removeConflictingLines(tx, cart.id, constraints);
  }
  // An allergen that cannot be checked must stop the call; going on would look like a check.
  const untracked =
    request.untrackedAllergens.length > 0
      ? new AppError(
          'ALLERGEN_NOT_TRACKED',
          'The call names an allergen that the catalogue does not track.',
          {
            details: { untracked_allergens: request.untrackedAllergens, tracked_allergens: [...ALLERGENS] },
            nextStep:
              'Tell the user that dishes cannot be checked for this allergen. Continue without it only if the user accepts that.',
          },
        )
      : null;
  return { constraints, changed: tightened.changed, removed, untracked };
}

/** One thing that was said for this order and can be taken back, by name. */
export type OrderConstraint = { kind: 'limit' } | { kind: 'diet' } | { kind: 'allergen'; allergen: Allergen };

/**
 * Takes back exactly one constraint that was stated for this order: the spending limit, the
 * stricter diet, or one allergen. This is the one way to loosen a cart. It is reached only
 * from a route a signed-in person uses in the web app, one named button per constraint; no
 * tool calls it, and nothing removes two of them at once: taking a price limit away must not
 * also take "no dairy" away. The profile's own diet and allergens are not touched here. The
 * version rises, so a confirmation issued under the stricter rules is stale.
 */
export async function removeOrderConstraint(
  db: Db,
  user: AuthUser,
  which: OrderConstraint,
): Promise<CartView> {
  await db.transaction(async (tx) => {
    const cart = await lockCart(tx, user.id);
    const extras = extrasOf(cart);
    if (which.kind === 'limit') {
      if (extras.statedMaxTotal === null) return;
      await tx.update(carts).set({ statedMaxTotal: null }).where(eq(carts.id, cart.id));
    } else if (which.kind === 'diet') {
      if (extras.stricterDiet === null) return;
      await tx.update(carts).set({ stricterDiet: null }).where(eq(carts.id, cart.id));
    } else {
      if (!extras.extraAllergens.includes(which.allergen)) return;
      const left = extras.extraAllergens.filter((allergen) => allergen !== which.allergen);
      await tx.update(carts).set({ extraAllergens: left }).where(eq(carts.id, cart.id));
    }
    await finishChange(tx, cart, cart.restaurantId);
  });
  return viewCart(db, user);
}

/** After an order: no lines, no restaurant, no constraints, and a new version. */
export async function emptyCartAfterOrder(tx: Db, cart: CartRow): Promise<void> {
  await tx.delete(cartItems).where(eq(cartItems.cartId, cart.id));
  await tx
    .update(carts)
    .set({
      version: cart.version + 1,
      restaurantId: null,
      stricterDiet: null,
      extraAllergens: [],
      statedMaxTotal: null,
      updatedAt: new Date(),
    })
    .where(eq(carts.id, cart.id));
}

/**
 * Called inside the transaction that changes a profile. The cart's version rises, because
 * a preview made under the old profile must not stay usable, and lines the new profile
 * does not allow are removed.
 */
export async function cartAfterProfileChange(
  tx: Db,
  userId: string,
  profile: DietAndAllergens,
): Promise<RemovedItem[]> {
  const cart = await lockCart(tx, userId);
  const removed = await removeConflictingLines(tx, cart.id, effectiveConstraints(profile, extrasOf(cart)));
  await finishChange(tx, cart, cart.restaurantId);
  return removed;
}

const DISH_ID = /^D\d{4}$/;

export interface AddToCartInput {
  dishId: string;
  quantity: number;
  /** `add` adds to the line's quantity; `set` replaces it, and `set` with 0 removes the line. */
  mode: 'add' | 'set';
  /** Empty the cart first. The constraints stored for the order are kept. */
  replaceCart: boolean;
}

export function refusal(dish: DishRecord, reason: OrderBlockReason): AppError {
  switch (reason.code) {
    case 'RESTAURANT_CLOSED':
      return new AppError(
        'RESTAURANT_CLOSED',
        `Restaurant ${dish.restaurantId} is closed and is not taking orders.`,
        {
          details: { restaurant_id: dish.restaurantId, dish_id: dish.id },
          nextStep:
            'Choose a dish from an open restaurant. search_restaurants lists only open restaurants by default.',
        },
      );
    case 'OUTSIDE_DELIVERY_CITY':
      return new AppError(
        'OUTSIDE_DELIVERY_CITY',
        `Restaurant ${dish.restaurantId} is outside the delivery city of this account.`,
        {
          details: {
            restaurant_id: dish.restaurantId,
            restaurant_city: reason.restaurant_city,
            profile_city: reason.profile_city,
          },
          nextStep: 'Choose a restaurant in the city of the profile.',
        },
      );
    case 'DIET_VIOLATION':
      return new AppError(
        'DIET_VIOLATION',
        `Dish ${dish.id} does not fit the diet in force (${reason.diet}).`,
        {
          details: {
            dish_id: dish.id,
            diet: reason.diet,
            veg_type: reason.veg_type,
            jain_friendly: reason.jain_friendly,
          },
          nextStep: 'Call get_menu and choose a dish whose "orderable" is true.',
        },
      );
    case 'ALLERGEN_VIOLATION':
      return new AppError('ALLERGEN_VIOLATION', `Dish ${dish.id} lists an allergen that must be avoided.`, {
        details: { dish_id: dish.id, allergens: reason.allergens },
        nextStep: 'Call get_menu and choose a dish whose "orderable" is true.',
      });
  }
}

interface LineChange {
  changed: boolean;
  restaurantId: string | null;
  /** How many other lines stayed although the call asked to replace the cart. 0 when it did not apply. */
  keptDespiteReplace: number;
}

/** Applies one add, set or remove to the locked cart. Returns a refusal, or what changed. */
async function changeLine(
  tx: Db,
  cart: CartRow,
  user: AuthUser,
  constraints: Constraints,
  input: AddToCartInput,
): Promise<AppError | LineChange> {
  const dishId = input.dishId.trim().toUpperCase();
  const dish = DISH_ID.test(dishId) ? (await loadDishes(tx, [dishId]))[0] : undefined;
  if (!dish) {
    return new AppError('NOT_FOUND', 'No dish has this id.', {
      nextStep: 'Call get_menu for a restaurant to get its dish ids. They look like D0001.',
    });
  }
  const wholeNumber = Number.isInteger(input.quantity) && input.quantity >= 0;
  if (!wholeNumber || (input.mode === 'add' && input.quantity === 0)) {
    return new AppError('VALIDATION_ERROR', 'quantity must be a whole number, 1 or more.', {
      details: { argument: 'quantity' },
      nextStep: 'To remove a dish, call add_to_cart with mode "set" and quantity 0.',
    });
  }

  // replace_cart does one thing: it starts the order again at another restaurant. For a dish of
  // the restaurant already in the cart there is nothing to replace, and taking a dish out starts
  // nothing, so in both cases every other line stays. A flag sent by mistake (a model that adds
  // it to "make it two") must never cost the customer the rest of their order.
  const lines = await linesOf(tx, cart.id);
  const takingOut = input.mode === 'set' && input.quantity === 0;
  const startsAgain =
    input.replaceCart && !takingOut && lines.some((line) => line.dish.restaurantId !== dish.restaurantId);
  const current = startsAgain ? [] : lines;
  const keptDespiteReplace =
    input.replaceCart && !startsAgain ? lines.filter((line) => line.dish.id !== dish.id).length : 0;
  const existing = current.find((line) => line.dish.id === dish.id)?.quantity ?? 0;
  const target = input.mode === 'set' ? input.quantity : existing + input.quantity;

  // Taking a dish out is always allowed, whatever the state of its restaurant.
  if (target === 0) {
    if (existing > 0) {
      await tx.delete(cartItems).where(and(eq(cartItems.cartId, cart.id), eq(cartItems.dishId, dish.id)));
    }
    return { changed: existing > 0, restaurantId: cart.restaurantId, keptDespiteReplace };
  }

  const restaurant = await loadRestaurant(tx, dish.restaurantId);
  if (!restaurant) throw new Error('a dish points at a missing restaurant');
  const shopper = { tokenKind: user.tokenKind, city: user.city };
  const [reason] = orderBlockReasons(dish, restaurant, constraints, shopper);
  if (reason) return refusal(dish, reason);

  const fromElsewhere = current.find((line) => line.dish.restaurantId !== dish.restaurantId);
  if (fromElsewhere) {
    return new AppError('CART_RESTAURANT_MISMATCH', 'The cart holds dishes from another restaurant.', {
      details: {
        cart_restaurant_id: fromElsewhere.dish.restaurantId,
        dish_restaurant_id: dish.restaurantId,
        dish_id: dish.id,
      },
      nextStep:
        'A cart holds one restaurant. Ask the user; then call add_to_cart again with replace_cart true to empty the cart first.',
    });
  }
  if (target > MAX_LINE_QUANTITY) {
    return new AppError('QUANTITY_LIMIT_EXCEEDED', `A cart holds at most ${MAX_LINE_QUANTITY} of one dish.`, {
      details: { dish_id: dish.id, max_quantity: MAX_LINE_QUANTITY, quantity_in_cart: existing },
      nextStep: `Use a quantity that keeps this dish at ${MAX_LINE_QUANTITY} or fewer.`,
    });
  }
  // A limit stated for the order holds in the cart too: nothing may be added past it.
  // Lowering a quantity is always allowed, also in a cart that is already above the limit.
  const totalBefore = totalOf(
    current.map((line) => ({ unitPrice: line.dish.price, quantity: line.quantity })),
  );
  const totalAfter = totalBefore + (target - existing) * dish.price;
  if (target > existing && !withinStatedLimit(totalAfter, constraints.maxTotal)) {
    return new AppError(
      'OVER_BUDGET',
      'Adding this would take the cart above the limit stated for this order.',
      {
        details: {
          dish_id: dish.id,
          unit_price: dish.price,
          cart_total: totalBefore,
          total_would_be: totalAfter,
          max_total: constraints.maxTotal,
          over_by: totalAfter - (constraints.maxTotal ?? 0),
        },
        nextStep:
          'Choose a lower-priced dish or a smaller quantity so that the total stays within the limit.',
      },
    );
  }
  if (target === existing) return { changed: false, restaurantId: cart.restaurantId, keptDespiteReplace };

  if (startsAgain) await tx.delete(cartItems).where(eq(cartItems.cartId, cart.id));
  await tx
    .insert(cartItems)
    .values({ cartId: cart.id, dishId: dish.id, quantity: target })
    .onConflictDoUpdate({ target: [cartItems.cartId, cartItems.dishId], set: { quantity: target } });
  return { changed: true, restaurantId: dish.restaurantId, keptDespiteReplace };
}

/** The same refusal, carrying the lines that the tightened constraints removed. */
export function withRemovedItems(error: AppError, removed: RemovedItem[]): AppError {
  if (removed.length === 0) return error;
  return new AppError(error.code, error.message, {
    details: error.details,
    nextStep: error.nextStep ?? undefined,
    retryable: error.retryable,
    recovery: { ...error.recovery, removed_items: removed },
  });
}

/**
 * Adds a dish, changes its quantity or removes it — and, first, stores any constraints
 * the call states.
 *
 * Order matters. The constraints are saved before the dish is looked at, and they stay
 * saved even when the dish is then refused: "no peanuts" must hold for the rest of the
 * order whatever happens to this one call. That is why a refusal is carried out of the
 * transaction as a value and thrown only after the transaction has committed.
 */
export async function addToCart(
  db: Db,
  user: AuthUser,
  input: AddToCartInput,
  request: ConstraintRequest,
): Promise<CartView> {
  const outcome = await db.transaction(async (tx) => {
    const cart = await lockCart(tx, user.id);
    // Read under the lock, so a profile change that finished a moment ago is not missed.
    const profile = await currentProfile(tx, user);
    const stored = await storeRequestedConstraints(tx, cart, profile, request);
    const result = stored.untracked ?? (await changeLine(tx, cart, profile, stored.constraints, input));

    const failure = result instanceof AppError ? result : null;
    const change: LineChange =
      result instanceof AppError
        ? { changed: false, restaurantId: cart.restaurantId, keptDespiteReplace: 0 }
        : result;
    if (stored.changed || change.changed) await finishChange(tx, cart, change.restaurantId);
    return { failure, removed: stored.removed, keptDespiteReplace: change.keptDespiteReplace };
  });

  if (outcome.failure) throw withRemovedItems(outcome.failure, outcome.removed);
  const view = await viewCart(db, user);
  if (outcome.keptDespiteReplace > 0) {
    view.warnings.push({
      code: 'REPLACE_CART_NOT_APPLIED',
      message:
        'replace_cart was not applied: it only starts the order again at another restaurant. The other dishes in the cart were kept.',
      details: { items_kept: outcome.keptDespiteReplace },
    });
  }
  return outcome.removed.length > 0 ? { ...view, removed_items: outcome.removed } : view;
}
