import type { City } from './vocabulary.ts';

// The delivery estimate, as pure functions.
//
// The dataset gives a preparation time per dish and a position per restaurant, and defines
// the estimate as preparation plus travel "to the user's address". A profile may hold a
// delivery point (two coordinates the customer chose to share); travel is then measured to
// that point. Without one, or for a restaurant in another city, travel is measured to the
// centre of the restaurant's own city (the average position of that city's restaurants).
// Either way the rider goes in a straight line at 25 km/h, and every result says which of
// the two destinations was used. It is an estimate and is labelled so.

export interface Position {
  lat: number;
  lng: number;
}

export const RIDER_SPEED_KMH = 25;
const EARTH_RADIUS_KM = 6371;

/** What a result with an `eta_minutes` says when travel was measured to the centre of the restaurant's city. */
export const ETA_BASIS =
  'Estimate: preparation time plus straight-line travel at 25 km/h from the restaurant to the centre of its city.';

/** The same, when travel was measured to the customer's own delivery point. */
export const ETA_BASIS_DELIVERY_POINT =
  'Estimate: preparation time plus straight-line travel at 25 km/h from the restaurant to the delivery point saved in the profile.';

const toRadians = (degrees: number) => (degrees * Math.PI) / 180;

/** Straight-line ("great circle") distance between two points on the Earth: the haversine formula. */
export function distanceKm(from: Position, to: Position): number {
  const dLat = toRadians(to.lat - from.lat);
  const dLng = toRadians(to.lng - from.lng);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(from.lat)) * Math.cos(toRadians(to.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(a));
}

/** Minutes until delivery: preparation plus travel, rounded up to a whole minute. */
export function etaMinutes(prepMinutes: number, restaurant: Position, deliveryPoint: Position): number {
  const travelMinutes = (distanceKm(restaurant, deliveryPoint) / RIDER_SPEED_KMH) * 60;
  return Math.ceil(prepMinutes + travelMinutes);
}

/** The average position of a set of points. Cities are small enough for a plain average. */
export function centroid(points: readonly Position[]): Position | null {
  if (points.length === 0) return null;
  const sum = points.reduce((total, point) => ({ lat: total.lat + point.lat, lng: total.lng + point.lng }), {
    lat: 0,
    lng: 0,
  });
  return { lat: sum.lat / points.length, lng: sum.lng / points.length };
}

// ------------------------------------------------------------------ the delivery point

const DELIVERY_POINT_DECIMALS = 3;

/**
 * A delivery point as it is kept: three decimal places, which is about 110 m. At 25 km/h
 * that is a quarter of a minute of travel, less than the whole minute an estimate is
 * rounded to, so more digits would not make an estimate better. They would only record
 * where somebody lives more exactly than anything here needs.
 */
export function roundDeliveryPoint(point: Position): Position {
  const scale = 10 ** DELIVERY_POINT_DECIMALS;
  return { lat: Math.round(point.lat * scale) / scale, lng: Math.round(point.lng * scale) / scale };
}

/**
 * How far from the centre of its city a delivery point may be. The six cities are large
 * (their restaurants spread over tens of kilometres), so the circle is generous; its job
 * is to refuse a point that is plainly somewhere else, such as another city or a typing slip.
 */
export const DELIVERY_POINT_MAX_KM = 60;

export type DeliveryPointProblem = 'NO_CITY' | 'CITY_NOT_SERVED' | 'NOT_IN_CITY';

/**
 * Why a point cannot be the delivery point of a profile in `city`, or null when it can.
 * `cityCentre` is null for a city with no restaurants: a point cannot be checked against it.
 */
export function deliveryPointProblem(
  point: Position,
  city: City | null,
  cityCentre: Position | null,
): DeliveryPointProblem | null {
  if (city === null) return 'NO_CITY';
  if (cityCentre === null) return 'CITY_NOT_SERVED';
  return distanceKm(point, cityCentre) > DELIVERY_POINT_MAX_KM ? 'NOT_IN_CITY' : null;
}

/** What the estimate needs to know about who is asking. */
export interface DeliveryCustomer {
  city: City | null;
  location: Position | null;
}

/** Where the travel part of an estimate ends, and the sentence that says so. */
export interface DeliveryDestination {
  point: Position;
  basis: string;
}

/**
 * The one place that decides where travel is measured to. Search, the menu, the preview
 * and the order all ask here, so the number a filter uses is the number a row shows.
 *
 * The customer's own point counts only for a restaurant in the customer's city: an
 * evaluation token may look at another city, and a ride of hundreds of kilometres would
 * be a meaningless estimate. Every other case is the centre of the restaurant's city.
 * A restaurant always has a centre for its own city; should there be none, travel is zero.
 */
export function deliveryDestination(
  restaurant: Position & { city: City },
  customer: DeliveryCustomer,
  cityCentre: Position | null,
): DeliveryDestination {
  if (customer.location !== null && customer.city === restaurant.city) {
    return { point: customer.location, basis: ETA_BASIS_DELIVERY_POINT };
  }
  return { point: cityCentre ?? restaurant, basis: ETA_BASIS };
}
