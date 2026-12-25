import { createHash, randomBytes } from 'node:crypto';

import { and, eq, gt } from 'drizzle-orm';

import type { Db } from '../db/client.ts';
import { authTokens, users } from '../db/schema.ts';
import type { Position } from '../policy/eta.ts';
import type { Allergen, City, Diet, TokenKind } from '../policy/vocabulary.ts';

const TOKEN_PREFIX = 'tg_';
const WEB_TOKEN_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
// Evaluation tokens stay valid until the end of 31 January 2027, Indian time.
const EVAL_TOKEN_EXPIRES_AT = new Date('2027-01-31T23:59:59+05:30');

/** Who is calling, resolved from the bearer token and nothing else. */
export interface AuthUser {
  id: string;
  tokenKind: TokenKind;
  diet: Diet;
  allergens: Allergen[];
  unknownAllergens: string[];
  /** What was assumed when the profile was read, one statement per line. */
  profileNotes: string | null;
  city: City | null;
  budget: number | null;
  /** The delivery point of the profile, if the user set one. It is never logged. */
  location: Position | null;
}

/** The two stored coordinates as one point; the database keeps both or neither. */
export function deliveryPointOf(row: {
  deliveryLat: number | null;
  deliveryLng: number | null;
}): Position | null {
  return row.deliveryLat === null || row.deliveryLng === null
    ? null
    : { lat: row.deliveryLat, lng: row.deliveryLng };
}

/** The columns that make up the profile part of an `AuthUser`. */
const profileColumns = {
  diet: users.diet,
  allergens: users.allergens,
  unknownAllergens: users.unknownAllergens,
  profileNotes: users.profileNotes,
  city: users.city,
  budget: users.budget,
  deliveryLat: users.deliveryLat,
  deliveryLng: users.deliveryLng,
};

/** 32 random bytes are unguessable; no signature or payload is needed. */
export function generateToken(): string {
  return TOKEN_PREFIX + randomBytes(32).toString('base64url');
}

/**
 * Tokens are stored as SHA-256 hashes, so a leaked database does not leak usable tokens.
 * A fast hash is enough here because the input is 256 random bits, unlike a password.
 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function tokenExpiry(kind: TokenKind, now: Date = new Date()): Date {
  return kind === 'eval' ? EVAL_TOKEN_EXPIRES_AT : new Date(now.getTime() + WEB_TOKEN_LIFETIME_MS);
}

/** Creates a token for a user and returns it. This is the only moment the token is visible. */
export async function issueToken(db: Db, userId: string, kind: TokenKind): Promise<string> {
  const token = generateToken();
  await db.insert(authTokens).values({
    tokenHash: hashToken(token),
    userId,
    kind,
    expiresAt: tokenExpiry(kind),
  });
  return token;
}

/** Extracts the token from an `Authorization: Bearer …` header value. */
export function parseBearer(header: string | null | undefined): string | null {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '');
  return match?.[1] ?? null;
}

/**
 * The caller's profile as it is stored right now. The cart and order transactions call
 * this AFTER locking the cart row: a profile change takes the same lock, so what is read
 * here cannot be older than the last profile change that finished.
 */
export async function currentProfile(db: Db, user: AuthUser): Promise<AuthUser> {
  const [row] = await db.select(profileColumns).from(users).where(eq(users.id, user.id)).limit(1);
  if (!row) throw new Error('the authenticated user has no row');
  const { deliveryLat, deliveryLng, ...profile } = row;
  return { ...user, ...profile, location: deliveryPointOf({ deliveryLat, deliveryLng }) };
}

/** Returns the caller for a valid, unexpired token, or null. One query, by primary key. */
export async function authenticate(db: Db, token: string | null): Promise<AuthUser | null> {
  if (!token?.startsWith(TOKEN_PREFIX)) return null;
  const [row] = await db
    .select({ id: users.id, tokenKind: authTokens.kind, ...profileColumns })
    .from(authTokens)
    .innerJoin(users, eq(users.id, authTokens.userId))
    .where(and(eq(authTokens.tokenHash, hashToken(token)), gt(authTokens.expiresAt, new Date())))
    .limit(1);
  if (!row) return null;
  const { deliveryLat, deliveryLng, ...user } = row;
  return { ...user, location: deliveryPointOf({ deliveryLat, deliveryLng }) };
}
