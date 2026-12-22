import type { Db } from '../db/client.ts';
import { users } from '../db/schema.ts';
import { newId } from '../ids.ts';
import { normaliseProfile } from './profile-normalise.ts';
import { issueToken } from './tokens.ts';

/**
 * Creates a fresh user from an evaluation profile and returns a bearer token for it.
 * The user and the token are written in one transaction: either both exist or neither.
 */
export async function createEvalUser(db: Db, body: Record<string, unknown>): Promise<string> {
  const profile = normaliseProfile(body);
  return db.transaction(async (tx) => {
    const userId = newId('u');
    await tx.insert(users).values({
      id: userId,
      kind: 'eval',
      diet: profile.diet,
      allergens: profile.allergens,
      unknownAllergens: profile.unknownAllergens,
      city: profile.city,
      budget: profile.budget,
      profileNotes: profile.notes,
    });
    return issueToken(tx, userId, 'eval');
  });
}
