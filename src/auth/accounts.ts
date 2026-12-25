import { and, eq, lt } from 'drizzle-orm';
import { cartAfterProfileChange, type RemovedItem } from '../cart/cart-service.ts';
import type { Db } from '../db/client.ts';
import { authTokens, users } from '../db/schema.ts';
import { AppError } from '../errors.ts';
import { newId } from '../ids.ts';
import {
  DELIVERY_POINT_MAX_KM,
  type DeliveryPointProblem,
  deliveryPointProblem,
  type Position,
  roundDeliveryPoint,
} from '../policy/eta.ts';
import type { Allergen, City, Diet } from '../policy/vocabulary.ts';
import { loadCityCentres } from '../search/catalogue.ts';
import { hashPassword, verifyAgainstNothing, verifyPassword } from './passwords.ts';
import { type AuthUser, deliveryPointOf, hashToken, issueToken } from './tokens.ts';

// Web accounts: register, log in, log out, read and change the profile.
// Inputs arrive already validated (see src/http/account-routes.ts).

/** The part of a user that the user may see and change. */
export interface Profile {
  email: string | null;
  address: string | null;
  city: City | null;
  diet: Diet;
  allergens: Allergen[];
  budget: number | null;
  /** Where deliveries go, for the travel part of an estimate. Null: the centre of the city is used. */
  location: Position | null;
}

export interface ProfileChanges {
  address?: string | null;
  city?: City | null;
  diet?: Diet;
  allergens?: Allergen[];
  budget?: number | null;
  /** A point to set, or null to remove the stored one. */
  location?: Position | null;
}

export interface Credentials {
  email: string;
  password: string;
}

const UNIQUE_VIOLATION = '23505';

function isUniqueViolation(error: unknown): boolean {
  // Drizzle wraps the driver's error; the Postgres error code is on the cause.
  const cause = error instanceof Error ? (error.cause ?? error) : error;
  return (
    typeof cause === 'object' && cause !== null && (cause as { code?: unknown }).code === UNIQUE_VIOLATION
  );
}

function deliveryPointRefusal(problem: DeliveryPointProblem, city: City | null): string {
  if (problem === 'NO_CITY') return 'Choose a city before setting a delivery point.';
  if (problem === 'CITY_NOT_SERVED') {
    return `No restaurant is listed in ${city}, so a delivery point cannot be set there.`;
  }
  return `That point is not in ${city}.`;
}

/** Why `point` cannot be the delivery point of a profile in `city`, or null when it can. */
async function problemWithDeliveryPoint(
  db: Db,
  point: Position,
  city: City | null,
): Promise<DeliveryPointProblem | null> {
  const centre = city === null ? null : ((await loadCityCentres(db)).get(city) ?? null);
  return deliveryPointProblem(point, city, centre);
}

/**
 * A point the caller sent, as it will be stored: rounded, and only if it lies in the
 * profile's city. There is no geocoder here, so the point is never worked out from the
 * address; it is two numbers the person chose to share, and all that is checked is that
 * they are not somewhere else entirely.
 */
async function acceptedDeliveryPoint(db: Db, sent: Position, city: City | null): Promise<Position> {
  const point = roundDeliveryPoint(sent);
  const problem = await problemWithDeliveryPoint(db, point, city);
  if (problem === null) return point;
  throw new AppError('VALIDATION_ERROR', deliveryPointRefusal(problem, city), {
    details: { field: 'location', max_km_from_city_centre: DELIVERY_POINT_MAX_KM },
    nextStep:
      'Send a point inside the city of the profile, or "location": null to estimate to the centre of the city.',
  });
}

/** Creates a web account and logs it in. The email is unique; the database enforces that. */
export async function registerAccount(
  db: Db,
  input: Credentials & ProfileChanges,
): Promise<{ token: string; profile: Profile }> {
  const city = input.city ?? null;
  // Checked before the password is hashed: a refused registration should cost little.
  const location = input.location ? await acceptedDeliveryPoint(db, input.location, city) : null;
  const passwordHash = await hashPassword(input.password);
  const profile: Profile = {
    email: input.email,
    address: input.address ?? null,
    city,
    diet: input.diet ?? 'nonveg',
    allergens: input.allergens ?? [],
    budget: input.budget ?? null,
    location,
  };
  try {
    const token = await db.transaction(async (tx) => {
      const userId = newId('u');
      const { location: _location, ...columns } = profile;
      await tx.insert(users).values({
        id: userId,
        kind: 'web',
        passwordHash,
        ...columns,
        deliveryLat: location?.lat ?? null,
        deliveryLng: location?.lng ?? null,
      });
      return issueToken(tx, userId, 'web');
    });
    return { token, profile };
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new AppError('VALIDATION_ERROR', 'An account with this email already exists.', {
        details: { field: 'email' },
        nextStep: 'Log in instead, or register with another email.',
      });
    }
    throw error;
  }
}

/**
 * Checks an email and password and returns a new token.
 * An unknown email and a wrong password give the same error after the same amount of work,
 * so the answer does not reveal which accounts exist.
 */
export async function logIn(db: Db, input: Credentials): Promise<{ token: string }> {
  const [user] = await db
    .select({ id: users.id, passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.email, input.email))
    .limit(1);

  const passwordMatches = user?.passwordHash
    ? await verifyPassword(input.password, user.passwordHash)
    : await verifyAgainstNothing(input.password);
  if (!user || !passwordMatches) {
    throw new AppError('UNAUTHENTICATED', 'The email or password is incorrect.');
  }
  // Housekeeping: this user's expired tokens are useless, so they do not pile up.
  await db
    .delete(authTokens)
    .where(and(eq(authTokens.userId, user.id), lt(authTokens.expiresAt, new Date())));
  return { token: await issueToken(db, user.id, 'web') };
}

/** Ends one session: the token stops working at once. Other tokens of the user are untouched. */
export async function logOut(db: Db, token: string): Promise<void> {
  await db.delete(authTokens).where(eq(authTokens.tokenHash, hashToken(token)));
}

export async function getProfile(db: Db, user: AuthUser): Promise<Profile> {
  const [row] = await db
    .select({
      email: users.email,
      address: users.address,
      city: users.city,
      diet: users.diet,
      allergens: users.allergens,
      budget: users.budget,
      deliveryLat: users.deliveryLat,
      deliveryLng: users.deliveryLng,
    })
    .from(users)
    .where(eq(users.id, user.id))
    .limit(1);
  if (!row) throw new AppError('NOT_FOUND', 'No such user.');
  const { deliveryLat, deliveryLng, ...profile } = row;
  return { ...profile, location: deliveryPointOf({ deliveryLat, deliveryLng }) };
}

/**
 * Changes the profile of the calling user.
 *
 * The cart is brought into line in the same transaction: its version rises, so an order
 * preview made under the old diet, allergens or budget stops being usable, and lines the
 * new profile does not allow are removed and reported.
 * A new allergen list replaces any untracked names. The notes about what was assumed
 * when the profile was first read are cleared only when the caller states both safety
 * fields, diet and allergens; a change of address must not make that warning disappear.
 *
 * The delivery point belongs to the city. A new point is refused unless it lies in the city
 * the profile will have after this change. A stored point that the caller did not mention
 * is removed, and reported, when the city changes to one it is not in: an estimate must
 * never be measured from a restaurant in one city to a point in another.
 */
export async function updateProfile(
  db: Db,
  user: AuthUser,
  changes: ProfileChanges,
): Promise<{ profile: Profile; removedFromCart: RemovedItem[]; deliveryPointRemoved: boolean }> {
  return db.transaction(async (tx) => {
    const { location: sentPoint, ...fields } = changes;
    // The row is locked first. Without the lock, one request changing the city and another
    // setting a point could each check against the other's old value and both succeed.
    const [stored] = await tx
      .select({ city: users.city, deliveryLat: users.deliveryLat, deliveryLng: users.deliveryLng })
      .from(users)
      .where(eq(users.id, user.id))
      .for('update');
    if (!stored) throw new AppError('NOT_FOUND', 'No such user.');
    const city = fields.city === undefined ? stored.city : fields.city;
    const storedPoint = deliveryPointOf(stored);

    let point = storedPoint;
    let deliveryPointRemoved = false;
    if (sentPoint === null) {
      point = null;
    } else if (sentPoint !== undefined) {
      point = await acceptedDeliveryPoint(tx, sentPoint, city);
    } else if (storedPoint !== null && city !== stored.city) {
      const stillFits = (await problemWithDeliveryPoint(tx, storedPoint, city)) === null;
      point = stillFits ? storedPoint : null;
      deliveryPointRemoved = !stillFits;
    }

    await tx
      .update(users)
      .set({ ...fields, deliveryLat: point?.lat ?? null, deliveryLng: point?.lng ?? null })
      .where(eq(users.id, user.id));
    const profile = await getProfile(tx, user);
    const removedFromCart = await cartAfterProfileChange(tx, user.id, profile);
    return { profile, removedFromCart, deliveryPointRemoved };
  });
}
