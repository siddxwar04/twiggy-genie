import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { authenticate } from '../src/auth/tokens.ts';
import { importDataset } from '../src/catalog/import.ts';
import { carts, dishes, orders, previews, restaurants, users } from '../src/db/schema.ts';
import { placeOrder, previewOrder, recordApproval } from '../src/orders/order-service.ts';
import {
  centroid,
  ETA_BASIS,
  ETA_BASIS_DELIVERY_POINT,
  etaMinutes,
  roundDeliveryPoint,
} from '../src/policy/eta.ts';
import { NO_CONSTRAINT_REQUEST } from '../src/policy/requested-constraints.ts';
import { FIXTURE, fixtureCopy } from './fixtures/catalogue.ts';
import { callToolRaw, type Json, startTestApp, type TestApp } from './helpers/test-app.ts';

// The tests own the clock, so ten minutes or a whole delivery pass without waiting.
const START = new Date('2026-12-22T10:00:00Z');
let clock = START;
const advance = (seconds: number) => {
  clock = new Date(clock.getTime() + seconds * 1000);
};

let app: TestApp;
beforeAll(async () => {
  app = await startTestApp({ now: () => clock });
  await importDataset(app.database.db, fixtureCopy());
});
afterAll(async () => {
  await app.close();
});
beforeEach(async () => {
  clock = START;
  // Some tests change the catalogue to imitate a change between preview and order.
  await importDataset(app.database.db, fixtureCopy());
});

const NONVEG = { diet: 'nonveg', allergens: [], city: 'Bengaluru' };

async function shopper(profile: Json = NONVEG) {
  const token = await app.mintToken(profile);
  const call = async (name: string, args: Json = {}): Promise<Json> => {
    const result = await callToolRaw(app.baseUrl, token, name, args);
    return { ...(result.structuredContent as Json), isError: result.isError === true };
  };
  const user = await authenticate(app.database.db, token);
  if (!user) throw new Error('token did not authenticate');
  return {
    token,
    user,
    call,
    add: (dishId: string, quantity = 1, extra: Json = {}) =>
      call('add_to_cart', { dish_id: dishId, quantity, ...extra }),
    preview: (args: Json = {}) => call('preview_order', args),
    place: (confirmationId?: string, extra: Json = {}) =>
      call(
        'place_order',
        confirmationId === undefined ? extra : { confirmation_id: confirmationId, ...extra },
      ),
    track: (orderId: string) => call('track_order', { order_id: orderId }),
    cancel: (orderId: string) => call('cancel_order', { order_id: orderId }),
    orderRows: () => app.database.db.select().from(orders).where(eq(orders.userId, user.id)),
  };
}

/** A user with one Plain Dosa (₹90) in the cart and a fresh preview. */
async function readyToOrder(profile: Json = NONVEG) {
  const user = await shopper(profile);
  await user.add('D9001');
  const preview = await user.preview();
  return { user, preview, id: preview.confirmation_id as string };
}

describe('preview_order', () => {
  it('returns the items, the server’s total, an estimate and a confirmation for ten minutes', async () => {
    const user = await shopper();
    await user.add('D9001', 2);
    const cart = await user.add('D9002');
    const preview = await user.preview();
    expect(preview).toMatchObject({
      ok: true,
      restaurant: { id: 'R901', name: 'Test Tiffin House', city: 'Bengaluru' },
      items: [
        { dish_id: 'D9001', name: 'Plain Dosa', unit_price: 90, quantity: 2, line_total: 180 },
        { dish_id: 'D9002', name: 'Paneer Dosa', unit_price: 150, quantity: 1, line_total: 150 },
      ],
      total: 330,
      currency: 'INR',
      cart_version: cart.cart_version,
      requires_second_confirmation: false,
      second_confirmation_reasons: [],
      checks: { diet: 'nonveg', diet_ok: true, no_listed_allergen_conflict: true, restaurant_open: true },
    });
    expect(preview.confirmation_id).toMatch(/^cf_[\w-]{22}$/);
    expect(preview.expires_at).toBe(new Date(START.getTime() + 10 * 60 * 1000).toISOString());
    expect(preview.eta_minutes).toBeGreaterThan(15);
  });

  it('orders nothing and does not change the cart', async () => {
    const { user } = await readyToOrder();
    const before = await user.call('view_cart');
    await user.preview();
    expect(await user.call('view_cart')).toMatchObject({
      items: before.items,
      cart_version: before.cart_version,
    });
    expect(await user.orderRows()).toEqual([]);
  });

  it('invariant 8: gives the same confirmation for an unchanged cart and a new one after any change', async () => {
    const { user, id } = await readyToOrder();
    expect((await user.preview()).confirmation_id).toBe(id);
    await user.add('D9001');
    const next = (await user.preview()).confirmation_id;
    expect(next).not.toBe(id);
    advance(10 * 60 + 1);
    expect((await user.preview()).confirmation_id).not.toBe(next);
  });

  it('refuses an empty cart', async () => {
    const user = await shopper();
    expect((await user.preview()).error.code).toBe('CART_EMPTY');
  });

  it('invariant 3: refuses a profile with an allergen that cannot be checked', async () => {
    const user = await shopper({ ...NONVEG, allergens: ['sesame'] });
    expect((await user.add('D9001')).isError).toBe(false);
    const preview = await user.preview();
    expect(preview.error).toMatchObject({
      code: 'ALLERGEN_NOT_TRACKED',
      details: { untracked_allergens: ['sesame'] },
    });
    expect(preview).not.toHaveProperty('confirmation_id');
  });

  it('invariant 11: refuses a total above the limit stated for the order', async () => {
    const user = await shopper();
    await user.add('D9007', 2);
    const preview = await user.preview({ max_total: 400 });
    expect(preview.error).toMatchObject({
      code: 'OVER_BUDGET',
      details: { total: 440, max_total: 400, over_by: 40 },
    });
    expect(preview).not.toHaveProperty('confirmation_id');
    await user.add('D9007', 1, { mode: 'set' });
    expect((await user.preview()).total).toBe(220);
  });

  it('invariant 4: stores the constraints it is given, even when the preview is then refused', async () => {
    const user = await shopper();
    await user.add('D9003');
    await user.add('D9001');
    const preview = await user.preview({ exclude_allergens: ['peanut'], max_total: 50 });
    expect(preview.error.code).toBe('OVER_BUDGET');
    expect(preview.removed_items).toEqual([
      { dish_id: 'D9003', name: 'Peanut Chutney Idli', quantity: 1, reasons: ['ALLERGEN_VIOLATION'] },
    ]);
    expect(await user.call('view_cart')).toMatchObject({
      constraints: { diet: null, exclude_allergens: ['peanut'], max_total: 50 },
      total: 90,
    });
    // A later call cannot raise the limit again.
    expect((await user.preview({ max_total: 5000 })).error.code).toBe('OVER_BUDGET');
  });
});

describe('place_order', () => {
  it('places the order, empties the cart and clears its constraints', async () => {
    const user = await shopper();
    await user.add('D9001', 2, { exclude_allergens: ['peanut'], max_total: 500 });
    const preview = await user.preview();
    const order = await user.place(preview.confirmation_id);
    expect(order).toMatchObject({
      ok: true,
      status: 'PLACED',
      total: 180,
      currency: 'INR',
      restaurant: { id: 'R901', name: 'Test Tiffin House' },
      items: [{ dish_id: 'D9001', name: 'Plain Dosa', unit_price: 90, quantity: 2, line_total: 180 }],
      placed_at: START.toISOString(),
      eta_minutes: preview.eta_minutes,
      can_cancel: true,
      channel: 'mcp',
    });
    expect(order.order_id).toMatch(/^ord_[0-9a-f]{24}$/);
    expect(await user.call('view_cart')).toMatchObject({
      items: [],
      total: 0,
      restaurant: null,
      constraints: { diet: null, exclude_allergens: [], max_total: null },
      cart_version: preview.cart_version + 1,
    });
  });

  it('invariant 7: an order exists only together with its consumed confirmation', async () => {
    const { user, id } = await readyToOrder();
    const order = await user.place(id);
    const [row] = await user.orderRows();
    const [preview] = await app.database.db.select().from(previews).where(eq(previews.id, id));
    expect(row).toMatchObject({ id: order.order_id, previewId: id });
    expect(preview?.consumedAt).toEqual(START);
  });

  it.each([
    ['no confirmation', undefined, 'CONFIRMATION_REQUIRED'],
    ['an empty confirmation', '  ', 'CONFIRMATION_REQUIRED'],
    ['a made-up confirmation', 'cf_AAAAAAAAAAAAAAAAAAAAAA', 'CONFIRMATION_INVALID'],
    ['something that is not an id at all', "' or 1=1 --", 'CONFIRMATION_INVALID'],
    ['an id that ends in a NUL byte', 'cf_AAAAAAAAAAAAAAAAAAAAA\u0000', 'CONFIRMATION_INVALID'],
    ['a lone NUL byte', '\u0000', 'CONFIRMATION_INVALID'],
  ])('invariant 7: with %s nothing is ordered', async (_label, confirmationId, code) => {
    const { user } = await readyToOrder();
    const result = await user.place(confirmationId);
    expect(result.error.code).toBe(code);
    expect(result.error.next_step).toContain('preview_order');
    expect(await user.orderRows()).toEqual([]);
    expect((await user.call('view_cart')).items).toHaveLength(1);
  });

  it('invariants 1 and 8: someone else’s confirmation is the same as none', async () => {
    const { user: owner, id } = await readyToOrder();
    const other = await shopper();
    await other.add('D9001');
    const result = await other.place(id);
    expect(result.error).toEqual((await other.place('cf_AAAAAAAAAAAAAAAAAAAAAA')).error);
    expect(result.error.code).toBe('CONFIRMATION_INVALID');
    expect(await other.orderRows()).toEqual([]);
    expect(await owner.orderRows()).toEqual([]);
    // The owner can still use it.
    expect((await owner.place(id)).status).toBe('PLACED');
  });

  it.each([
    ['another dish is added', (user: Json) => user.add('D9002')],
    ['the quantity changes', (user: Json) => user.add('D9001', 3, { mode: 'set' })],
    [
      'a dish is removed and added back',
      async (user: Json) => {
        await user.add('D9001', 0, { mode: 'set' });
        await user.add('D9001');
      },
    ],
    ['a constraint is added', (user: Json) => user.add('D9001', 1, { mode: 'set', max_total: 5000 })],
  ])('invariant 8: the confirmation is stale once %s', async (_label, change) => {
    const { user, id } = await readyToOrder();
    await change(user);
    const result = await user.place(id);
    expect(result.error.code).toBe('CONFIRMATION_STALE');
    expect(await user.orderRows()).toEqual([]);
  });

  it('invariant 8: a profile change makes the confirmation stale', async () => {
    const token = await registerWebUser({ diet: 'nonveg', city: 'Bengaluru' });
    await callToolRaw(app.baseUrl, token, 'add_to_cart', { dish_id: 'D9001' });
    const preview = (await callToolRaw(app.baseUrl, token, 'preview_order')).structuredContent;
    await fetch(`${app.baseUrl}/api/profile`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ budget: 50 }),
    });
    const result = await callToolRaw(app.baseUrl, token, 'place_order', {
      confirmation_id: preview.confirmation_id,
    });
    expect(result.structuredContent.error.code).toBe('CONFIRMATION_STALE');
  });

  it('invariant 8: works until the tenth minute and not after', async () => {
    const first = await readyToOrder();
    advance(10 * 60 - 1);
    expect((await first.user.place(first.id)).status).toBe('PLACED');

    clock = START;
    const second = await readyToOrder();
    advance(10 * 60);
    expect((await second.user.place(second.id)).error.code).toBe('CONFIRMATION_EXPIRED');
    expect(await second.user.orderRows()).toEqual([]);
  });

  it('invariant 9: a replay creates no second order and answers with the first', async () => {
    const { user, id } = await readyToOrder();
    const order = await user.place(id);
    advance(30);
    const replay = await user.place(id);
    expect(replay.isError).toBe(true);
    expect(replay.error.code).toBe('CONFIRMATION_ALREADY_USED');
    expect(replay).toMatchObject({ order_id: order.order_id, status: 'ACCEPTED', total: 90 });
    // Even after the confirmation's ten minutes, and with a refilled cart.
    await user.add('D9001');
    advance(3600);
    expect((await user.place(id)).order_id).toBe(order.order_id);
    expect(await user.orderRows()).toHaveLength(1);
  });

  it('invariant 9: five calls at once with one confirmation make exactly one order', async () => {
    const { user, id } = await readyToOrder();
    const results = await Promise.all(Array.from({ length: 5 }, () => user.place(id)));
    const placed = results.filter((result) => !result.isError);
    const refused = results.filter((result) => result.isError);
    expect(placed).toHaveLength(1);
    expect(refused.map((result) => result.error.code)).toEqual(Array(4).fill('CONFIRMATION_ALREADY_USED'));
    expect(new Set(results.map((result) => result.order_id)).size).toBe(1);
    expect(await user.orderRows()).toHaveLength(1);
  });

  it.each(['confirmation_token', 'confirmation', 'id', 'token'])('accepts the alias %s', async (alias) => {
    const { user, id } = await readyToOrder();
    expect((await user.call('place_order', { [alias]: id })).status).toBe('PLACED');
  });
});

describe('place_order checks the cart again inside the transaction', () => {
  it('invariant 5: refuses when the restaurant closed after the preview', async () => {
    const { user, id } = await readyToOrder();
    await app.database.db.update(restaurants).set({ isOpen: false }).where(eq(restaurants.id, 'R901'));
    const result = await user.place(id);
    expect(result.error.code).toBe('RESTAURANT_CLOSED');
    expect(await user.orderRows()).toEqual([]);
  });

  it('invariant 2: refuses when the profile diet no longer allows a line', async () => {
    const user = await shopper();
    await user.add('D9004');
    const preview = await user.preview();
    // Changed directly in the database: no cart version bump, so only the re-check can catch it.
    await app.database.db.update(users).set({ diet: 'veg' }).where(eq(users.id, user.user.id));
    const result = await user.place(preview.confirmation_id);
    expect(result.error).toMatchObject({ code: 'DIET_VIOLATION', details: { dish_id: 'D9004' } });
    expect(await user.orderRows()).toEqual([]);
  });

  it('invariant 3: refuses when a line lists an allergen the profile now avoids', async () => {
    const user = await shopper();
    await user.add('D9003');
    const preview = await user.preview();
    await app.database.db
      .update(users)
      .set({ allergens: ['peanut'] })
      .where(eq(users.id, user.user.id));
    const result = await user.place(preview.confirmation_id);
    expect(result.error).toMatchObject({ code: 'ALLERGEN_VIOLATION', details: { allergens: ['peanut'] } });
    expect(await user.orderRows()).toEqual([]);
  });

  it('invariant 11: refuses when the total is above the stated limit', async () => {
    const { user, id } = await readyToOrder();
    await app.database.db.update(carts).set({ statedMaxTotal: 50 }).where(eq(carts.userId, user.user.id));
    expect((await user.place(id)).error.code).toBe('OVER_BUDGET');
    expect(await user.orderRows()).toEqual([]);
  });

  it('invariants 6 and 8: a price that changed after the preview makes the confirmation stale', async () => {
    const { user, id } = await readyToOrder();
    await app.database.db.update(dishes).set({ price: 95 }).where(eq(dishes.id, 'D9001'));
    expect((await user.place(id)).error.code).toBe('CONFIRMATION_STALE');
    const order = await user.place((await user.preview()).confirmation_id);
    expect(order.total).toBe(95);
  });

  it('invariant 6: an order keeps the names and prices it was placed with', async () => {
    const { user, id } = await readyToOrder();
    const order = await user.place(id);
    await app.database.db
      .update(dishes)
      .set({ price: 500, name: 'Renamed Dosa' })
      .where(eq(dishes.id, 'D9001'));
    expect(await user.track(order.order_id)).toMatchObject({
      total: 90,
      items: [{ dish_id: 'D9001', name: 'Plain Dosa', unit_price: 90, quantity: 1, line_total: 90 }],
    });
  });
});

describe('invariant 10: the second confirmation', () => {
  /** Two Family Platters: ₹2,200, above the ₹2,000 line. */
  async function bigOrder(profile: Json = NONVEG) {
    const user = await shopper(profile);
    await user.add('D9008', 2);
    const preview = await user.preview();
    return { user, preview, id: preview.confirmation_id as string };
  }

  it('the preview says that two steps will be needed, and why', async () => {
    const { preview } = await bigOrder({ ...NONVEG, budget: 1500 });
    expect(preview).toMatchObject({
      total: 2200,
      requires_second_confirmation: true,
      second_confirmation_reasons: ['OVER_PROFILE_BUDGET', 'ABOVE_2000'],
    });
  });

  it.each([[false], [true]])(
    'the first call never places the order, whether or not it sends the flag (%s)',
    async (flag) => {
      const { user, id } = await bigOrder();
      const first = await user.place(id, { second_confirmation: flag });
      expect(first.error).toMatchObject({
        code: 'SECOND_CONFIRMATION_REQUIRED',
        details: { reasons: ['ABOVE_2000'], total: 2200, threshold: 2000 },
      });
      expect(first.error.next_step).toContain('second_confirmation true');
      expect(await user.orderRows()).toEqual([]);
      expect((await user.call('view_cart')).items).toHaveLength(1);
    },
  );

  it('a bare retry never places the order; the second call with the flag does', async () => {
    const { user, id } = await bigOrder();
    await user.place(id);
    expect((await user.place(id)).error.code).toBe('SECOND_CONFIRMATION_REQUIRED');
    expect((await user.place(id, { second_confirmation: false })).error.code).toBe(
      'SECOND_CONFIRMATION_REQUIRED',
    );
    expect(await user.orderRows()).toEqual([]);

    const order = await user.place(id, { second_confirmation: 'true' });
    expect(order).toMatchObject({ status: 'PLACED', total: 2200 });
    expect(await user.orderRows()).toHaveLength(1);
  });

  it.each([
    ['second_confirm', true],
    ['double_confirm', 'yes'],
    ['confirm_again', 1],
    ['user_confirmed', '1'],
    ['secondConfirmation', true],
    ['final_confirmation', 'TRUE'],
  ])('reads the second step sent as %s, and still never on the first call', async (name, value) => {
    const { user, id } = await bigOrder();
    const first = await user.place(id, { [name]: value });
    expect(first.error.code).toBe('SECOND_CONFIRMATION_REQUIRED');
    expect(await user.orderRows()).toEqual([]);

    const order = await user.place(id, { [name]: value });
    expect(order).toMatchObject({ status: 'PLACED', total: 2200 });
    expect(await user.orderRows()).toHaveLength(1);
  });

  it('a flag sent under a name that is not read is named in the refusal', async () => {
    const { user, id } = await bigOrder();
    await user.place(id);
    const again = await user.place(id, { please: true });
    expect(again.error.code).toBe('SECOND_CONFIRMATION_REQUIRED');
    expect(again.ignored_arguments).toEqual(['please']);
    expect(await user.orderRows()).toEqual([]);
  });

  it('needs two steps above the profile budget, even for a small total', async () => {
    const user = await shopper({ ...NONVEG, budget: 100 });
    await user.add('D9002');
    const preview = await user.preview();
    expect(preview.second_confirmation_reasons).toEqual(['OVER_PROFILE_BUDGET']);
    expect((await user.place(preview.confirmation_id, { confirm: true })).error.code).toBe(
      'SECOND_CONFIRMATION_REQUIRED',
    );
    expect((await user.place(preview.confirmation_id, { confirm: true })).status).toBe('PLACED');
  });

  it('needs one step at exactly 2000 rupees and at exactly the profile budget', async () => {
    const user = await shopper({ ...NONVEG, budget: 2000 });
    for (const id of ['D9006', 'D9007', 'D9008', 'D9009']) await user.add(id);
    const preview = await user.preview();
    expect(preview).toMatchObject({ total: 2000, requires_second_confirmation: false });
    expect((await user.place(preview.confirmation_id)).status).toBe('PLACED');
  });

  it('both steps must happen within the confirmation’s ten minutes', async () => {
    const { user, id } = await bigOrder();
    await user.place(id);
    advance(10 * 60);
    expect((await user.place(id, { second_confirmation: true })).error.code).toBe('CONFIRMATION_EXPIRED');
    expect(await user.orderRows()).toEqual([]);
  });

  it('a new preview starts again from step one', async () => {
    const { user, id } = await bigOrder();
    await user.place(id);
    await user.add('D9007');
    const next = (await user.preview()).confirmation_id;
    expect((await user.place(next, { second_confirmation: true })).error.code).toBe(
      'SECOND_CONFIRMATION_REQUIRED',
    );
    expect((await user.place(next, { second_confirmation: true })).status).toBe('PLACED');
  });

  it('five second-step calls at once still make exactly one order', async () => {
    const { user, id } = await bigOrder();
    await user.place(id);
    const results = await Promise.all(
      Array.from({ length: 5 }, () => user.place(id, { second_confirmation: true })),
    );
    expect(results.filter((result) => !result.isError)).toHaveLength(1);
    expect(await user.orderRows()).toHaveLength(1);
  });
});

describe('invariant 14: track_order and the order’s life', () => {
  it('moves forward through the five stages as time passes', async () => {
    const { user, id } = await readyToOrder();
    const order = await user.place(id);
    const eta = order.eta_minutes as number;
    const seen: string[] = [];
    for (const seconds of [0, 20, 40, 15 * 60, eta * 60, eta * 60 + 3600]) {
      clock = new Date(START.getTime() + seconds * 1000);
      seen.push((await user.track(order.order_id)).status);
    }
    expect(seen).toEqual(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'DELIVERED']);
  });

  it('reports the stages reached, the minutes remaining and whether it can be cancelled', async () => {
    const { user, id } = await readyToOrder();
    const order = await user.place(id);
    advance(60);
    const tracked = await user.track(order.order_id);
    expect(tracked).toMatchObject({
      order_id: order.order_id,
      status: 'PREPARING',
      total: 90,
      eta_minutes: order.eta_minutes - 1,
      can_cancel: true,
      timeline: [
        { status: 'PLACED', at: START.toISOString() },
        { status: 'ACCEPTED', at: new Date(START.getTime() + 20_000).toISOString() },
        { status: 'PREPARING', at: new Date(START.getTime() + 40_000).toISOString() },
      ],
    });
    advance(24 * 3600);
    expect(await user.track(order.order_id)).toMatchObject({
      status: 'DELIVERED',
      eta_minutes: 0,
      can_cancel: false,
    });
  });

  it('without an order id returns the caller’s most recent order', async () => {
    const { user, id } = await readyToOrder();
    const first = await user.place(id);
    advance(120);
    await user.add('D9002');
    const second = await user.place((await user.preview()).confirmation_id as string);
    expect(second.order_id).not.toBe(first.order_id);

    for (const args of [{}, { order_id: '' }, { order_id: '   ' }]) {
      const tracked = await user.call('track_order', args);
      expect(tracked).toMatchObject({ ok: true, order_id: second.order_id, status: 'PLACED', total: 150 });
    }
    expect((await user.track(first.order_id)).order_id).toBe(first.order_id);
  });

  it('without an order id never shows another user’s order, and says so when there is none', async () => {
    const { user: owner, id } = await readyToOrder();
    await owner.place(id);
    const other = await shopper();
    const result = await other.call('track_order', {});
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('NOT_FOUND');
    expect(result.error.message).toBe('You have not placed an order yet.');
  });

  it('an order id that matches nothing is not answered with the most recent order', async () => {
    const { user, id } = await readyToOrder();
    await user.place(id);
    for (const orderId of ['ord_000000000000000000000000', 'ord_1', 'latest']) {
      expect((await user.track(orderId)).error.code).toBe('NOT_FOUND');
    }
  });

  it('cancel_order still needs the order id', async () => {
    const { user, id } = await readyToOrder();
    const order = await user.place(id);
    const result = await user.call('cancel_order', {});
    expect(result.ok).toBe(false);
    expect((await user.track(order.order_id)).status).toBe('PLACED');
  });

  it.each(['id', 'order', 'orderId'])('accepts the alias %s', async (alias) => {
    const { user, id } = await readyToOrder();
    const order = await user.place(id);
    expect((await user.call('track_order', { [alias]: order.order_id })).order_id).toBe(order.order_id);
  });
});

describe('invariant 14: cancel_order', () => {
  it.each([
    ['PLACED', 0],
    ['ACCEPTED', 25],
    ['PREPARING', 300],
  ])('cancels an order that is %s', async (status, seconds) => {
    const { user, id } = await readyToOrder();
    const order = await user.place(id);
    advance(seconds);
    expect((await user.track(order.order_id)).status).toBe(status);
    const cancelled = await user.cancel(order.order_id);
    expect(cancelled).toMatchObject({
      ok: true,
      order_id: order.order_id,
      status: 'CANCELLED',
      cancelled_at: clock.toISOString(),
      can_cancel: false,
    });
    expect(cancelled.timeline.at(-1)).toEqual({ status: 'CANCELLED', at: clock.toISOString() });
  });

  it('succeeds once: a second cancel is refused with the current status', async () => {
    const { user, id } = await readyToOrder();
    const order = await user.place(id);
    await user.cancel(order.order_id);
    const again = await user.cancel(order.order_id);
    expect(again.error).toMatchObject({ code: 'INVALID_STATE', details: { current_status: 'CANCELLED' } });
    expect(again).toMatchObject({ order_id: order.order_id, status: 'CANCELLED' });
  });

  it.each([
    ['OUT_FOR_DELIVERY', 15 * 60],
    ['DELIVERED', 24 * 3600],
  ])('refuses an order that is %s', async (status, seconds) => {
    const { user, id } = await readyToOrder();
    const order = await user.place(id);
    advance(seconds);
    const result = await user.cancel(order.order_id);
    expect(result.error).toMatchObject({ code: 'INVALID_STATE', details: { current_status: status } });
    expect((await user.track(order.order_id)).status).toBe(status);
  });

  it('a cancelled order never moves again', async () => {
    const { user, id } = await readyToOrder();
    const order = await user.place(id);
    advance(30);
    await user.cancel(order.order_id);
    advance(24 * 3600);
    const tracked = await user.track(order.order_id);
    expect(tracked.status).toBe('CANCELLED');
    expect(tracked.timeline.map((stage: Json) => stage.status)).toEqual(['PLACED', 'ACCEPTED', 'CANCELLED']);
  });

  it('five cancels at once: exactly one succeeds', async () => {
    const { user, id } = await readyToOrder();
    const order = await user.place(id);
    const results = await Promise.all(Array.from({ length: 5 }, () => user.cancel(order.order_id)));
    expect(results.filter((result) => !result.isError)).toHaveLength(1);
    expect(results.filter((result) => result.isError).map((result) => result.error.code)).toEqual(
      Array(4).fill('INVALID_STATE'),
    );
  });
});

describe('invariant 8: more ways a confirmation must not work', () => {
  it('invariant 1: someone else’s used or expired confirmation is exactly like a made-up one', async () => {
    const used = await readyToOrder();
    await used.user.place(used.id);
    const expired = await readyToOrder();
    const other = await shopper();
    await other.add('D9001');
    const madeUp = (await other.place('cf_AAAAAAAAAAAAAAAAAAAAAA')).error;

    advance(601);
    for (const id of [used.id, expired.id]) {
      const result = await other.place(id);
      expect(result.error).toEqual(madeUp);
      expect(result).not.toHaveProperty('order_id');
    }
    expect(await other.orderRows()).toEqual([]);
  });

  it.each([
    [
      'two prices are swapped',
      async () => {
        await app.database.db.update(dishes).set({ price: 150 }).where(eq(dishes.id, 'D9001'));
        await app.database.db.update(dishes).set({ price: 90 }).where(eq(dishes.id, 'D9002'));
      },
    ],
    [
      'a dish is renamed',
      async () => {
        await app.database.db.update(dishes).set({ name: 'Another Dosa' }).where(eq(dishes.id, 'D9001'));
      },
    ],
  ])('is stale when %s in the catalogue, although version and total are the same', async (_label, change) => {
    const user = await shopper();
    await user.add('D9001');
    await user.add('D9002');
    const preview = await user.preview();
    await change();
    expect((await user.call('view_cart')).total).toBe(preview.total);
    expect((await user.place(preview.confirmation_id)).error.code).toBe('CONFIRMATION_STALE');
    expect(await user.orderRows()).toEqual([]);
    // A new preview shows the new content and gets a new confirmation.
    expect((await user.preview()).confirmation_id).not.toBe(preview.confirmation_id);
  });

  it('refuses a web account whose city changed behind the cart', async () => {
    const token = await registerWebUser({ diet: 'nonveg', city: 'Bengaluru' });
    const account = await authenticate(app.database.db, token);
    if (!account) throw new Error('token did not authenticate');
    await callToolRaw(app.baseUrl, token, 'add_to_cart', { dish_id: 'D9001' });
    const preview = (await callToolRaw(app.baseUrl, token, 'preview_order')).structuredContent;
    // Changed directly in the database: no cart version bump, so only the re-check can catch it.
    await app.database.db.update(users).set({ city: 'Pune' }).where(eq(users.id, account.id));
    const result = await callToolRaw(app.baseUrl, token, 'place_order', {
      confirmation_id: preview.confirmation_id,
    });
    expect(result.structuredContent.error.code).toBe('OUTSIDE_DELIVERY_CITY');
  });
});

describe('invariant 10: between and around the two steps', () => {
  async function afterStepOne() {
    const user = await shopper();
    await user.add('D9008', 2);
    const id = (await user.preview()).confirmation_id as string;
    expect((await user.place(id)).error.code).toBe('SECOND_CONFIRMATION_REQUIRED');
    return { user, id };
  }

  it('a cart change between the steps makes the confirmation stale', async () => {
    const { user, id } = await afterStepOne();
    await user.add('D9007');
    expect((await user.place(id, { second_confirmation: true })).error.code).toBe('CONFIRMATION_STALE');
    expect(await user.orderRows()).toEqual([]);
  });

  it('invariant 5: the second step checks the cart again', async () => {
    const { user, id } = await afterStepOne();
    await app.database.db.update(restaurants).set({ isOpen: false }).where(eq(restaurants.id, 'R902'));
    expect((await user.place(id, { second_confirmation: true })).error.code).toBe('RESTAURANT_CLOSED');
    expect(await user.orderRows()).toEqual([]);
  });

  it('invariant 12: a recorded approval does not stand in for the second step', async () => {
    const user = await shopper();
    await user.add('D9008', 2);
    const id = (await user.preview()).confirmation_id as string;
    await recordApproval(app.database.db, user.user, id, 'genie_click', {
      now: () => clock,
      lifecycleSpeed: 1,
    });
    expect((await user.place(id, { second_confirmation: true })).error.code).toBe(
      'SECOND_CONFIRMATION_REQUIRED',
    );
    expect(await user.orderRows()).toEqual([]);
    expect(await user.place(id, { second_confirmation: true })).toMatchObject({
      status: 'PLACED',
      channel: 'genie_click',
    });
  });
});

describe('lifecycle speed', () => {
  it('divides every stage time by the speed', async () => {
    const { user, id } = await readyToOrder();
    const fast = { now: () => clock, lifecycleSpeed: 10 };
    await placeOrder(app.database.db, user.user, { confirmationId: id, secondConfirmation: false }, fast);
    const [row] = await user.orderRows();
    if (!row) throw new Error('no order row');
    const sincePlaced = (stage: Date) => stage.getTime() - row.placedAt.getTime();
    expect(sincePlaced(row.acceptedAt)).toBe(2_000);
    expect(sincePlaced(row.preparingAt)).toBe(4_000);
    expect(sincePlaced(row.deliveredAt)).toBe((row.etaMinutes * 60_000) / 10);
  });
});

describe('the profile is read under the cart lock', () => {
  it('invariant 10: preview and place use the budget as it is stored now', async () => {
    const settings = { now: () => clock, lifecycleSpeed: 1 };
    const { user } = await readyToOrder();
    // `user.user` was read before this change, as a request that started a moment earlier would have.
    await app.database.db.update(users).set({ budget: 50 }).where(eq(users.id, user.user.id));

    const preview = await previewOrder(app.database.db, user.user, NO_CONSTRAINT_REQUEST, settings);
    expect(preview).toMatchObject({
      requires_second_confirmation: true,
      second_confirmation_reasons: ['OVER_PROFILE_BUDGET'],
      checks: { profile_budget: 50, within_profile_budget: false },
    });
    const input = { confirmationId: preview.confirmation_id, secondConfirmation: true };
    await expect(placeOrder(app.database.db, user.user, input, settings)).rejects.toMatchObject({
      code: 'SECOND_CONFIRMATION_REQUIRED',
    });
    expect(await user.orderRows()).toEqual([]);
  });
});

describe('invariant 1: orders belong to their token', () => {
  it('someone else’s order looks exactly like one that does not exist', async () => {
    const { user: owner, id } = await readyToOrder();
    const order = await owner.place(id);
    const other = await shopper();

    const missing = 'ord_000000000000000000000000';
    for (const tool of ['track_order', 'cancel_order']) {
      const theirs = await other.call(tool, { order_id: order.order_id, user_id: owner.user.id });
      const none = await other.call(tool, { order_id: missing });
      expect(theirs.error.code).toBe('NOT_FOUND');
      expect(theirs.error).toEqual(none.error);
    }
    expect((await owner.track(order.order_id)).status).toBe('PLACED');
  });

  it.each(['', 'ord_1', 'D9001', "ord_' or '1'='1"])(
    'answers NOT_FOUND or asks for the id for %j',
    async (orderId) => {
      const user = await shopper();
      const result = await user.track(orderId);
      expect(['NOT_FOUND', 'VALIDATION_ERROR']).toContain(result.error.code);
    },
  );
});

describe('invariant 12: recorded human approval', () => {
  it('an order placed by an outside client is marked as such, with no human approval', async () => {
    const { user, id } = await readyToOrder();
    await user.place(id);
    const [row] = await user.orderRows();
    expect(row).toMatchObject({ channel: 'mcp', humanApprovedAt: null });
  });

  it('an approval recorded on the preview is copied to the order', async () => {
    const { user, id } = await readyToOrder();
    advance(5);
    await recordApproval(app.database.db, user.user, id, 'genie_click', {
      now: () => clock,
      lifecycleSpeed: 1,
    });
    const order = await user.place(id);
    const [row] = await user.orderRows();
    expect(order.channel).toBe('genie_click');
    expect(row).toMatchObject({ channel: 'genie_click', humanApprovedAt: clock });
  });

  it('an approval cannot be recorded on someone else’s, a used or an expired preview', async () => {
    const settings = { now: () => clock, lifecycleSpeed: 1 };
    const { user, id } = await readyToOrder();
    const other = await shopper();
    await expect(
      recordApproval(app.database.db, other.user, id, 'genie_click', settings),
    ).rejects.toMatchObject({
      code: 'CONFIRMATION_INVALID',
    });
    const order = await user.place(id);
    // A used one answers with the order it made, so a second press of the button finds it.
    await expect(
      recordApproval(app.database.db, user.user, id, 'genie_typed', settings),
    ).rejects.toMatchObject({
      code: 'CONFIRMATION_ALREADY_USED',
      recovery: { order_id: order.order_id, total: order.total },
    });
    // The other person learns nothing about it, used or not.
    await expect(
      recordApproval(app.database.db, other.user, id, 'genie_click', settings),
    ).rejects.toMatchObject({
      code: 'CONFIRMATION_INVALID',
    });
    const late = await readyToOrder();
    advance(601);
    await expect(
      recordApproval(app.database.db, late.user.user, late.id, 'genie_click', settings),
    ).rejects.toMatchObject({
      code: 'CONFIRMATION_EXPIRED',
    });
    const [untouched] = await app.database.db.select().from(previews).where(eq(previews.id, late.id));
    expect(untouched?.approvedAt).toBeNull();
  });
});

describe('invariant 15: confirmation ids and tokens stay out of logs and error bodies', () => {
  it('holds after a whole order, a replay and several refusals', async () => {
    const { user, id } = await readyToOrder();
    const other = await shopper();
    const bodies = [
      await other.place(id),
      await user.place(id),
      await user.place(id),
      await user.place('cf_AAAAAAAAAAAAAAAAAAAAAA'),
    ];
    for (const body of bodies.filter((entry) => entry.isError)) {
      expect(JSON.stringify(body)).not.toContain(id);
    }
    const logs = app.logLines.join('');
    expect(logs).toContain('place_order');
    for (const secret of [id, user.token, other.token]) expect(logs).not.toContain(secret);
  });
});

describe('after an order', () => {
  it('the next cart starts clean and can use another restaurant', async () => {
    const { user, id } = await readyToOrder();
    await user.place(id);
    const cart = await user.add('D9007');
    expect(cart).toMatchObject({ restaurant: { id: 'R902' }, total: 220 });
    const second = await user.place((await user.preview()).confirmation_id);
    expect(second.status).toBe('PLACED');
    expect(await user.orderRows()).toHaveLength(2);
  });
});

async function registerWebUser(profile: Json): Promise<string> {
  const response = await fetch(`${app.baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: `orders${Math.random().toString(36).slice(2)}@example.test`,
      password: 'a long password',
      ...profile,
    }),
  });
  return ((await response.json()) as Json).token;
}

describe('the estimate of an order and the delivery point of the profile', () => {
  const NEAR_R901 = { lat: 12.9721, lng: 77.5949 };
  const NEAR_R902 = { lat: 12.9349, lng: 77.6251 };
  const R901 = FIXTURE.restaurants.find((restaurant) => restaurant.id === 'R901') ?? { lat: 0, lng: 0 };
  /** The estimate of an order of 15-minute dishes from R901 to this point. */
  const toPoint = (point: { lat: number; lng: number }) => etaMinutes(15, R901, roundDeliveryPoint(point));

  it('measures the preview and the order to the customer’s point', async () => {
    const { user, preview, id } = await readyToOrder({ ...NONVEG, ...NEAR_R902 });
    expect(preview.eta_minutes).toBe(toPoint(NEAR_R902));
    expect(preview.eta_basis).toBe(ETA_BASIS_DELIVERY_POINT);

    const order = await user.place(id);
    expect(order.eta_minutes).toBe(toPoint(NEAR_R902));
    const [row] = await user.orderRows();
    expect(row?.etaMinutes).toBe(toPoint(NEAR_R902));
    // The schedule written with the order ends that many minutes after it was placed.
    expect(order.estimated_delivery_at).toBe(
      new Date(START.getTime() + toPoint(NEAR_R902) * 60_000).toISOString(),
    );
  });

  it('gives two customers at different points different estimates for the same order', async () => {
    const near = await readyToOrder({ ...NONVEG, ...NEAR_R901 });
    const far = await readyToOrder({ ...NONVEG, ...NEAR_R902 });
    expect(near.preview.eta_minutes).toBe(16);
    expect(far.preview.eta_minutes).toBe(toPoint(NEAR_R902));
    expect(far.preview.eta_minutes).toBeGreaterThan(25);
  });

  it('measures to the centre of the city for a customer without a point, as before', async () => {
    const { user, preview, id } = await readyToOrder();
    const centre = centroid(FIXTURE.restaurants.filter((restaurant) => restaurant.city === 'Bengaluru'));
    if (!centre) throw new Error('no centre');
    expect(preview.eta_minutes).toBe(etaMinutes(15, R901, centre));
    expect(preview.eta_basis).toBe(ETA_BASIS);
    expect((await user.place(id)).eta_minutes).toBe(etaMinutes(15, R901, centre));
  });

  it('invariant 8: uses the point the profile holds when the order is placed; a preview made for another point is stale', async () => {
    const token = await registerWebUser({ diet: 'nonveg', city: 'Bengaluru', location: NEAR_R901 });
    const call = async (name: string, args: Json = {}) =>
      (await callToolRaw(app.baseUrl, token, name, args)).structuredContent as Json;
    await call('add_to_cart', { dish_id: 'D9001' });
    const first = await call('preview_order');
    expect(first.eta_minutes).toBe(toPoint(NEAR_R901));

    const moved = await fetch(`${app.baseUrl}/api/profile`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ location: NEAR_R902 }),
    });
    expect(moved.status).toBe(200);

    // The estimate the person approved is no longer true, so that approval cannot place an order.
    const stale = await call('place_order', { confirmation_id: first.confirmation_id });
    expect(stale.error.code).toBe('CONFIRMATION_STALE');

    const second = await call('preview_order');
    expect(second.eta_minutes).toBe(toPoint(NEAR_R902));
    const order = await call('place_order', { confirmation_id: second.confirmation_id });
    expect(order.status).toBe('PLACED');
    const [row] = await app.database.db.select().from(orders).where(eq(orders.id, order.order_id));
    expect(row?.etaMinutes).toBe(toPoint(NEAR_R902));
    expect(row?.etaMinutes).not.toBe(toPoint(NEAR_R901));
  });
});
