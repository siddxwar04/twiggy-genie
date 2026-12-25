import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { hashPassword, verifyPassword } from '../src/auth/passwords.ts';
import { hashToken } from '../src/auth/tokens.ts';
import { importDataset } from '../src/catalog/import.ts';
import { authTokens, users } from '../src/db/schema.ts';
import { isEmailAddress } from '../src/http/account-routes.ts';
import {
  AUTH_WINDOW_MS,
  createAuthLimits,
  LOGIN_FAILURES_PER_ADDRESS,
  LOGIN_FAILURES_PER_EMAIL,
  LOGIN_FAILURES_PER_EMAIL_EVERYWHERE,
  LOGINS_PER_ADDRESS,
  REGISTRATIONS_PER_ADDRESS,
} from '../src/http/auth-limits.ts';
import { fixtureCopy } from './fixtures/catalogue.ts';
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
      location: null,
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
      location: null,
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
      location: null,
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

  it('invariant 4: an evaluation token cannot edit its profile; it keeps the one it was created with', async () => {
    const token = await app.mintToken({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' });
    const loosened = await api('PATCH', '/profile', { token, body: { diet: 'nonveg', allergens: [] } });
    expect(loosened.status).toBe(401);
    expect(loosened.body.error.next_step).toContain('/api/eval/token');
    // Not even a change that looks harmless: the route is closed to scripts as a whole.
    expect((await api('PATCH', '/profile', { token, body: { address: '12 Test Street' } })).status).toBe(401);

    const cart = await callToolRaw(app.baseUrl, token, 'view_cart');
    expect(cart.structuredContent.profile).toMatchObject({ diet: 'veg', allergens: ['peanut'] });
  });

  it('refuses control characters in an address', async () => {
    const { token } = await register();
    const { status, body } = await api('PATCH', '/profile', { token, body: { address: 'x\u0000y' } });
    expect(status).toBe(400);
    expect(body.error.details.problems[0].field).toBe('address');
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

describe('the limiter, on its own', () => {
  const at = (ms: number) => new Date(Date.UTC(2026, 11, 25) + ms);

  it('counts an attempt when it starts, so a burst of parallel guesses cannot all get through', () => {
    const limits = createAuthLimits();
    // Nothing has failed yet: these are attempts whose outcome is not known.
    const waits = Array.from({ length: LOGIN_FAILURES_PER_EMAIL + 1 }, () =>
      limits.startLogin('a@example.test', '10.0.0.1', at(0)),
    );
    expect(waits.slice(0, LOGIN_FAILURES_PER_EMAIL)).toEqual(
      waits.slice(0, LOGIN_FAILURES_PER_EMAIL).map(() => 0),
    );
    expect(waits.at(-1)).toBe(AUTH_WINDOW_MS / 1000);
  });

  it('is a sliding window: each failure runs out on its own, and the wait is until the next one does', () => {
    const limits = createAuthLimits();
    for (let minute = 0; minute < LOGIN_FAILURES_PER_EMAIL; minute += 1) {
      expect(limits.startLogin('a@example.test', '10.0.0.1', at(minute * 60_000))).toBe(0);
    }
    // The first failure was at minute 0, so it leaves the window at minute 10.
    expect(limits.startLogin('a@example.test', '10.0.0.1', at(5 * 60_000))).toBe(5 * 60);
    expect(limits.startLogin('a@example.test', '10.0.0.1', at(AUTH_WINDOW_MS - 1))).toBe(1);
    expect(limits.startLogin('a@example.test', '10.0.0.1', at(AUTH_WINDOW_MS))).toBe(0);
    // That attempt took the freed place; the next place frees one minute later.
    expect(limits.startLogin('a@example.test', '10.0.0.1', at(AUTH_WINDOW_MS + 1))).toBe(60);
  });

  it('does not count a successful sign-in as a failure of the address', () => {
    const limits = createAuthLimits();
    for (let index = 0; index < LOGIN_FAILURES_PER_ADDRESS * 2; index += 1) {
      const email = `person${index}@example.test`;
      expect(limits.startLogin(email, '10.0.0.1', at(index))).toBe(0);
      limits.loginSucceeded(email, '10.0.0.1', at(index));
    }
  });

  it('a stranger who keeps failing on an email pauses only themselves, never its owner', () => {
    // What a review of the first version showed: one wrong password a second for three
    // hours kept the owner out the whole time. The owner signs in from another address.
    const limits = createAuthLimits();
    let ownerRefused = 0;
    let strangerCounted = 0;
    for (let second = 0; second < 3 * 60 * 60; second += 1) {
      if (limits.startLogin('owner@example.test', '203.0.113.50', at(second * 1000)) === 0)
        strangerCounted += 1;
      if (second % 45 === 0) {
        const startedAt = at(second * 1000 + 500);
        if (limits.startLogin('owner@example.test', '198.51.100.7', startedAt) > 0) ownerRefused += 1;
        else limits.loginSucceeded('owner@example.test', '198.51.100.7', startedAt);
      }
    }
    expect(ownerRefused).toBe(0);
    // The stranger still got only five tries per window.
    expect(strangerCounted).toBe(LOGIN_FAILURES_PER_EMAIL * 18);
  });

  it('one email guessed from many addresses is still stopped, at the wider limit', () => {
    const limits = createAuthLimits();
    let counted = 0;
    for (let machine = 0; machine < 30; machine += 1) {
      for (let attempt = 0; attempt < LOGIN_FAILURES_PER_EMAIL; attempt += 1) {
        if (limits.startLogin('owner@example.test', `10.1.0.${machine}`, at(counted)) === 0) counted += 1;
      }
    }
    expect(counted).toBe(LOGIN_FAILURES_PER_EMAIL_EVERYWHERE);
    // Another email is not affected by it.
    expect(limits.startLogin('other@example.test', '10.1.0.200', at(1000))).toBe(0);
  });

  it('stops sign-ins from one address at a number, right password or not', () => {
    const limits = createAuthLimits();
    for (let index = 0; index < LOGINS_PER_ADDRESS; index += 1) {
      expect(limits.startLogin('me@example.test', '10.0.0.1', at(index))).toBe(0);
      limits.loginSucceeded('me@example.test', '10.0.0.1', at(index));
    }
    expect(limits.startLogin('me@example.test', '10.0.0.1', at(1000))).toBeGreaterThan(0);
    // The same person from another address, and the same address ten minutes later, are fine.
    expect(limits.startLogin('me@example.test', '10.0.0.2', at(1000))).toBe(0);
    expect(limits.startLogin('me@example.test', '10.0.0.1', at(AUTH_WINDOW_MS + 100))).toBe(0);
  });

  it('allows the documented number of registrations from one address and refuses the next', () => {
    const limits = createAuthLimits();
    for (let index = 0; index < REGISTRATIONS_PER_ADDRESS; index += 1) {
      expect(limits.startRegistration('10.0.0.1', at(index))).toBe(0);
    }
    expect(limits.startRegistration('10.0.0.1', at(1000))).toBe(AUTH_WINDOW_MS / 1000 - 1);
    expect(limits.startRegistration('10.0.0.2', at(1000))).toBe(0);
    expect(limits.startRegistration('10.0.0.1', at(AUTH_WINDOW_MS))).toBe(0);
  });
});

describe('limits on signing in and registering', () => {
  // A server of its own with the real sign-in limits and a clock the tests move. Only the
  // registration number is lowered, so that a test need not hash 150 passwords to reach it.
  const REGISTRATIONS_ALLOWED = 3;
  let clock = new Date('2026-12-25T06:00:00Z');
  const advance = (ms: number) => {
    clock = new Date(clock.getTime() + ms);
  };
  let limited: TestApp;
  beforeAll(async () => {
    limited = await startTestApp({
      now: () => clock,
      authLimits: createAuthLimits({
        loginFailuresPerEmail: LOGIN_FAILURES_PER_EMAIL,
        loginFailuresPerAddress: LOGIN_FAILURES_PER_ADDRESS,
        registrationsPerAddress: REGISTRATIONS_ALLOWED,
        windowMs: AUTH_WINDOW_MS,
      }),
    });
  });
  afterAll(async () => {
    await limited.close();
  });
  // Every test starts in a window of its own: whatever the one before counted has run out.
  beforeEach(() => advance(AUTH_WINDOW_MS));

  const WRONG = 'not the password';

  async function post(path: string, body: unknown) {
    const response = await fetch(`${limited.baseUrl}/api${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return {
      status: response.status,
      retryAfter: response.headers.get('retry-after'),
      body: (await response.json()) as Json,
    };
  }
  const logIn = (email: string, password: string) => post('/auth/login', { email, password });
  async function registered(): Promise<string> {
    const email = newEmail();
    expect((await post('/auth/register', { email, password: PASSWORD })).status).toBe(201);
    return email;
  }
  async function failTimes(email: string, times: number) {
    for (let attempt = 0; attempt < times; attempt += 1) {
      expect((await logIn(email, WRONG)).status).toBe(401);
    }
  }

  it('refuses one email after five failures with 429 and Retry-After, identically for a registered and an unregistered email', async () => {
    const known = await registered();
    const unknown = newEmail();
    await failTimes(known, LOGIN_FAILURES_PER_EMAIL);
    await failTimes(unknown, LOGIN_FAILURES_PER_EMAIL);

    const refusedKnown = await logIn(known, WRONG);
    const refusedUnknown = await logIn(unknown, WRONG);
    expect(refusedKnown.status).toBe(429);
    expect(refusedKnown.retryAfter).toBe(String(AUTH_WINDOW_MS / 1000));
    expect(refusedKnown.body).toEqual({
      ok: false,
      error: {
        code: 'RATE_LIMITED',
        message: 'Too many sign-in attempts failed. Signing in is paused for a few minutes.',
        retryable: true,
        details: { retry_after_seconds: AUTH_WINDOW_MS / 1000 },
        next_step: `Wait ${AUTH_WINDOW_MS / 1000} seconds and try again.`,
      },
    });
    // Nothing in the answer tells the two apart, so the limit cannot be used to find accounts.
    expect(refusedUnknown).toEqual(refusedKnown);
  });

  it('refuses even the right password while the limit holds, and lets it in once the window has passed', async () => {
    // Chosen on purpose: the check runs before any hashing, so a guesser learns nothing and
    // costs nothing while paused. The price is that the owner waits too, for one window at most.
    const email = await registered();
    await failTimes(email, LOGIN_FAILURES_PER_EMAIL);

    expect((await logIn(email, PASSWORD)).status).toBe(429);
    advance(AUTH_WINDOW_MS - 1000);
    const almost = await logIn(email, PASSWORD);
    expect(almost.status).toBe(429);
    expect(almost.retryAfter).toBe('1');

    // No permanent lock: nothing has to be reset by anyone. The window simply ends.
    advance(1000);
    const allowed = await logIn(email, PASSWORD);
    expect(allowed.status).toBe(200);
    expect(allowed.body.token).toMatch(/^tg_/);
  });

  it('a successful sign-in resets the count for that email', async () => {
    const email = await registered();
    await failTimes(email, LOGIN_FAILURES_PER_EMAIL - 1);
    expect((await logIn(email, PASSWORD)).status).toBe(200);
    await failTimes(email, LOGIN_FAILURES_PER_EMAIL - 1);
    expect((await logIn(email, PASSWORD)).status).toBe(200);
  });

  it('leaves another email from the same address alone until the address itself has failed twenty times', async () => {
    const paused = await registered();
    const other = await registered();
    await failTimes(paused, LOGIN_FAILURES_PER_EMAIL);
    expect((await logIn(paused, PASSWORD)).status).toBe(429);
    expect((await logIn(other, PASSWORD)).status).toBe(200);

    // The same machine now fails on other emails, never more than five times on one.
    let failures = LOGIN_FAILURES_PER_EMAIL;
    while (failures < LOGIN_FAILURES_PER_ADDRESS) {
      await failTimes(newEmail(), LOGIN_FAILURES_PER_EMAIL);
      failures += LOGIN_FAILURES_PER_EMAIL;
    }
    const refused = await logIn(other, PASSWORD);
    expect(refused.status).toBe(429);
    expect(refused.retryAfter).toBe(String(AUTH_WINDOW_MS / 1000));

    advance(AUTH_WINDOW_MS);
    expect((await logIn(other, PASSWORD)).status).toBe(200);
  });

  it('does not count a request that fails validation', async () => {
    const email = await registered();
    for (let attempt = 0; attempt < LOGIN_FAILURES_PER_EMAIL + 2; attempt += 1) {
      expect((await logIn(email, 'short')).status).toBe(400);
    }
    expect((await logIn(email, PASSWORD)).status).toBe(200);
  });

  it('refuses registrations from one address beyond the limit, with Retry-After, until the window passes', async () => {
    for (let count = 0; count < REGISTRATIONS_ALLOWED; count += 1) await registered();
    // A body that fails validation is not counted and is answered as before.
    expect((await post('/auth/register', { email: 'bad', password: PASSWORD })).status).toBe(400);

    const refused = await post('/auth/register', { email: newEmail(), password: PASSWORD });
    expect(refused.status).toBe(429);
    expect(refused.retryAfter).toBe(String(AUTH_WINDOW_MS / 1000));
    expect(refused.body.error).toMatchObject({
      code: 'RATE_LIMITED',
      retryable: true,
      details: { retry_after_seconds: AUTH_WINDOW_MS / 1000 },
      next_step: expect.stringMatching(/^Wait \d+ seconds/),
    });
    expect(refused.body.token).toBeUndefined();

    advance(AUTH_WINDOW_MS);
    await registered();
  });

  it('does not limit POST /api/eval/token: forty tokens in a row are all answered 200', async () => {
    for (let count = 0; count < 40; count += 1) {
      const response = await fetch(`${limited.baseUrl}/api/eval/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 }),
      });
      expect(response.status).toBe(200);
    }
  });

  it('invariant 15: the log lines of refused sign-ins and registrations hold no email, password or token', async () => {
    const email = await registered();
    await failTimes(email, LOGIN_FAILURES_PER_EMAIL);
    expect((await logIn(email, PASSWORD)).status).toBe(429);
    for (let count = 0; count < REGISTRATIONS_ALLOWED; count += 1) {
      await post('/auth/register', { email: newEmail(), password: PASSWORD });
    }
    const logs = limited.logLines.join('');
    expect(logs).toMatch(/"path":"\/api\/auth\/login","status":429/);
    expect(logs).toMatch(/"path":"\/api\/auth\/register","status":429/);
    for (const secret of [email, PASSWORD, WRONG, 'example.test', 'tg_']) expect(logs).not.toContain(secret);
    // The client address is what the limiter counts by; it is not written down either.
    expect(logs).not.toContain('127.0.0.1');
  });
});

describe('the delivery point of a profile', () => {
  // The fixture has three restaurants in Bengaluru, one in Mumbai and none in Pune.
  beforeAll(async () => {
    await importDataset(app.database.db, fixtureCopy());
  });

  const IN_BENGALURU = { lat: 12.98712, lng: 77.61349 };
  const IN_BENGALURU_ROUNDED = { lat: 12.987, lng: 77.613 };
  const IN_MUMBAI = { lat: 19.07, lng: 72.88 };

  const patch = (token: string, body: unknown) => api('PATCH', '/profile', { token, body });

  it('is set through PATCH /api/profile and kept rounded to three decimal places', async () => {
    const { token, email } = await register({ city: 'Bengaluru' });
    const { status, body } = await patch(token, { location: IN_BENGALURU });
    expect(status).toBe(200);
    expect(body.profile.location).toEqual(IN_BENGALURU_ROUNDED);
    expect(body.delivery_point_removed).toBe(false);
    expect((await api('GET', '/profile', { token })).body.profile.location).toEqual(IN_BENGALURU_ROUNDED);

    // Nothing more exact than that is kept anywhere.
    const [row] = await app.database.db.select().from(users).where(eq(users.email, email));
    expect([row?.deliveryLat, row?.deliveryLng]).toEqual([12.987, 77.613]);
    expect(JSON.stringify(row)).not.toContain('12.98712');
  });

  it('is accepted at registration', async () => {
    const { profile } = await register({ city: 'Bengaluru', location: IN_BENGALURU });
    expect(profile.location).toEqual(IN_BENGALURU_ROUNDED);
  });

  it('is removed by sending null, and other changes leave it alone', async () => {
    const { token } = await register({ city: 'Bengaluru', location: IN_BENGALURU });
    const kept = await patch(token, { address: '12 Test Street', budget: 400 });
    expect(kept.body.profile.location).toEqual(IN_BENGALURU_ROUNDED);
    expect(kept.body.delivery_point_removed).toBe(false);

    const removed = await patch(token, { location: null });
    expect(removed.status).toBe(200);
    expect(removed.body.profile.location).toBeNull();
    // The caller asked for it, so this is not the "removed because of the city" case.
    expect(removed.body.delivery_point_removed).toBe(false);
  });

  it.each([
    ['a latitude above 90', { lat: 90.01, lng: 77.6 }, 'location.lat'],
    ['a latitude below -90', { lat: -91, lng: 77.6 }, 'location.lat'],
    ['a longitude above 180', { lat: 12.9, lng: 180.5 }, 'location.lng'],
    ['a longitude below -180', { lat: 12.9, lng: -181 }, 'location.lng'],
    ['a coordinate sent as text', { lat: '12.9', lng: 77.6 }, 'location.lat'],
    ['a missing longitude', { lat: 12.9 }, 'location.lng'],
    ['a coordinate that is not a number at all', { lat: null, lng: 77.6 }, 'location.lat'],
    ['something that is not a point', 'here', 'location'],
  ])('refuses %s and names the field', async (_label, location, field) => {
    const { token } = await register({ city: 'Bengaluru' });
    const { status, body } = await patch(token, { location });
    expect(status).toBe(400);
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.details.problems.map((problem: { field: string }) => problem.field)).toContain(field);
    expect((await api('GET', '/profile', { token })).body.profile.location).toBeNull();
  });

  it('refuses a point that is not in the city of the profile, and saves nothing else of that request', async () => {
    const { token } = await register({ city: 'Bengaluru', diet: 'veg' });
    const before = (await callToolRaw(app.baseUrl, token, 'view_cart')).structuredContent.cart_version;

    const { status, body } = await patch(token, { location: IN_MUMBAI, diet: 'nonveg' });
    expect(status).toBe(400);
    expect(body.error).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'That point is not in Bengaluru.',
      details: { field: 'location' },
    });

    const profile = (await api('GET', '/profile', { token })).body.profile;
    expect(profile).toMatchObject({ location: null, diet: 'veg' });
    const after = (await callToolRaw(app.baseUrl, token, 'view_cart')).structuredContent.cart_version;
    expect(after).toBe(before);
  });

  it('refuses the same point at registration, and creates no account', async () => {
    const email = newEmail();
    const { status, body } = await api('POST', '/auth/register', {
      body: { email, password: PASSWORD, city: 'Bengaluru', location: IN_MUMBAI },
    });
    expect(status).toBe(400);
    expect(body.error.message).toBe('That point is not in Bengaluru.');
    expect(await app.database.db.select().from(users).where(eq(users.email, email))).toEqual([]);
  });

  it('needs a city: a point cannot be checked against nothing', async () => {
    const { token } = await register();
    const { status, body } = await patch(token, { location: IN_BENGALURU });
    expect(status).toBe(400);
    expect(body.error.message).toBe('Choose a city before setting a delivery point.');
  });

  it('refuses a point for a city that has no restaurants, because its centre is not known', async () => {
    const { token } = await register({ city: 'Pune' });
    const { status, body } = await patch(token, { location: { lat: 18.52, lng: 73.86 } });
    expect(status).toBe(400);
    expect(body.error.message).toMatch(/^No restaurant is listed in Pune/);
  });

  it('removes the point, and says so, when the city changes to one the point is not in', async () => {
    const { token } = await register({ city: 'Bengaluru', location: IN_BENGALURU });
    const { status, body } = await patch(token, { city: 'Mumbai' });
    expect(status).toBe(200);
    expect(body.profile).toMatchObject({ city: 'Mumbai', location: null });
    expect(body.delivery_point_removed).toBe(true);
    expect((await api('GET', '/profile', { token })).body.profile.location).toBeNull();
  });

  it('removes the point when the city is cleared', async () => {
    const { token } = await register({ city: 'Bengaluru', location: IN_BENGALURU });
    const { body } = await patch(token, { city: null });
    expect(body.profile).toMatchObject({ city: null, location: null });
    expect(body.delivery_point_removed).toBe(true);
  });

  it('takes a new city and a point in it together', async () => {
    const { token } = await register({ city: 'Bengaluru', location: IN_BENGALURU });
    const { status, body } = await patch(token, { city: 'Mumbai', location: IN_MUMBAI });
    expect(status).toBe(200);
    expect(body.profile).toMatchObject({ city: 'Mumbai', location: IN_MUMBAI });
    expect(body.delivery_point_removed).toBe(false);
  });

  it('never leaves a point of one city on a profile of another when both change at once', async () => {
    // Whichever request the database takes first, the point cannot survive: set first, it is
    // dropped by the change of city; set second, it is refused for not being in Mumbai.
    for (let round = 0; round < 3; round += 1) {
      const { token } = await register({ city: 'Bengaluru' });
      const [moved, pointed] = await Promise.all([
        patch(token, { city: 'Mumbai' }),
        patch(token, { location: IN_BENGALURU }),
      ]);
      expect(moved.status).toBe(200);
      expect([200, 400]).toContain(pointed.status);
      const profile = (await api('GET', '/profile', { token })).body.profile;
      expect(profile).toMatchObject({ city: 'Mumbai', location: null });
    }
  });

  it('invariant 8: setting or removing the point bumps the cart version, because the estimate of a preview depends on it', async () => {
    const { token } = await register({ city: 'Bengaluru' });
    const version = async () =>
      (await callToolRaw(app.baseUrl, token, 'view_cart')).structuredContent.cart_version as number;
    const start = await version();
    await patch(token, { location: IN_BENGALURU });
    expect(await version()).toBe(start + 1);
    await patch(token, { location: null });
    expect(await version()).toBe(start + 2);
  });

  it('does not appear in the profile that tool results repeat', async () => {
    const { token } = await register({ city: 'Bengaluru', location: IN_BENGALURU });
    const cart = await callToolRaw(app.baseUrl, token, 'view_cart');
    expect(Object.keys(cart.structuredContent.profile).sort()).toEqual([
      'allergens',
      'budget',
      'city',
      'diet',
    ]);
    expect(JSON.stringify(cart.structuredContent)).not.toContain('12.987');
  });

  it('invariant 15: the location is not logged, whether it was saved or refused', async () => {
    const { token } = await register({ city: 'Bengaluru', location: { lat: 12.94321, lng: 77.65432 } });
    await patch(token, { location: { lat: 12.91234, lng: 77.56789 } });
    await patch(token, { location: { lat: 19.01234, lng: 72.81234 } });
    await patch(token, { location: { lat: 123.456, lng: 77.6 } });
    const logs = app.logLines.join('');
    expect(logs).toContain('"path":"/api/profile"');
    for (const coordinate of ['12.943', '77.654', '12.912', '77.567', '19.012', '72.812', '123.456']) {
      expect(logs).not.toContain(coordinate);
    }
  });
});
