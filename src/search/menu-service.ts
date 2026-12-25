import type { AuthUser } from '../auth/tokens.ts';
import { constraintsForCall } from '../cart/cart-service.ts';
import type { Db } from '../db/client.ts';
import { AppError } from '../errors.ts';
import { type ConstraintRequest, untrackedRequestWarnings } from '../policy/requested-constraints.ts';
import { type Constraints, cityAllows, orderBlockReasons } from '../policy/rules.ts';
import type { Warning } from '../policy/warnings.ts';
import {
  destinationFor,
  dishEta,
  dishSummary,
  loadCityCentres,
  loadDishesOf,
  loadRestaurant,
  type RestaurantRecord,
  restaurantSummary,
} from './catalogue.ts';

// The menu of one restaurant: every dish, each marked with whether THIS caller may order
// it and, if not, why. Nothing is hidden, so a caller can explain a refusal.

const RESTAURANT_ID = /^R\d{3}$/;

export function constraintsEcho(constraints: Constraints) {
  return {
    diet: constraints.diet,
    exclude_allergens: constraints.allergens,
    max_total: constraints.maxTotal,
  };
}

/** Said when an evaluation token looks at a restaurant outside its profile city. */
export function outsideProfileCityWarning(user: AuthUser, restaurant: RestaurantRecord): Warning[] {
  if (user.city === null || user.city === restaurant.city) return [];
  return [
    {
      code: 'OUTSIDE_PROFILE_CITY',
      message: 'This restaurant is not in the city of the profile.',
      details: { restaurant_id: restaurant.id, restaurant_city: restaurant.city, profile_city: user.city },
    },
  ];
}

export async function getMenu(db: Db, user: AuthUser, restaurantId: string, request: ConstraintRequest) {
  const id = restaurantId.trim().toUpperCase();
  const restaurant = RESTAURANT_ID.test(id) ? await loadRestaurant(db, id) : null;
  if (!restaurant) {
    throw new AppError('NOT_FOUND', 'No restaurant has this id.', {
      nextStep: 'Call search_restaurants to get restaurant ids. They look like R001.',
    });
  }

  const [constraints, dishes, centres] = await Promise.all([
    constraintsForCall(db, user, request),
    loadDishesOf(db, [restaurant.id]),
    loadCityCentres(db),
  ]);
  const shopper = { tokenKind: user.tokenKind, city: user.city };
  const destination = destinationFor(restaurant, user, centres);

  const menu = dishes.map((dish) => {
    const reasons: object[] = orderBlockReasons(dish, restaurant, constraints, shopper);
    // A dish that alone costs more than the limit stated for this order cannot be part of it.
    if (constraints.maxTotal !== null && dish.price > constraints.maxTotal) {
      reasons.push({ code: 'OVER_BUDGET', price: dish.price, max_total: constraints.maxTotal });
    }
    return {
      ...dishSummary(dish, dishEta(dish, restaurant, destination)),
      orderable: reasons.length === 0,
      blocked_reasons: reasons,
    };
  });

  return {
    restaurant: {
      ...restaurantSummary(restaurant),
      accepting_orders: restaurant.isOpen && cityAllows(shopper, restaurant.city),
    },
    dishes: menu,
    dish_count: menu.length,
    orderable_count: menu.filter((dish) => dish.orderable).length,
    constraints_applied: constraintsEcho(constraints),
    eta_basis: destination.basis,
    warnings: [...untrackedRequestWarnings(request), ...outsideProfileCityWarning(user, restaurant)],
  };
}
