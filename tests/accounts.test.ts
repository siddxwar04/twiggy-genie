import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { hashPassword, verifyPassword } from '../src/auth/passwords.ts';
import { hashToken } from '../src/auth/tokens.ts';
import { authTokens, users } from '../src/db/schema.ts';
import { isEmailAddress } from '../src/http/account-routes.ts';
import { callToolRaw, type Json, rpc, startTestApp, type TestApp } from './helpers/test-app.ts';

let app: TestApp;
beforeAll(async () => {
  app = await startTestApp();
});
afterAll(async () => {
  await app.close();
});

const PASSWORD = 'correct horse battery';
let counter = 0;
const newEmail = () => `person${++counter}@example.test`;

async function api(method: string, path: string, options: { token?: string; body?: unknown } = {}) {
  const response = await fetch(`${app.baseUrl}/api${path}`, {
    method,
    headers: {
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  return { status: response.status, headers: response.headers, body: (await response.json()) as Json };
}

async function register(extra: Record<string, unknown> = {}) {
  const email = newEmail();
  const { status, body } = await api('POST', '/auth/register', {
    body: { email, password: PASSWORD, ...extra },
  });
  expect(status).toBe(201);
  return { email, token: body.token as string, profile: body.profile };
}

describe('password hashing', () => {
  it('verifies the right password and refuses a wrong one', async () => {
    const stored = await hashPassword(PASSWORD);
    expect(stored).toMatch(/^scrypt\$32768\$8\$3\$[\w-]+\$[\w-]+$/);
    expect(stored).not.toContain(PASSWORD);
    expect(await verifyPassword(PASSWORD, stored)).toBe(true);
    expect(await verifyPassword(`${PASSWORD}!`, stored)).toBe(false);
    expect(await verifyPassword('', stored)).toBe(false);
  });

  it('salts: the same password hashes differently each time', async () => {
    expect(await hashPassword(PASSWORD)).not.toBe(await hashPassword(PASSWORD));
  });

  it.each([
    '',
    'plain-text',
    'scrypt$',
    'scrypt$0$8$3$c2FsdA$aGFzaA',
    'bcrypt$32768$8$3$c2FsdA$aGFzaA',
    'scrypt$x$y$z$c2FsdA$aGFzaA',
  ])('treats the malformed stored value %j as no match instead of failing', async (stored) => {
    expect(await verifyPassword(PASSWORD, stored)).toBe(false);
  });
});

describe('POST /api/auth/register', () => {
  it('creates an account, stores only a password hash, and returns a working token', async () => {
    const { email, token, profile } = await register({
      diet: 'jain',
      allergens: ['peanut'],
      city: 'Pune',
      budget: 600,
    });
    expect(profile).toEqual({
      email,
      address: null,
      city: 'Pune',
      diet: 'jain',
      allergens: ['peanut'],
      budget: 600,
    });

    const [row] = await app.database.db.select().from(users).where(eq(users.email, email));
    expect(row?.kind).toBe('web');
    expect(row?.passwordHash).toMatch(/^scrypt\$/);
    expect(JSON.stringify(row)).not.toContain(PASSWORD);

    // The same token works on the MCP endpoint and carries the same profile.
    const cart = await callToolRaw(app.baseUrl, token, 'view_cart');
    expect(cart.structuredContent.profile).toEqual({
      diet: 'jain',
      allergens: ['peanut'],
      city: 'Pune',
      budget: 600,
    });
  });

  it('gives a new account the least restrictive profile unless told otherwise', async () => {
    const { profile } = await register();
    expect(profile).toMatchObject({ diet: 'nonveg', allergens: [], city: null, budget: null });
  });

  it('refuses a second account for the same email, whatever its letter case', async () => {
    const { email } = await register();
    const again = await api('POST', '/auth/register', {
      body: { email: email.toUpperCase(), password: PASSWORD },
    });
    expect(again.status).toBe(400);
    expect(again.body.error).toMatchObject({ code: 'VALIDATION_ERROR', details: { field: 'email' } });
  });

  it.each([
    ['a short password', { password: 'short' }, 'password'],
    ['a missing password', { password: undefined }, 'password'],
    ['something that is not an email', { email: 'not-an-email' }, 'email'],
    ['a diet outside the vocabulary', { diet: 'vegan' }, 'diet'],
    ['an allergen outside the vocabulary', { allergens: ['sesame'] }, 'allergens.0'],
    ['a city outside the vocabulary', { city: 'Kolkata' }, 'city'],
    ['a budget that is not whole rupees', { budget: 99.5 }, 'budget'],
    ['a negative budget', { budget: -1 }, 'budget'],
  ])('refuses %s and names the field', async (_label, change, field) => {
    const { status, body } = await api('POST', '/auth/register', {
      body: { email: newEmail(), password: PASSWORD, ...change },
    });
    expect(status).toBe(400);
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.details.problems.map((problem: { field: string }) => problem.field)).toContain(field);
  });

  it.each([
    ['a trailing dot', 'person@example.test.'],
    ['two dots together', 'person@example..test'],
    ['two @ signs', 'a@b@example.test'],
    ['a space inside', 'per son@example.test'],
    ['a NUL character', 'per\u0000son@example.test'],
    ['an invisible character', 'person\u200b@example.test'],
    ['a letter outside ASCII', 'pers\u00f6n@example.test'],
    ['more than 254 characters', `${'a'.repeat(250)}@example.test`],
  ])('refuses an email with %s', async (_label, email) => {
    const { status, body } = await api('POST', '/auth/register', { body: { email, password: PASSWORD } });
    expect(status).toBe(400);
    expect(body.error.details.problems[0].field).toBe('email');
  });

  it('rejects a long hostile value at once, without running the pattern on it', () => {
    // The earlier pattern needed seconds for a value like this one.
    const hostile = `a@${'.'.repeat(200_000)}@`;
    const started = performance.now();
    expect(isEmailAddress(hostile)).toBe(false);
    expect(isEmailAddress(`a@${'.'.repeat(240)}@`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(50);
    expect(isEmailAddress('person@example.test')).toBe(true);
  });

  it('refuses a body larger than a login form could need, before validating it', async () => {
    const { status, body } = await api('POST', '/auth/login', {
      body: { email: 'a@example.test', password: 'x'.repeat(8000) },
    });
    expect(status).toBe(400);
    expect(body.error.message).toBe('The request body could not be read.');
  });

  it('creates exactly one account when the same email registers several times at once', async () => {
    const email = newEmail();
    const results = await Promise.all(
      Array.from({ length: 5 }, () => api('POST', '/auth/register', { body: { email, password: PASSWORD } })),
    );
    expect(results.map((result) => result.status).sort()).toEqual([201, 400, 400, 400, 400]);
    expect(await app.database.db.select().from(users).where(eq(users.email, email))).toHaveLength(1);
  });

  it('stores each allergen once and a blank address as none', async () => {
    const { profile } = await register({ allergens: ['soy', 'dairy', 'soy', 'dairy'], address: '   ' });
    expect(profile).toMatchObject({ allergens: ['dairy', 'soy'], address: null });
  });

  it('invariant 15: never echoes a rejected password', async () => {
    const response = await fetch(`${app.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'bad', password: 'pw-1234' }),
    });
    expect(await response.text()).not.toContain('pw-1234');
  });

  it('invariant 1: ignores an id, kind or password hash supplied by the caller', async () => {
    const email = newEmail();
    const { status } = await api('POST', '/auth/register', {
      body: {
        email,
        password: PASSWORD,
        id: 'u_chosen',
        kind: 'eval',
        passwordHash: 'x',
        password_hash: 'x',
      },
    });
    expect(status).toBe(201);
    const [row] = await app.database.db.select().from(users).where(eq(users.email, email));
    expect(row?.id).toMatch(/^u_[0-9a-f]{24}$/);
    expect(row?.kind).toBe('web');
    expect(row?.passwordHash).toMatch(/^scrypt\$/);
  });
});

describe('POST /api/auth/login', () => {
  it('returns a new working token for the right password', async () => {
    const { email, token: first } = await register({ diet: 'veg' });
    const { status, body } = await api('POST', '/auth/login', { body: { email, password: PASSWORD } });
    expect(status).toBe(200);
    expect(body.token).toMatch(/^tg_/);
    expect(body.token).not.toBe(first);
    expect((await api('GET', '/profile', { token: body.token })).body.profile.diet).toBe('veg');
  });

  it('accepts the email in any letter case and with surrounding spaces', async () => {
    const { email } = await register();
    const { status } = await api('POST', '/auth/login', {
      body: { email: `  ${email.toUpperCase()} `, password: PASSWORD },
    });
    expect(status).toBe(200);
  });

  it('answers a wrong password and an unknown email identically', async () => {
    const { email } = await register();
    const wrongPassword = await api('POST', '/auth/login', { body: { email, password: 'wrong password 1' } });
    const unknownEmail = await api('POST', '/auth/login', {
      body: { email: newEmail(), password: PASSWORD },
    });
    expect(wrongPassword.status).toBe(401);
    expect(unknownEmail.status).toBe(401);
    expect(unknownEmail.body).toEqual(wrongPassword.body);
    expect(wrongPassword.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('does the hashing work for an unknown email too, so timing does not reveal which emails exist', async () => {
    const { email } = await register();
    const timed = async (body: unknown) => {
      const started = performance.now();
      await api('POST', '/auth/login', { body });
      return performance.now() - started;
    };
    await timed({ email: newEmail(), password: PASSWORD }); // the first call also creates the dummy hash
    const wrongPassword = await timed({ email, password: 'wrong password 1' });
    const unknownEmail = await timed({ email: newEmail(), password: PASSWORD });
    // Without the dummy hash an unknown email answers in a few milliseconds.
    expect(unknownEmail).toBeGreaterThan(wrongPassword * 0.4);
  });

  it('removes the expired tokens of the user who logs in', async () => {
    const { email, token } = await register();
    await app.database.db
      .update(authTokens)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(authTokens.tokenHash, hashToken(token)));
    await api('POST', '/auth/login', { body: { email, password: PASSWORD } });
    const [user] = await app.database.db.select().from(users).where(eq(users.email, email));
    const rows = await app.database.db
      .select()
      .from(authTokens)
      .where(eq(authTokens.userId, user?.id ?? ''));
    expect(rows).toHaveLength(1);
  });

  it('finds no account for an evaluation user: it has no email and no password', async () => {
    await app.mintToken();
    const rows = await app.database.db.select().from(users).where(eq(users.kind, 'eval'));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.email === null && row.passwordHash === null)).toBe(true);
    // Nothing that is not an email address reaches the lookup at all.
    const { status } = await api('POST', '/auth/login', { body: { email: 'null', password: PASSWORD } });
    expect(status).toBe(400);
  });
});

describe('POST /api/auth/logout', () => {
  it('invariant 1: ends that session at once and leaves the other sessions alone', async () => {
    const { email, token: first } = await register();
    const second = (await api('POST', '/auth/login', { body: { email, password: PASSWORD } })).body
      .token as string;

    expect((await api('POST', '/auth/logout', { token: first })).status).toBe(200);

    expect((await api('GET', '/profile', { token: first })).status).toBe(401);
    expect((await rpc(app.baseUrl, first, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);
    expect((await api('GET', '/profile', { token: second })).status).toBe(200);

    const rows = await app.database.db
      .select()
      .from(authTokens)
      .where(eq(authTokens.tokenHash, hashToken(first)));
    expect(rows).toHaveLength(0);
  });

  it('needs a token', async () => {
    const { status, headers, body } = await api('POST', '/auth/logout');
    expect(status).toBe(401);
    expect(headers.get('www-authenticate')).toMatch(/^Bearer/);
    expect(body.error.code).toBe('UNAUTHENTICATED');
  });
});

describe('/api/profile', () => {
  it.each([
    ['no token', undefined],
    ['an unknown token', 'tg_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'],
  ])('invariant 1: refuses %s', async (_label, token) => {
    expect((await api('GET', '/profile', { token })).status).toBe(401);
    expect((await api('PATCH', '/profile', { token, body: { diet: 'veg' } })).status).toBe(401);
  });

  it('shows an evaluation user its profile too', async () => {
    const token = await app.mintToken({ diet: 'jain', allergens: ['egg'], city: 'Chennai', budget: 300 });
    const { body } = await api('GET', '/profile', { token });
    expect(body.profile).toEqual({
      email: null,
      address: null,
      city: 'Chennai',
      diet: 'jain',
      allergens: ['egg'],
      budget: 300,
    });
  });

  it('changes only the fields that were sent', async () => {
    const { email, token } = await register({ diet: 'veg', budget: 500 });
    const { status, body } = await api('PATCH', '/profile', {
      token,
      body: { allergens: ['dairy', 'soy'], address: '12 Test Street', budget: null },
    });
    expect(status).toBe(200);
    expect(body.profile).toEqual({
      email,
      address: '12 Test Street',
      city: null,
      diet: 'veg',
      allergens: ['dairy', 'soy'],
      budget: null,
    });
    expect((await api('GET', '/profile', { token })).body.profile).toEqual(body.profile);
  });

  it('invariant 8: a profile change bumps the cart version, so an older preview goes stale', async () => {
    const { token } = await register();
    const before = (await callToolRaw(app.baseUrl, token, 'view_cart')).structuredContent.cart_version;
    await api('PATCH', '/profile', { token, body: { diet: 'veg' } });
    const after = await callToolRaw(app.baseUrl, token, 'view_cart');
    expect(after.structuredContent.cart_version).toBe(before + 1);
    expect(after.structuredContent.profile.diet).toBe('veg');
  });

  it('invariant 1: changes the caller and nobody else, whatever ids the body carries', async () => {
    const victim = await register({ diet: 'jain' });
    const [victimRow] = await app.database.db.select().from(users).where(eq(users.email, victim.email));
    const attacker = await register();

    await api('PATCH', '/profile', {
      token: attacker.token,
      body: { diet: 'veg', id: victimRow?.id, user_id: victimRow?.id, email: victim.email, kind: 'eval' },
    });

    expect((await api('GET', '/profile', { token: victim.token })).body.profile.diet).toBe('jain');
    const mine = (await api('GET', '/profile', { token: attacker.token })).body.profile;
    expect(mine).toMatchObject({ diet: 'veg', email: attacker.email });
    const [attackerRow] = await app.database.db.select().from(users).where(eq(users.email, attacker.email));
    expect(attackerRow?.kind).toBe('web');
  });

  it('refuses a change that changes nothing, including a body sent with the wrong content type', async () => {
    const { token } = await register({ diet: 'jain' });
    const before = (await callToolRaw(app.baseUrl, token, 'view_cart')).structuredContent.cart_version;

    const empty = await api('PATCH', '/profile', { token, body: {} });
    const asText = await fetch(`${app.baseUrl}/api/profile`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'text/plain' },
      body: JSON.stringify({ diet: 'nonveg' }),
    });

    expect(empty.status).toBe(400);
    expect(asText.status).toBe(400);
    const after = await callToolRaw(app.baseUrl, token, 'view_cart');
    expect(after.structuredContent.cart_version).toBe(before);
    expect(after.structuredContent.profile.diet).toBe('jain');
  });

  it('keeps the note about an assumed profile until both diet and allergens are stated', async () => {
    const token = await app.mintToken({ diet: 'vegan', allergens: [] });
    const codes = async () =>
      (await callToolRaw(app.baseUrl, token, 'view_cart')).structuredContent.warnings.map(
        (w: Json) => w.code,
      );
    expect(await codes()).toEqual(['PROFILE_ADJUSTED']);

    await api('PATCH', '/profile', { token, body: { address: '12 Test Street' } });
    expect(await codes()).toEqual(['PROFILE_ADJUSTED']);
    await api('PATCH', '/profile', { token, body: { diet: 'veg' } });
    expect(await codes()).toEqual(['PROFILE_ADJUSTED']);

    await api('PATCH', '/profile', { token, body: { diet: 'veg', allergens: ['dairy', 'egg'] } });
    expect(await codes()).toEqual([]);
  });

  it('refuses control characters in an address', async () => {
    const { token } = await register();
    const { status, body } = await api('PATCH', '/profile', { token, body: { address: 'x\u0000y' } });
    expect(status).toBe(400);
    expect(body.error.details.problems[0].field).toBe('address');
  });

  it('replaces untracked allergens and assumptions once the user states the profile exactly', async () => {
    const token = await app.mintToken({ diet: 'vegan', allergens: ['sesame'] });
    expect((await callToolRaw(app.baseUrl, token, 'view_cart')).structuredContent.warnings).toHaveLength(2);

    await api('PATCH', '/profile', { token, body: { diet: 'veg', allergens: ['dairy'] } });
    const cart = await callToolRaw(app.baseUrl, token, 'view_cart');
    expect(cart.structuredContent.warnings).toEqual([]);
    expect(cart.structuredContent.profile).toMatchObject({ diet: 'veg', allergens: ['dairy'] });
  });

  it.each([
    [{ diet: 'carnivore' }, 'diet'],
    [{ allergens: 'peanut' }, 'allergens'],
    [{ budget: '500' }, 'budget'],
    [{ address: 'x'.repeat(201) }, 'address'],
  ])('refuses %j', async (change, field) => {
    const { token } = await register();
    const { status, body } = await api('PATCH', '/profile', { token, body: change });
    expect(status).toBe(400);
    expect(body.error.details.problems[0].field).toBe(field);
  });
});

describe('logs', () => {
  it('invariant 15: hold no password, token or email after registering and logging in', async () => {
    const { email, token } = await register();
    const login = await api('POST', '/auth/login', { body: { email, password: PASSWORD } });
    await api('POST', '/auth/login', { body: { email, password: 'another wrong one' } });
    const logs = app.logLines.join('');
    expect(logs).toContain('/api/auth/login');
    for (const secret of [PASSWORD, 'another wrong one', token, login.body.token as string, email]) {
      expect(logs).not.toContain(secret);
    }
  });
});
