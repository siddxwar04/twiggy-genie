import { randomBytes, type ScryptOptions, scrypt, timingSafeEqual } from 'node:crypto';

// Passwords are hashed with scrypt, which is deliberately slow and memory-hungry: someone
// who steals the table must spend that cost on every guess. (Tokens use a fast hash
// instead, because 256 random bits cannot be guessed at any speed.)
//
// N = 2^15, r = 8, p = 3 is one of the parameter sets OWASP lists for scrypt. It needs
// about 32 MB per hash, which is above Node's default limit, hence `maxmem`.
const PARAMS = { N: 32_768, r: 8, p: 3 } as const;
const KEY_LENGTH = 32;
const SALT_LENGTH = 16;
const MAX_MEMORY = 64 * 1024 * 1024;

function derive(password: string, salt: Buffer, options: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFKC'), salt, KEY_LENGTH, { ...options, maxmem: MAX_MEMORY }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

/**
 * Returns a self-describing string: `scrypt$N$r$p$salt$hash`. The parameters travel with
 * the hash, so they can be raised later without breaking existing accounts.
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_LENGTH);
  const key = await derive(password, salt, PARAMS);
  return ['scrypt', PARAMS.N, PARAMS.r, PARAMS.p, salt.toString('base64url'), key.toString('base64url')].join(
    '$',
  );
}

/** True only if the password produces the stored hash. A malformed stored value is simply "no". */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, n, r, p, salt, hash] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const options = { N: Number(n), r: Number(r), p: Number(p) };
  if (!Object.values(options).every((value) => Number.isInteger(value) && value > 0)) return false;

  const expected = Buffer.from(hash, 'base64url');
  try {
    const actual = await derive(password, Buffer.from(salt, 'base64url'), options);
    // Constant-time comparison: how long it takes must not reveal how many bytes matched.
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

let dummyHash: Promise<string> | undefined;

/**
 * Spends the same time as a real check when there is no account to check against, so
 * that the response time does not reveal whether an email is registered.
 */
export async function verifyAgainstNothing(password: string): Promise<false> {
  dummyHash ??= hashPassword(randomBytes(16).toString('hex'));
  try {
    await verifyPassword(password, await dummyHash);
  } catch {
    // A failed hash must not be remembered, or every later call would fail the same way.
    dummyHash = undefined;
  }
  return false;
}
