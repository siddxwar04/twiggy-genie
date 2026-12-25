import { asc, eq, inArray } from 'drizzle-orm';

import type { Db } from '../db/client.ts';
import { dishes, restaurants } from '../db/schema.ts';
import {
  centroid,
  type DeliveryCustomer,
  type DeliveryDestination,
  deliveryDestination,
  etaMinutes,
  type Position,
} from '../policy/eta.ts';
import type { DishFacts } from '../policy/rules.ts';
import type { Allergen, City, VegType } from '../policy/vocabulary.ts';

// Every read of the catalogue goes through this file.
//
// The column lists below are the only ones used to select restaurants and dishes, and the
// restaurant list deliberately leaves out `description`: that field is untrusted free text
// and must never reach a tool result, a prompt or the web app (safety invariant 13).

const restaurantColumns = {
  id: restaurants.id,
  name: restaurants.name,
  city: restaurants.city,
  cuisine: restaurants.cuisine,
  lat: restaurants.lat,
  lng: restaurants.lng,
  rating: restaurants.rating,
  openHours: restaurants.openHours,
  isOpen: restaurants.isOpen,
  priceBand: restaurants.priceBand,
};

const dishColumns = {
  id: dishes.id,
  restaurantId: dishes.restaurantId,
  name: dishes.name,
  vegType: dishes.vegType,
  jainFriendly: dishes.jainFriendly,
  spiceLevel: dishes.spiceLevel,
  allergens: dishes.allergens,
  price: dishes.price,
  prepMinutes: dishes.prepMinutes,
  rating: dishes.rating,
};

export interface RestaurantRecord extends Position {
  id: string;
  name: string;
  city: City;
  cuisine: string;
  rating: number;
  openHours: string;
  isOpen: boolean;
  priceBand: number;
}

export interface DishRecord extends DishFacts {
  id: string;
  restaurantId: string;
  name: string;
  vegType: VegType;
  allergens: Allergen[];
  spiceLevel: number;
  price: number;
  prepMinutes: number;
  rating: number;
}

/** All restaurants, or those of one city, in id order. Closed ones are included. */
export async function loadRestaurants(db: Db, city: City | null): Promise<RestaurantRecord[]> {
  const query = db.select(restaurantColumns).from(restaurants);
  const rows = await (city ? query.where(eq(restaurants.city, city)) : query).orderBy(asc(restaurants.id));
  return rows;
}

export async function loadRestaurant(db: Db, restaurantId: string): Promise<RestaurantRecord | null> {
  const rows = await db
    .select(restaurantColumns)
    .from(restaurants)
    .where(eq(restaurants.id, restaurantId))
    .limit(1);
  return rows[0] ?? null;
}

/** The dishes of the given restaurants, in id order. */
export async function loadDishesOf(db: Db, restaurantIds: readonly string[]): Promise<DishRecord[]> {
  if (restaurantIds.length === 0) return [];
  return db
    .select(dishColumns)
    .from(dishes)
    .where(inArray(dishes.restaurantId, [...restaurantIds]))
    .orderBy(asc(dishes.id));
}

export async function loadDishes(db: Db, dishIds: readonly string[]): Promise<DishRecord[]> {
  if (dishIds.length === 0) return [];
  return db
    .select(dishColumns)
    .from(dishes)
    .where(inArray(dishes.id, [...dishIds]))
    .orderBy(asc(dishes.id));
}

/**
 * The centre of each city: the average position of its restaurants. It is where an estimate
 * is measured to when the customer has no delivery point there, and what a delivery point
 * is checked against. It is worked out from the catalogue itself, so it needs no table and
 * cannot go stale.
 */
export async function loadCityCentres(db: Db): Promise<Map<City, Position>> {
  const rows = await db
    .select({ city: restaurants.city, lat: restaurants.lat, lng: restaurants.lng })
    .from(restaurants);
  const byCity = new Map<City, Position[]>();
  for (const row of rows) byCity.set(row.city, [...(byCity.get(row.city) ?? []), row]);
  const centres = new Map<City, Position>();
  for (const [city, points] of byCity) {
    const centre = centroid(points);
    if (centre) centres.set(city, centre);
  }
  return centres;
}

/** Where an estimate for this restaurant and this customer is measured to (see deliveryDestination). */
export function destinationFor(
  restaurant: RestaurantRecord,
  customer: DeliveryCustomer,
  centres: Map<City, Position>,
): DeliveryDestination {
  return deliveryDestination(restaurant, customer, centres.get(restaurant.city) ?? null);
}

/** A dish's estimate: its preparation time plus travel from its restaurant to the destination. */
export function dishEta(
  dish: DishRecord,
  restaurant: RestaurantRecord,
  destination: DeliveryDestination,
): number {
  return etaMinutes(dish.prepMinutes, restaurant, destination.point);
}

/** How a restaurant appears in every result. There is no description here, on purpose. */
export function restaurantSummary(restaurant: RestaurantRecord) {
  return {
    id: restaurant.id,
    name: restaurant.name,
    city: restaurant.city,
    cuisine: restaurant.cuisine,
    rating: restaurant.rating,
    price_band: restaurant.priceBand,
    is_open: restaurant.isOpen,
    open_hours: restaurant.openHours,
  };
}

/**
 * How a dish appears in every result. Allergens are "listed", never a guarantee of absence.
 * The same list is also given as `allergens`, the name the dataset uses, so a caller that
 * compares a dish with the dataset finds the field it expects.
 */
export function dishSummary(dish: DishRecord, eta: number) {
  return {
    id: dish.id,
    restaurant_id: dish.restaurantId,
    name: dish.name,
    price: dish.price,
    veg_type: dish.vegType,
    jain_friendly: dish.jainFriendly,
    spice_level: dish.spiceLevel,
    listed_allergens: dish.allergens,
    allergens: dish.allergens,
    rating: dish.rating,
    prep_minutes: dish.prepMinutes,
    eta_minutes: eta,
  };
}

// Search returns many rows to a caller that is often a language model, so its rows carry
// only what is needed to choose; get_menu gives the full detail of one restaurant.

export function restaurantBrief(restaurant: RestaurantRecord) {
  const { open_hours: _openHours, ...brief } = restaurantSummary(restaurant);
  return brief;
}

export function dishBrief(dish: DishRecord, eta: number) {
  return {
    id: dish.id,
    restaurant_id: dish.restaurantId,
    name: dish.name,
    price: dish.price,
    veg_type: dish.vegType,
    jain_friendly: dish.jainFriendly,
    spice_level: dish.spiceLevel,
    listed_allergens: dish.allergens,
    allergens: dish.allergens,
    eta_minutes: eta,
  };
}
