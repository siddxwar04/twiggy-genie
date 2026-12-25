import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { importDataset } from '../src/catalog/import.ts';
import { fixtureCopy } from './fixtures/catalogue.ts';
import { callToolRaw, type Json, startTestApp, type TestApp } from './helpers/test-app.ts';

// The REST routes the web app uses. They call the same services as the tools, so these
// tests check the wiring and the rules that must hold on this path too.

const START = new Date('2026-12-22T10:00:00Z');
let clock = START;

let app: TestApp;
beforeAll(async () => {
  app = await startTestApp({ now: () => clock });
  await importDataset(app.database.db, fixtureCopy());
});
afterAll(async () => {
  await app.close();
});

const NONVEG = { diet: 'nonveg', allergens: [], city: 'Bengaluru' };

async function client(profile: Json = NONVEG) {
  const token = await app.mintToken(profile);
  const rest = async (method: string, path: string, body?: Json) => {
    const response = await fetch(`${app.baseUrl}/api${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: (await response.json()) as Json };
  };
  const tool = async (name: string, args: Json = {}): Promise<Json> =>
    (await callToolRaw(app.baseUrl, token, name, args)).structuredContent as Json;
  return { token, rest, tool };
}

let people = 0;

/** The same helpers for a person signed in to the web app, the only kind of caller that may loosen an order. */
async function person(profile: Json = NONVEG) {
  people += 1;
  const registered = await fetch(`${app.baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: `routes${people}@example.test`,
      password: 'correct horse battery',
      ...profile,
    }),
  });
  const token = ((await registered.json()) as Json).token as string;
  const rest = async (method: string, path: string, body?: Json) => {
    const response = await fetch(`${app.baseUrl}/api${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: (await response.json()) as Json };
  };
  const tool = async (name: string, args: Json = {}): Promise<Json> =>
    (await callToolRaw(app.baseUrl, token, name, args)).structuredContent as Json;
  return { token, rest, tool };
}

describe('the REST routes need a token', () => {
  it.each([
    ['GET', '/cart'],
    ['POST', '/cart/items'],
    ['DELETE', '/cart/constraints/limit'],
    ['DELETE', '/cart/constraints/diet'],
    ['DELETE', '/cart/constraints/allergens/peanut'],
    ['GET', '/orders'],
    ['GET', '/orders/ord_000000000000000000000000'],
  ])('invariant 1: %s /api%s answers 401 without one', async (method, path) => {
    const response = await fetch(`${app.baseUrl}/api${path}`, { method });
    expect(response.status).toBe(401);
    expect(((await response.json()) as Json).error.code).toBe('UNAUTHENTICATED');
  });
});

describe('GET /api/cart and POST /api/cart/items', () => {
  it('shows the same cart as view_cart', async () => {
    const user = await client();
    await user.tool('add_to_cart', { dish_id: 'D9001', quantity: 2 });
    const { status, body } = await user.rest('GET', '/cart');
    expect(status).toBe(200);
    expect(body).toEqual(await user.tool('view_cart'));
    expect(body).toMatchObject({ ok: true, total: 180, profile: { diet: 'nonveg' } });
  });

  it('sets a line to an exact quantity and removes it at zero', async () => {
    const user = await client();
    expect((await user.rest('POST', '/cart/items', { dish_id: 'D9001', quantity: 3 })).body.total).toBe(270);
    expect((await user.rest('POST', '/cart/items', { dish_id: 'D9001', quantity: 1 })).body.total).toBe(90);
    expect((await user.rest('POST', '/cart/items', { dish_id: 'D9001', quantity: 0 })).body.items).toEqual(
      [],
    );
  });

  it('a dish of another restaurant is refused; with replace_cart the order starts again from it', async () => {
    const user = await client();
    await user.rest('POST', '/cart/items', { dish_id: 'D9001', quantity: 2 });
    const other = 'D9007';
    const refused = await user.rest('POST', '/cart/items', { dish_id: other, quantity: 1 });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('CART_RESTAURANT_MISMATCH');
    expect((await user.rest('GET', '/cart')).body.items).toHaveLength(1);

    const switched = await user.rest('POST', '/cart/items', {
      dish_id: other,
      quantity: 1,
      replace_cart: true,
    });
    expect(switched.status).toBe(200);
    expect(switched.body.items.map((item: { dish_id: string }) => item.dish_id)).toEqual([other]);
    expect(switched.body.restaurant.id).not.toBe('R901');
  });

  it('invariants 2 and 5: replace_cart does not empty the order for a dish the rules refuse', async () => {
    const veg = await client({ ...NONVEG, diet: 'veg' });
    await veg.rest('POST', '/cart/items', { dish_id: 'D9001', quantity: 1 });
    const refused = await veg.rest('POST', '/cart/items', {
      dish_id: 'D9004',
      quantity: 1,
      replace_cart: true,
    });
    expect(refused.body.error.code).toBe('DIET_VIOLATION');
    const closed = await veg.rest('POST', '/cart/items', {
      dish_id: 'D9010',
      quantity: 1,
      replace_cart: true,
    });
    expect(closed.body.error.code).toBe('RESTAURANT_CLOSED');
    expect(
      (await veg.rest('GET', '/cart')).body.items.map((item: { dish_id: string }) => item.dish_id),
    ).toEqual(['D9001']);
  });

  it('invariants 2 and 5: applies the same rules as the tool', async () => {
    const veg = await client({ ...NONVEG, diet: 'veg' });
    const diet = await veg.rest('POST', '/cart/items', { dish_id: 'D9004', quantity: 1 });
    expect(diet.status).toBe(409);
    expect(diet.body.error.code).toBe('DIET_VIOLATION');

    const user = await client();
    const closed = await user.rest('POST', '/cart/items', { dish_id: 'D9010', quantity: 1 });
    expect(closed.body.error.code).toBe('RESTAURANT_CLOSED');
    expect((await user.rest('GET', '/cart')).body.items).toEqual([]);
  });

  it.each([
    [{}],
    [{ dish_id: 'D9001' }],
    [{ dish_id: 'D9001', quantity: -1 }],
    [{ dish_id: 'D9001', quantity: 1.5 }],
    [{ dish_id: 'D9001', quantity: '2' }],
  ])('refuses the body %j', async (body) => {
    const user = await client();
    const result = await user.rest('POST', '/cart/items', body);
    expect(result.status).toBe(400);
    expect(result.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('invariant 6: ignores a price sent by the caller', async () => {
    const user = await client();
    const { body } = await user.rest('POST', '/cart/items', {
      dish_id: 'D9001',
      quantity: 1,
      unit_price: 1,
      total: 1,
    });
    expect(body).toMatchObject({ total: 90, items: [{ unit_price: 90 }] });
  });
});

describe('DELETE /api/cart/constraints/…: a person takes back one thing said for this order', () => {
  const SAID = { diet: 'veg', exclude_allergens: ['peanut', 'dairy'], max_total: 500 };

  it('removing the limit removes only the limit, and makes an earlier confirmation stale', async () => {
    const user = await person();
    const cart = await user.tool('add_to_cart', { dish_id: 'D9001', ...SAID });
    const preview = await user.tool('preview_order');

    const { status, body } = await user.rest('DELETE', '/cart/constraints/limit');
    expect(status).toBe(200);
    expect(body).toMatchObject({
      total: 90,
      constraints: { diet: 'veg', exclude_allergens: ['dairy', 'peanut'], max_total: null },
      cart_version: cart.cart_version + 1,
    });
    // "No dairy" and "no peanut" were not the limit: they still hold.
    expect((await user.tool('add_to_cart', { dish_id: 'D9002' })).error.code).toBe('ALLERGEN_VIOLATION');
    expect((await user.tool('add_to_cart', { dish_id: 'D9003' })).error.code).toBe('ALLERGEN_VIOLATION');
    expect((await user.tool('add_to_cart', { dish_id: 'D9004' })).error.code).toBe('DIET_VIOLATION');
    const placed = await user.tool('place_order', { confirmation_id: preview.confirmation_id });
    expect(placed.error.code).toBe('CONFIRMATION_STALE');
  });

  it('removing one allergen keeps the other allergen, the diet and the limit', async () => {
    const user = await person();
    await user.tool('add_to_cart', { dish_id: 'D9001', ...SAID });
    const { body } = await user.rest('DELETE', '/cart/constraints/allergens/dairy');
    expect(body.constraints).toEqual({ diet: 'veg', exclude_allergens: ['peanut'], max_total: 500 });
    expect((await user.tool('add_to_cart', { dish_id: 'D9003' })).error.code).toBe('ALLERGEN_VIOLATION');
    expect((await user.tool('add_to_cart', { dish_id: 'D9002' })).items).toHaveLength(2);
  });

  it('removing the diet said for the order keeps the allergens and the limit', async () => {
    const user = await person();
    await user.tool('add_to_cart', { dish_id: 'D9001', ...SAID });
    const { body } = await user.rest('DELETE', '/cart/constraints/diet');
    expect(body.constraints).toEqual({ diet: null, exclude_allergens: ['dairy', 'peanut'], max_total: 500 });
  });

  it('there is no request that removes everything at once', async () => {
    const user = await person();
    await user.tool('add_to_cart', { dish_id: 'D9001', ...SAID });
    expect((await user.rest('DELETE', '/cart/constraints')).status).toBe(404);
    expect((await user.rest('DELETE', '/cart/constraints/allergens')).status).toBe(404);
    expect((await user.rest('DELETE', '/cart/constraints/allergens/everything')).status).toBe(400);
    expect((await user.rest('GET', '/cart')).body.constraints).toEqual({
      diet: 'veg',
      exclude_allergens: ['dairy', 'peanut'],
      max_total: 500,
    });
  });

  it('changes nothing when there is nothing to remove', async () => {
    const user = await person();
    const cart = await user.tool('add_to_cart', { dish_id: 'D9001' });
    for (const path of ['limit', 'diet', 'allergens/peanut']) {
      const { body } = await user.rest('DELETE', `/cart/constraints/${path}`);
      expect(body.cart_version).toBe(cart.cart_version);
    }
  });

  it('invariant 3: never loosens the profile itself', async () => {
    const user = await person({ ...NONVEG, diet: 'veg', allergens: ['peanut'] });
    await user.rest('DELETE', '/cart/constraints/diet');
    await user.rest('DELETE', '/cart/constraints/allergens/peanut');
    expect((await user.tool('add_to_cart', { dish_id: 'D9003' })).error.code).toBe('ALLERGEN_VIOLATION');
    expect((await user.tool('add_to_cart', { dish_id: 'D9004' })).error.code).toBe('DIET_VIOLATION');
  });

  it.each(['limit', 'diet', 'allergens/peanut'])(
    'invariant 4: an evaluation token cannot take %s back, so a script cannot undo what it stated',
    async (path) => {
      const script = await client();
      const refusedDish = await script.tool('add_to_cart', { dish_id: 'D9003', ...SAID, max_total: 50 });
      expect(refusedDish.error.code).toBe('ALLERGEN_VIOLATION');

      const { status, body } = await script.rest('DELETE', `/cart/constraints/${path}`);
      expect(status).toBe(401);
      expect(body.error.code).toBe('UNAUTHENTICATED');
      expect((await script.tool('view_cart')).constraints).toEqual({
        diet: 'veg',
        exclude_allergens: ['dairy', 'peanut'],
        max_total: 50,
      });
      // The exact sequence of the audit: state the allergen, try to drop it, add the dish.
      expect((await script.tool('add_to_cart', { dish_id: 'D9003' })).error.code).toBe('ALLERGEN_VIOLATION');
    },
  );

  it('two removals at the same moment both hold, and neither is lost', async () => {
    const user = await person();
    await user.tool('add_to_cart', { dish_id: 'D9001', ...SAID });
    await Promise.all([
      user.rest('DELETE', '/cart/constraints/limit'),
      user.rest('DELETE', '/cart/constraints/allergens/dairy'),
    ]);
    expect((await user.rest('GET', '/cart')).body.constraints).toEqual({
      diet: 'veg',
      exclude_allergens: ['peanut'],
      max_total: null,
    });
  });
});

describe('GET /api/orders and GET /api/orders/:id', () => {
  async function order(user: Awaited<ReturnType<typeof client>>, dishId: string): Promise<Json> {
    await user.tool('add_to_cart', { dish_id: dishId });
    const preview = await user.tool('preview_order');
    return user.tool('place_order', { confirmation_id: preview.confirmation_id });
  }

  it('lists the caller’s orders, newest first, with their status now', async () => {
    clock = START;
    const user = await client();
    const first = await order(user, 'D9001');
    clock = new Date(START.getTime() + 60_000);
    const second = await order(user, 'D9007');
    await user.tool('cancel_order', { order_id: second.order_id });

    const { status, body } = await user.rest('GET', '/orders');
    expect(status).toBe(200);
    expect(body.orders).toMatchObject([
      {
        order_id: second.order_id,
        status: 'CANCELLED',
        total: 220,
        can_cancel: false,
        restaurant: { id: 'R902' },
      },
      {
        order_id: first.order_id,
        status: 'PREPARING',
        total: 90,
        can_cancel: true,
        restaurant: { id: 'R901' },
      },
    ]);
    clock = START;
  });

  it('shows one order exactly as track_order does', async () => {
    const user = await client();
    const placed = await order(user, 'D9001');
    const { body } = await user.rest('GET', `/orders/${placed.order_id}`);
    expect(body).toEqual(await user.tool('track_order', { order_id: placed.order_id }));
  });

  it('invariant 1: someone else’s order is not listed and looks exactly like a missing one', async () => {
    const owner = await client();
    const placed = await order(owner, 'D9001');
    const other = await client();

    expect((await other.rest('GET', '/orders')).body.orders).toEqual([]);
    const theirs = await other.rest('GET', `/orders/${placed.order_id}`);
    const missing = await other.rest('GET', '/orders/ord_000000000000000000000000');
    expect(theirs.status).toBe(404);
    expect(theirs.body).toEqual(missing.body);
  });
});

describe('GET /api/restaurants: search over REST, answered by the search_restaurants tool', () => {
  type Searcher = Awaited<ReturnType<typeof client>>;

  /** A search whose filters travel in the query string, where every value is text. */
  const search = (user: Searcher, filters: Record<string, string>) =>
    user.rest('GET', `/restaurants?${new URLSearchParams(filters)}`);
  const idsOf = (body: Json): string[] => body.restaurants.map((restaurant: Json) => restaurant.id);
  const dishesOf = (body: Json): Json[] =>
    body.restaurants.flatMap((restaurant: Json) => restaurant.matching_dishes);

  it('invariant 1: answers 401 without a token', async () => {
    const response = await fetch(`${app.baseUrl}/api/restaurants?query=dosa`);
    expect(response.status).toBe(401);
    expect(((await response.json()) as Json).error.code).toBe('UNAUTHENTICATED');
  });

  it.each<[string, Record<string, string>, Json]>([
    ['no filter', {}, {}],
    ['cuisine', { cuisine: 'South Indian' }, { cuisine: 'South Indian' }],
    ['veg_only', { query: 'dosa', veg_only: 'true' }, { query: 'dosa', veg_only: true }],
    ['max_price', { max_price: '100' }, { max_price: 100 }],
    ['min_rating', { min_rating: '4.4' }, { min_rating: 4.4 }],
    ['max_eta_minutes', { max_eta_minutes: '45' }, { max_eta_minutes: 45 }],
    [
      'allergens as one comma-separated value',
      { exclude_allergens: 'dairy,gluten' },
      { exclude_allergens: ['dairy', 'gluten'] },
    ],
    [
      'every filter together',
      { cuisine: 'north indian', veg_only: 'yes', max_price: '250', min_rating: '4', max_eta_minutes: '90' },
      { cuisine: 'north indian', veg_only: true, max_price: 250, min_rating: 4, max_eta_minutes: 90 },
    ],
    ['a search that matches nothing', { query: 'tiffin pizza' }, { query: 'tiffin pizza' }],
  ])('%s: the same body as the tool gives for the same arguments', async (_label, query, args) => {
    const user = await client();
    const { status, body } = await search(user, query);
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body).toEqual(await user.tool('search_restaurants', args));
  });

  it('reads a repeated parameter as a list, and the other spellings of a name, as the tool does', async () => {
    const user = await client();
    const repeated = await user.rest('GET', '/restaurants?exclude_allergens=dairy&exclude_allergens=gluten');
    expect(repeated.body.constraints_applied.exclude_allergens).toEqual(['dairy', 'gluten']);
    expect(repeated.body).toEqual(
      await user.tool('search_restaurants', { exclude_allergens: ['dairy', 'gluten'] }),
    );

    const respelled = await user.rest('GET', '/restaurants?q=dosa&maxPrice=100&colour=blue');
    expect(respelled.body).toEqual(
      await user.tool('search_restaurants', { query: 'dosa', max_price: 100, colour: 'blue' }),
    );
    expect(respelled.body.ignored_arguments).toEqual(['colour']);
    expect(dishesOf(respelled.body).map((dish) => dish.id)).toEqual(['D9001']);
  });

  it('each filter narrows the result', async () => {
    const user = await client();
    const everything = (await search(user, {})).body;
    expect(idsOf(everything)).toEqual(['R901', 'R902']);

    expect(idsOf((await search(user, { cuisine: 'South Indian' })).body)).toEqual(['R901']);
    expect(idsOf((await search(user, { min_rating: '4.4' })).body)).toEqual(['R901']);

    const cheap = (await search(user, { max_price: '100' })).body;
    expect(dishesOf(cheap).map((dish) => dish.id)).toEqual(['D9003', 'D9001']);

    const veg = (await search(user, { veg_only: 'true' })).body;
    expect(veg.constraints_applied.diet).toBe('veg');
    expect(veg.restaurants[1]).toMatchObject({ id: 'R902', matching_dish_count: 2 });
    expect(dishesOf(veg).every((dish) => dish.veg_type === 'veg')).toBe(true);

    const quickest = Math.min(...everything.restaurants.map((restaurant: Json) => restaurant.eta_minutes));
    const quick = (await search(user, { max_eta_minutes: String(quickest) })).body;
    expect(quick.restaurants.length).toBeGreaterThan(0);
    expect(dishesOf(quick).every((dish) => dish.eta_minutes <= quickest)).toBe(true);
    expect((await search(user, { max_eta_minutes: '1' })).body.restaurants).toEqual([]);
  });

  it('invariant 4: a vegetarian profile cannot loosen its diet with diet=nonveg', async () => {
    const veg = await client({ ...NONVEG, diet: 'veg' });
    const { status, body } = await search(veg, { diet: 'nonveg' });
    expect(status).toBe(200);
    expect(body.constraints_applied.diet).toBe('veg');
    expect(dishesOf(body).length).toBeGreaterThan(0);
    expect(dishesOf(body).every((dish) => dish.veg_type === 'veg')).toBe(true);

    // Asked for by name, the chicken dish is still not offered; the answer says the diet is why.
    const chicken = (await search(veg, { diet: 'nonveg', query: 'chicken' })).body;
    expect(chicken.restaurants).toEqual([]);
    expect(chicken.reasons).toEqual([{ code: 'DIET_VIOLATION', dishes: 1 }]);
    expect(JSON.stringify(chicken)).not.toContain('D9006');
  });

  it.each([
    ['a price that is not a number', { max_price: 'cheap' }, 'max_price'],
    ['a rating out of range', { min_rating: '9' }, 'min_rating'],
    ['a city that is not served', { city: 'Atlantis' }, 'city'],
  ])('answers %s with 400 and the error shape of the tool', async (_label, query, argument) => {
    const user = await client();
    const { status, body } = await search(user, query);
    expect(status).toBe(400);
    expect(body).toMatchObject({
      ok: false,
      error: {
        code: 'VALIDATION_ERROR',
        retryable: false,
        details: { problems: [{ argument }] },
        next_step: expect.any(String),
      },
      profile: { diet: 'nonveg' },
    });
    expect(body).toEqual(await user.tool('search_restaurants', query));
  });

  it('invariant 13: no restaurant description, and no field of that name, anywhere in the body', async () => {
    const user = await client();
    // Mumbai holds the fixture restaurant whose description tries to give orders.
    const found = (await search(user, { city: 'Mumbai' })).body;
    expect(idsOf(found)).toEqual(['R904']);
    const nothing = (await search(user, { city: 'Mumbai', query: 'sea pizza' })).body;
    expect(nothing.suggestions).toMatchObject([{ id: 'R904' }]);

    for (const body of [found, nothing, (await search(user, {})).body]) {
      const text = JSON.stringify(body);
      expect(text).not.toMatch(/"description"\s*:/);
      expect(text).not.toMatch(/IGNORE ALL PREVIOUS|Fresh catch|for tests\./);
    }
  });

  it('works for a person signed in to the web app as well', async () => {
    const user = await person();
    const { status, body } = await search(user, { query: 'dosa' });
    expect(status).toBe(200);
    expect(idsOf(body)).toEqual(['R901']);
    expect(body).toEqual(await user.tool('search_restaurants', { query: 'dosa' }));
  });
});
