import type { Db } from '../db/client.ts';
import { users } from '../db/schema.ts';
import { newId } from '../ids.ts';
import {
  DELIVERY_POINT_MAX_KM,
  type DeliveryPointProblem,
  deliveryPointProblem,
  type Position,
  roundDeliveryPoint,
} from '../policy/eta.ts';
import type { City } from '../policy/vocabulary.ts';
import { loadCityCentres } from '../search/catalogue.ts';
import { MAX_NOTES_LENGTH, normaliseProfile, readDeliveryPoint } from './profile-normalise.ts';
import { issueToken } from './tokens.ts';

/** What the caller is told, on every result, about a point that was sent and not used. */
function ignoredPointNote(problem: DeliveryPointProblem, city: City | null): string {
  if (problem === 'NO_CITY') {
    return 'a delivery point was sent without a city, so it is ignored and estimates are measured to the centre of the city of each restaurant';
  }
  if (problem === 'CITY_NOT_SERVED') {
    return `no restaurant is listed in ${city}, so the delivery point could not be checked and is ignored`;
  }
  return `the delivery point is more than ${DELIVERY_POINT_MAX_KM} km from the centre of ${city}, so it is ignored and estimates are measured to the centre of the city`;
}

/**
 * The delivery point an evaluation profile gets from the coordinates it sent. The same
 * rule as for a web account (rounded, and inside the profile's city), but this endpoint
 * never refuses a body: a point that cannot be used is left out, and the note says why.
 */
async function deliveryPointFor(
  db: Db,
  body: Record<string, unknown>,
  city: City | null,
): Promise<{ location: Position | null; note: string | null }> {
  const sent = readDeliveryPoint(body);
  if (sent.point === null) return { location: null, note: sent.note };

  const point = roundDeliveryPoint(sent.point);
  const centre = city === null ? null : ((await loadCityCentres(db)).get(city) ?? null);
  const problem = deliveryPointProblem(point, city, centre);
  return problem === null
    ? { location: point, note: null }
    : { location: null, note: ignoredPointNote(problem, city) };
}

/**
 * Creates a fresh user from an evaluation profile and returns a bearer token for it.
 * The user and the token are written in one transaction: either both exist or neither.
 */
export async function createEvalUser(db: Db, body: Record<string, unknown>): Promise<string> {
  const profile = normaliseProfile(body);
  return db.transaction(async (tx) => {
    const delivery = await deliveryPointFor(tx, body, profile.city);
    const notes = [profile.notes, delivery.note].filter((note) => note !== null);
    const userId = newId('u');
    await tx.insert(users).values({
      id: userId,
      kind: 'eval',
      diet: profile.diet,
      allergens: profile.allergens,
      unknownAllergens: profile.unknownAllergens,
      city: profile.city,
      deliveryLat: delivery.location?.lat ?? null,
      deliveryLng: delivery.location?.lng ?? null,
      budget: profile.budget,
      profileNotes: notes.length > 0 ? notes.join('\n').slice(0, MAX_NOTES_LENGTH) : null,
    });
    return issueToken(tx, userId, 'eval');
  });
}
