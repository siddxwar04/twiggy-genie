// The delivery estimate, as a pure function.
//
// The dataset gives a preparation time per dish and a position per restaurant, but no
// delivery address that every caller has. So the estimate assumes a delivery point at the
// centre of the restaurant's own city (the average position of that city's restaurants)
// and a rider speed of 25 km/h in a straight line. It is an estimate and is labelled so.

export interface Position {
  lat: number;
  lng: number;
}

export const RIDER_SPEED_KMH = 25;
const EARTH_RADIUS_KM = 6371;

/** What every result that carries an `eta_minutes` says about how it was worked out. */
export const ETA_BASIS =
  'Estimate: preparation time plus straight-line travel at 25 km/h from the restaurant to the centre of its city.';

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
