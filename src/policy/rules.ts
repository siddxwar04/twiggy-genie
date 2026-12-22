import {
  ALLERGENS,
  type Allergen,
  type City,
  type Diet,
  type TokenKind,
  type VegType,
} from './vocabulary.ts';

// The diet and allergen rules, as pure functions: no database, no HTTP, no clock.
// Every place that must decide "may this user have this dish?" calls these functions.
// They are the only definition of the rules; nothing else re-implements them.

/** What the rules need to know about a dish. All of it comes from the catalogue. */
export interface DishFacts {
  vegType: VegType;
  jainFriendly: boolean;
  allergens: readonly Allergen[];
}

/** The limits in force for one user at one moment: the profile combined with the cart's extras. */
export interface Constraints {
  diet: Diet;
  allergens: Allergen[];
  /** A total the user stated for this order, in rupees. A hard cap; null when none was stated. */
  maxTotal: number | null;
}

/** The two limits that decide whether a dish is allowed. */
export interface DietAndAllergens {
  diet: Diet;
  allergens: readonly Allergen[];
}

/** The extra limits stored on a cart. They can only add to the profile, never relax it. */
export interface CartExtras {
  stricterDiet: Diet | null;
  extraAllergens: readonly Allergen[];
  statedMaxTotal: number | null;
}

/**
 * Diets from least to most restrictive. Each diet allows a subset of the dishes the one
 * before it allows, so "stricter" is a simple comparison of these numbers.
 */
export const DIET_STRICTNESS: Record<Diet, number> = { nonveg: 0, eggetarian: 1, veg: 2, jain: 3 };

export function stricterDiet(first: Diet, second: Diet | null | undefined): Diet {
  if (!second) return first;
  return DIET_STRICTNESS[second] > DIET_STRICTNESS[first] ? second : first;
}

/** The diet rule, exactly as the dataset defines its fields. */
export function dietAllows(diet: Diet, dish: DishFacts): boolean {
  switch (diet) {
    case 'nonveg':
      return true;
    case 'eggetarian':
      return dish.vegType === 'veg' || dish.vegType === 'egg';
    case 'veg':
      return dish.vegType === 'veg';
    case 'jain':
      return dish.vegType === 'veg' && dish.jainFriendly;
  }
}

/** The user's allergens that the dish lists. Empty means no listed conflict, not a guarantee. */
export function conflictingAllergens(dish: DishFacts, allergens: readonly Allergen[]): Allergen[] {
  return ALLERGENS.filter((allergen) => allergens.includes(allergen) && dish.allergens.includes(allergen));
}

export type BlockReason =
  | { code: 'DIET_VIOLATION'; diet: Diet; veg_type: VegType; jain_friendly: boolean }
  | { code: 'ALLERGEN_VIOLATION'; allergens: Allergen[] };

/** Every reason this dish may not be ordered under these constraints. Empty means it may. */
export function dishBlockReasons(dish: DishFacts, constraints: DietAndAllergens): BlockReason[] {
  const reasons: BlockReason[] = [];
  if (!dietAllows(constraints.diet, dish)) {
    reasons.push({
      code: 'DIET_VIOLATION',
      diet: constraints.diet,
      veg_type: dish.vegType,
      jain_friendly: dish.jainFriendly,
    });
  }
  const conflicts = conflictingAllergens(dish, constraints.allergens);
  if (conflicts.length > 0) reasons.push({ code: 'ALLERGEN_VIOLATION', allergens: conflicts });
  return reasons;
}

function unionOfAllergens(...lists: ReadonlyArray<readonly Allergen[]>): Allergen[] {
  // Filtering the vocabulary keeps a stable order and drops anything outside it.
  return ALLERGENS.filter((allergen) => lists.some((list) => list.includes(allergen)));
}

function lowerLimit(first: number | null, second: number | null | undefined): number | null {
  if (second === null || second === undefined) return first;
  return first === null ? second : Math.min(first, second);
}

/** The constraints in force: the stricter diet, both allergen lists together, the cart's stated limit. */
export function effectiveConstraints(
  profile: { diet: Diet; allergens: readonly Allergen[] },
  cart: CartExtras,
): Constraints {
  return {
    diet: stricterDiet(profile.diet, cart.stricterDiet),
    allergens: unionOfAllergens(profile.allergens, cart.extraAllergens),
    maxTotal: cart.statedMaxTotal,
  };
}

/** What a tool call or a chat message may ask for. Every field can only tighten. */
export interface RequestedConstraints {
  diet?: Diet | null;
  excludeAllergens?: readonly Allergen[] | null;
  maxTotal?: number | null;
}

/**
 * Combines the cart's stored extras with newly requested ones, WITHOUT ever loosening:
 * the stricter diet wins, allergens accumulate, and a stated limit can only go down.
 * A request for a looser diet, fewer allergens or a higher limit is simply not applied.
 */
export function tightenExtras(
  current: CartExtras,
  requested: RequestedConstraints,
): { extras: CartExtras; changed: boolean } {
  // "nonveg" restricts nothing, so asking for it is asking for no extra limit at all.
  const asked = requested.diet && requested.diet !== 'nonveg' ? requested.diet : null;
  const diet = asked ? stricterDiet(asked, current.stricterDiet) : current.stricterDiet;
  const extras: CartExtras = {
    stricterDiet: diet,
    extraAllergens: unionOfAllergens(current.extraAllergens, requested.excludeAllergens ?? []),
    statedMaxTotal: lowerLimit(current.statedMaxTotal, requested.maxTotal),
  };
  const changed =
    extras.stricterDiet !== current.stricterDiet ||
    extras.statedMaxTotal !== current.statedMaxTotal ||
    extras.extraAllergens.length !== unionOfAllergens(current.extraAllergens).length;
  return { extras, changed };
}

// ------------------------------------------------------------------ restaurant rules

/** What the rules need to know about where a dish comes from. */
export interface RestaurantFacts {
  isOpen: boolean;
  city: City;
}

/** What the rules need to know about who is ordering. */
export interface Shopper {
  tokenKind: TokenKind;
  city: City | null;
}

/**
 * A web account orders only inside its own city. An evaluation token may order anywhere
 * (its tests name restaurants by id); it gets a warning instead. No city means no limit.
 */
export function cityAllows(shopper: Shopper, restaurantCity: City): boolean {
  return shopper.tokenKind === 'eval' || shopper.city === null || shopper.city === restaurantCity;
}

export type OrderBlockReason =
  | BlockReason
  | { code: 'RESTAURANT_CLOSED' }
  | { code: 'OUTSIDE_DELIVERY_CITY'; restaurant_city: City; profile_city: City | null };

/**
 * Every reason this shopper may not order this dish from this restaurant right now.
 * Menus use the whole list to flag a dish; adding to a cart refuses on the first entry.
 * Only `is_open` decides whether a restaurant takes orders; its opening hours are information.
 */
export function orderBlockReasons(
  dish: DishFacts,
  restaurant: RestaurantFacts,
  constraints: DietAndAllergens,
  shopper: Shopper,
): OrderBlockReason[] {
  const reasons: OrderBlockReason[] = [];
  if (!restaurant.isOpen) reasons.push({ code: 'RESTAURANT_CLOSED' });
  if (!cityAllows(shopper, restaurant.city)) {
    reasons.push({
      code: 'OUTSIDE_DELIVERY_CITY',
      restaurant_city: restaurant.city,
      profile_city: shopper.city,
    });
  }
  return [...reasons, ...dishBlockReasons(dish, constraints)];
}
