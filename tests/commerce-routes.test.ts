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

describe('the REST routes need a token', () => {
  it.each([
    ['GET', '/cart'],
    ['POST', '/cart/items'],
    ['DELETE', '/cart/constraints'],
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

describe('DELETE /api/cart/constraints', () => {
  it('removes the extra constraints, keeps the lines, and makes an earlier confirmation stale', async () => {
    const user = await client();
    const cart = await user.tool('add_to_cart', {
      dish_id: 'D9001',
      diet: 'veg',
      exclude_allergens: ['peanut'],
      max_total: 500,
    });
    const preview = await user.tool('preview_order');

    const { status, body } = await user.rest('DELETE', '/cart/constraints');
    expect(status).toBe(200);
    expect(body).toMatchObject({
      total: 90,
      constraints: { diet: null, exclude_allergens: [], max_total: null },
      cart_version: cart.cart_version + 1,
    });
    const placed = await user.tool('place_order', { confirmation_id: preview.confirmation_id });
    expect(placed.error.code).toBe('CONFIRMATION_STALE');
  });

  it('changes nothing when there is nothing to remove', async () => {
    const user = await client();
    const cart = await user.tool('add_to_cart', { dish_id: 'D9001' });
    expect((await user.rest('DELETE', '/cart/constraints')).body.cart_version).toBe(cart.cart_version);
  });

  it('invariant 3: never loosens the profile itself', async () => {
    const user = await client({ ...NONVEG, diet: 'veg', allergens: ['peanut'] });
    await user.rest('DELETE', '/cart/constraints');
    expect((await user.tool('add_to_cart', { dish_id: 'D9003' })).error.code).toBe('ALLERGEN_VIOLATION');
    expect((await user.tool('add_to_cart', { dish_id: 'D9004' })).error.code).toBe('DIET_VIOLATION');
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
