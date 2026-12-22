import { and, eq, lt } from 'drizzle-orm';
import { cartAfterProfileChange, type RemovedItem } from '../cart/cart-service.ts';
import type { Db } from '../db/client.ts';
import { authTokens, users } from '../db/schema.ts';
import { AppError } from '../errors.ts';
import { newId } from '../ids.ts';
import type { Allergen, City, Diet } from '../policy/vocabulary.ts';
import { hashPassword, verifyAgainstNothing, verifyPassword } from './passwords.ts';
import { type AuthUser, hashToken, issueToken } from './tokens.ts';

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
}

export interface ProfileChanges {
  address?: string | null;
  city?: City | null;
  diet?: Diet;
  allergens?: Allergen[];
  budget?: number | null;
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

/** Creates a web account and logs it in. The email is unique; the database enforces that. */
export async function registerAccount(
  db: Db,
  input: Credentials & ProfileChanges,
): Promise<{ token: string; profile: Profile }> {
  const passwordHash = await hashPassword(input.password);
  const profile: Profile = {
    email: input.email,
    address: input.address ?? null,
    city: input.city ?? null,
    diet: input.diet ?? 'nonveg',
    allergens: input.allergens ?? [],
    budget: input.budget ?? null,
  };
  try {
    const token = await db.transaction(async (tx) => {
      const userId = newId('u');
      await tx.insert(users).values({ id: userId, kind: 'web', passwordHash, ...profile });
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
    })
    .from(users)
    .where(eq(users.id, user.id))
    .limit(1);
  if (!row) throw new AppError('NOT_FOUND', 'No such user.');
  return row;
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
 */
export async function updateProfile(
  db: Db,
  user: AuthUser,
  changes: ProfileChanges,
): Promise<{ profile: Profile; removedFromCart: RemovedItem[] }> {
  return db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({
        ...changes,
        ...(changes.allergens ? { unknownAllergens: [] } : {}),
        ...(changes.diet && changes.allergens ? { profileNotes: null } : {}),
      })
      .where(eq(users.id, user.id));
    const profile = await getProfile(tx, user);
    const removedFromCart = await cartAfterProfileChange(tx, user.id, profile);
    return { profile, removedFromCart };
  });
}
