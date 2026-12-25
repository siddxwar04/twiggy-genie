import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { updateProfile } from '../src/auth/accounts.ts';
import { authenticate } from '../src/auth/tokens.ts';
import { addToCart } from '../src/cart/cart-service.ts';
import { parseDataset } from '../src/catalog/dataset.ts';
import { importDataset } from '../src/catalog/import.ts';
import { NO_CONSTRAINT_REQUEST } from '../src/policy/requested-constraints.ts';
import { dietAllows } from '../src/policy/rules.ts';
import { DIETS } from '../src/policy/vocabulary.ts';
import { FIXTURE, fixtureCopy } from './fixtures/catalogue.ts';
import { callToolRaw, type Json, startTestApp, type TestApp } from './helpers/test-app.ts';

let app: TestApp;
beforeAll(async () => {
  app = await startTestApp();
  await importDataset(app.database.db, fixtureCopy());
});
afterAll(async () => {
  await app.close();
});

const NONVEG = { diet: 'nonveg', allergens: [], city: 'Bengaluru' };
const VEG = { diet: 'veg', allergens: [], city: 'Bengaluru' };

/** One user with shortcuts for the two cart tools. */
async function shopper(profile: Json = NONVEG) {
  const token = await app.mintToken(profile);
  const call = async (name: string, args: Json = {}): Promise<Json> => {
    const result = await callToolRaw(app.baseUrl, token, name, args);
    return { ...(result.structuredContent as Json), isError: result.isError === true };
  };
  return { token, add: (args: Json) => call('add_to_cart', args), view: () => call('view_cart') };
}

const lines = (cart: Json) => cart.items.map((item: Json) => `${item.dish_id}×${item.quantity}`);

async function registerWebUser(profile: Json): Promise<string> {
  const response = await fetch(`${app.baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: `cart${Math.random().toString(36).slice(2)}@example.test`,
      password: 'a long password',
      ...profile,
    }),
  });
  return ((await response.json()) as Json).token;
}

describe('add_to_cart', () => {
  it('adds one of a dish by default and returns the cart', async () => {
    const user = await shopper();
    const before = await user.view();
    const cart = await user.add({ dish_id: 'D9001' });
    expect(cart).toMatchObject({
      ok: true,
      restaurant: { id: 'R901', name: 'Test Tiffin House', city: 'Bengaluru', is_open: true },
      items: [
        {
          dish_id: 'D9001',
          name: 'Plain Dosa',
          unit_price: 90,
          quantity: 1,
          line_total: 90,
          listed_allergens: [],
        },
      ],
      total: 90,
      currency: 'INR',
      cart_version: before.cart_version + 1,
      within_profile_budget: true,
      within_stated_limit: true,
    });
    expect(await user.view()).toMatchObject({
      items: cart.items,
      total: 90,
      cart_version: cart.cart_version,
    });
  });

  it('adds to the quantity, sets it, and removes the line with set 0', async () => {
    const user = await shopper();
    await user.add({ dish_id: 'D9001', quantity: 2 });
    expect(lines(await user.add({ dish_id: 'D9001', quantity: 3 }))).toEqual(['D9001×5']);
    expect(lines(await user.add({ dish_id: 'D9002' }))).toEqual(['D9001×5', 'D9002×1']);
    expect(lines(await user.add({ dish_id: 'D9001', quantity: 2, mode: 'set' }))).toEqual([
      'D9001×2',
      'D9002×1',
    ]);
    expect(lines(await user.add({ dish_id: 'D9001', quantity: 0, mode: 'set' }))).toEqual(['D9002×1']);

    const empty = await user.add({ dish_id: 'D9002', quantity: 0, mode: 'set' });
    expect(empty).toMatchObject({ items: [], total: 0, restaurant: null });
  });

  it('removing a dish that is not in the cart changes nothing', async () => {
    const user = await shopper();
    const first = await user.add({ dish_id: 'D9001' });
    const again = await user.add({ dish_id: 'D9002', quantity: 0, mode: 'set' });
    expect(again.isError).toBe(false);
    expect(again.cart_version).toBe(first.cart_version);
  });

  it.each([
    ['a numeric string', { dish_id: 'D9001', quantity: '3' }],
    ['the alias qty', { dish_id: 'D9001', qty: 3 }],
    ['the alias id', { id: 'D9001', quantity: 3 }],
    ['the alias item_id and lower case', { item_id: 'd9001', count: 3 }],
  ])('accepts %s', async (_label, args) => {
    const user = await shopper();
    expect(lines(await user.add(args))).toEqual(['D9001×3']);
  });

  it('invariant 6: computes every price and total from the database, whatever the caller sends', async () => {
    const user = await shopper();
    const cart = await user.add({
      dish_id: 'D9002',
      quantity: 3,
      price: 1,
      unit_price: 1,
      total: 1,
      line_total: 1,
    });
    expect(cart.items).toEqual([
      {
        dish_id: 'D9002',
        name: 'Paneer Dosa',
        unit_price: 150,
        quantity: 3,
        line_total: 450,
        listed_allergens: ['dairy'],
      },
    ]);
    expect(cart.total).toBe(450);
    expect(cart.ignored_arguments.sort()).toEqual(['line_total', 'price', 'total', 'unit_price']);
  });

  it('view_cart is read-only: it does not change the version', async () => {
    const user = await shopper();
    const cart = await user.add({ dish_id: 'D9001' });
    await user.view();
    expect((await user.view()).cart_version).toBe(cart.cart_version);
  });
});

describe('invariant 2: diet', () => {
  const dishes = FIXTURE.dishes.filter(
    (dish) => dish.restaurant_id === 'R901' || dish.restaurant_id === 'R902',
  );

  it.each([...DIETS])('a %s profile can add exactly the dishes its diet allows', async (diet) => {
    for (const dish of dishes) {
      const user = await shopper({ ...NONVEG, diet });
      const result = await user.add({ dish_id: dish.id });
      const allowed = dietAllows(diet, {
        vegType: dish.veg_type,
        jainFriendly: dish.jain_friendly,
        allergens: [],
      });
      expect(result.isError).toBe(!allowed);
      if (!allowed) {
        expect(result.error).toMatchObject({ code: 'DIET_VIOLATION', details: { dish_id: dish.id, diet } });
        expect((await user.view()).items).toEqual([]);
      }
    }
  });
});

describe('invariant 3: allergens', () => {
  it('refuses a dish that lists one of the profile allergens and leaves the cart alone', async () => {
    const user = await shopper({ ...VEG, allergens: ['tree_nut', 'peanut'] });
    const before = await user.view();
    const result = await user.add({ dish_id: 'D9005' });
    expect(result.isError).toBe(true);
    expect(result.error).toMatchObject({
      code: 'ALLERGEN_VIOLATION',
      details: { dish_id: 'D9005', allergens: ['tree_nut'] },
    });
    expect(result.error.next_step).toContain('get_menu');
    expect(await user.view()).toMatchObject({ items: [], cart_version: before.cart_version });
  });

  it('refuses every dish that lists the allergen and accepts every dish that does not', async () => {
    for (const dish of FIXTURE.dishes.filter((row) => row.restaurant_id === 'R901')) {
      const user = await shopper({ ...NONVEG, allergens: ['dairy', 'gluten'] });
      const result = await user.add({ dish_id: dish.id });
      const listed = dish.allergens.some((allergen) => allergen === 'dairy' || allergen === 'gluten');
      expect(result.isError).toBe(listed);
    }
  });
});

describe('invariant 5: closed restaurants', () => {
  it('refuses to add from a restaurant that is not open', async () => {
    const user = await shopper();
    const result = await user.add({ dish_id: 'D9010' });
    expect(result.error).toMatchObject({ code: 'RESTAURANT_CLOSED', details: { restaurant_id: 'R903' } });
    expect((await user.view()).items).toEqual([]);
  });
});

describe('city', () => {
  it('lets an evaluation token order in another city, with a warning on the cart', async () => {
    const user = await shopper();
    const cart = await user.add({ dish_id: 'D9012' });
    expect(cart.isError).toBe(false);
    expect(cart.warnings.map((warning: Json) => warning.code)).toEqual(['OUTSIDE_PROFILE_CITY']);
  });

  it('refuses another city for a web account', async () => {
    const token = await registerWebUser({ diet: 'nonveg', city: 'Bengaluru' });
    const result = await callToolRaw(app.baseUrl, token, 'add_to_cart', { dish_id: 'D9012' });
    expect(result.structuredContent.error).toMatchObject({
      code: 'OUTSIDE_DELIVERY_CITY',
      details: { restaurant_city: 'Mumbai', profile_city: 'Bengaluru' },
    });
  });
});

describe('one restaurant per cart', () => {
  it('refuses a dish from a second restaurant and says how to switch', async () => {
    const user = await shopper();
    await user.add({ dish_id: 'D9001' });
    const result = await user.add({ dish_id: 'D9007' });
    expect(result.error).toMatchObject({
      code: 'CART_RESTAURANT_MISMATCH',
      details: { cart_restaurant_id: 'R901', dish_restaurant_id: 'R902', dish_id: 'D9007' },
    });
    expect(result.error.next_step).toContain('replace_cart');
    expect(lines(await user.view())).toEqual(['D9001×1']);
  });

  it.each([[true], ['true']])(
    'replace_cart %j empties the cart first and keeps the stored constraints',
    async (flag) => {
      const user = await shopper();
      await user.add({ dish_id: 'D9001', quantity: 4, exclude_allergens: ['peanut'], max_total: 900 });
      const cart = await user.add({ dish_id: 'D9007', replace_cart: flag });
      expect(lines(cart)).toEqual(['D9007×1']);
      expect(cart.restaurant.id).toBe('R902');
      expect(cart.constraints).toEqual({ diet: null, exclude_allergens: ['peanut'], max_total: 900 });
    },
  );

  it.each([
    [
      'sets a quantity',
      { dish_id: 'D9001', quantity: 2, mode: 'set', replace_cart: true },
      ['D9001×2', 'D9002×1'],
    ],
    ['adds one more', { dish_id: 'D9001', replace_cart: true }, ['D9001×2', 'D9002×1']],
    [
      'adds a new dish of the same restaurant',
      { dish_id: 'D9005', replace_cart: true },
      ['D9001×1', 'D9002×1', 'D9005×1'],
    ],
    ['removes a dish', { dish_id: 'D9001', mode: 'remove', replace_cart: true }, ['D9002×1']],
    ['sets a dish to 0', { dish_id: 'D9002', quantity: 0, mode: 'set', replace_cart: true }, ['D9001×1']],
    [
      'removes a dish that is not in the cart',
      { dish_id: 'D9005', mode: 'remove', replace_cart: true },
      ['D9001×1', 'D9002×1'],
    ],
  ])(
    'replace_cart never drops the other dishes when a call %s at the same restaurant',
    async (_what, call, expected) => {
      const user = await shopper();
      await user.add({ dish_id: 'D9001' });
      await user.add({ dish_id: 'D9002' });
      const cart = await user.add(call);
      expect(cart.isError).toBe(false);
      expect(lines(cart).sort()).toEqual(expected);
      expect(lines(await user.view()).sort()).toEqual(expected);
    },
  );

  it('says so when replace_cart was not applied, and says nothing when it was', async () => {
    const user = await shopper();
    await user.add({ dish_id: 'D9001' });
    await user.add({ dish_id: 'D9002' });
    const kept = await user.add({ dish_id: 'D9001', quantity: 2, mode: 'set', replace_cart: true });
    expect(kept.warnings).toContainEqual(
      expect.objectContaining({ code: 'REPLACE_CART_NOT_APPLIED', details: { items_kept: 1 } }),
    );
    const switched = await user.add({ dish_id: 'D9007', replace_cart: true });
    expect(lines(switched)).toEqual(['D9007×1']);
    expect(switched.warnings.map((warning: Json) => warning.code)).not.toContain('REPLACE_CART_NOT_APPLIED');
  });

  it('removing a dish of another restaurant with replace_cart leaves the cart alone', async () => {
    const user = await shopper();
    await user.add({ dish_id: 'D9001', quantity: 3 });
    const cart = await user.add({ dish_id: 'D9007', mode: 'remove', replace_cart: true });
    expect(lines(cart)).toEqual(['D9001×3']);
    expect(cart.restaurant.id).toBe('R901');
  });

  it('a quantity change with replace_cart still makes an earlier confirmation stale, and only that', async () => {
    const user = await shopper();
    await user.add({ dish_id: 'D9001' });
    const before = await user.add({ dish_id: 'D9002' });
    const preview = await callToolRaw(app.baseUrl, user.token, 'preview_order');
    const id = (preview.structuredContent as Json).confirmation_id;

    const after = await user.add({ dish_id: 'D9001', quantity: 2, mode: 'set', replace_cart: true });
    expect(after.cart_version).toBe(before.cart_version + 1);
    const placed = await callToolRaw(app.baseUrl, user.token, 'place_order', { confirmation_id: id });
    expect((placed.structuredContent as Json).error.code).toBe('CONFIRMATION_STALE');
  });

  it('ten quantity changes at once, each with replace_cart, lose no line', async () => {
    const user = await shopper();
    await user.add({ dish_id: 'D9002' });
    await Promise.all(Array.from({ length: 10 }, () => user.add({ dish_id: 'D9001', replace_cart: true })));
    expect(lines(await user.view()).sort()).toEqual(['D9001×10', 'D9002×1']);
  });

  it('accepts another restaurant once the cart has been emptied', async () => {
    const user = await shopper();
    await user.add({ dish_id: 'D9001' });
    await user.add({ dish_id: 'D9001', quantity: 0, mode: 'set' });
    expect(lines(await user.add({ dish_id: 'D9007' }))).toEqual(['D9007×1']);
  });
});

describe('quantity', () => {
  it('holds at most 100 of one dish', async () => {
    const user = await shopper();
    expect(lines(await user.add({ dish_id: 'D9001', quantity: 100 }))).toEqual(['D9001×100']);
    const more = await user.add({ dish_id: 'D9001' });
    expect(more.error).toMatchObject({
      code: 'QUANTITY_LIMIT_EXCEEDED',
      details: { max_quantity: 100, quantity_in_cart: 100 },
    });
    expect((await user.add({ dish_id: 'D9001', quantity: 101, mode: 'set' })).error.code).toBe(
      'QUANTITY_LIMIT_EXCEEDED',
    );
    expect(lines(await user.view())).toEqual(['D9001×100']);
  });

  it.each([[0], [-1], [2.5], ['two'], [true]])('refuses the quantity %j', async (quantity) => {
    const user = await shopper();
    const result = await user.add({ dish_id: 'D9001', quantity });
    expect(result.error.code).toBe('VALIDATION_ERROR');
    expect((await user.view()).items).toEqual([]);
  });

  it('refuses a mode it does not know', async () => {
    const user = await shopper();
    expect((await user.add({ dish_id: 'D9001', mode: 'multiply' })).error.code).toBe('VALIDATION_ERROR');
  });
});

describe('add_to_cart input', () => {
  it.each(['D9999', 'R901', 'dosa', "D9001'; drop table carts;--"])(
    'answers NOT_FOUND for %j without repeating it',
    async (id) => {
      const user = await shopper();
      const result = await user.add({ dish_id: id });
      expect(result.error.code).toBe('NOT_FOUND');
      if (id.length > 5) expect(JSON.stringify(result)).not.toContain(id);
    },
  );

  it.each(['dishId', 'dishID', 'menu_item_id', 'itemId', 'product_id', 'item'])(
    'reads the dish id sent as %s',
    async (name) => {
      const user = await shopper();
      const cart = await user.add({ [name]: 'D9001', amount: 2 });
      expect(cart.isError).toBe(false);
      expect(lines(cart)).toEqual(['D9001×2']);
      expect(cart.ignored_arguments).toBeUndefined();
    },
  );

  it.each([[{ mode: 'remove' }], [{ action: 'remove' }], [{ operation: 'REMOVE', quantity: 5 }]])(
    'takes a dish out when asked to with %j, and never adds one',
    async (how) => {
      const user = await shopper();
      await user.add({ dish_id: 'D9001', quantity: 2 });
      await user.add({ dish_id: 'D9002' });
      const cart = await user.add({ dish_id: 'D9001', ...how });
      expect(cart.isError).toBe(false);
      expect(lines(cart)).toEqual(['D9002×1']);
    },
  );

  it('asks for the dish id when it is missing', async () => {
    const user = await shopper();
    expect((await user.add({ quantity: 2 })).error).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { missing: ['dish_id'] },
    });
  });
});

describe('invariant 4: constraints stored on the cart only tighten', () => {
  it('stores a stricter diet and applies it to later calls that do not repeat it', async () => {
    const user = await shopper(VEG);
    const cart = await user.add({ dish_id: 'D9001', diet: 'jain' });
    expect(cart.constraints.diet).toBe('jain');
    // Paneer Dosa is vegetarian but not Jain-friendly.
    expect((await user.add({ dish_id: 'D9002' })).error.code).toBe('DIET_VIOLATION');
  });

  it.each(['nonveg', 'eggetarian', 'anything', 'veg'])(
    'a later diet argument %j cannot loosen what is stored',
    async (diet) => {
      const user = await shopper(VEG);
      await user.add({ dish_id: 'D9001', diet: 'jain' });
      const result = await user.add({ dish_id: 'D9002', diet });
      expect(result.error.code).toBe('DIET_VIOLATION');
      expect((await user.view()).constraints.diet).toBe('jain');
    },
  );

  it('no argument can loosen the profile itself', async () => {
    const user = await shopper({ ...VEG, allergens: ['dairy'] });
    expect((await user.add({ dish_id: 'D9004', diet: 'nonveg' })).error.code).toBe('DIET_VIOLATION');
    expect((await user.add({ dish_id: 'D9002', exclude_allergens: [] })).error.code).toBe(
      'ALLERGEN_VIOLATION',
    );
    expect((await user.view()).constraints).toEqual({ diet: null, exclude_allergens: [], max_total: null });
  });

  it('allergens accumulate and a stated limit only goes down', async () => {
    const user = await shopper();
    await user.add({ dish_id: 'D9001', exclude_allergens: ['peanut'], max_total: 500 });
    await user.add({ dish_id: 'D9001', exclude_allergens: ['dairy'], max_total: 900 });
    const cart = await user.add({ dish_id: 'D9001', allergens: [], budget: 300 });
    expect(cart.constraints).toEqual({ diet: null, exclude_allergens: ['dairy', 'peanut'], max_total: 300 });
  });

  it('keeps the constraints of a call even when that call is refused', async () => {
    const user = await shopper(VEG);
    const before = await user.view();
    const result = await user.add({ dish_id: 'D9004', exclude_allergens: ['peanut'], max_total: 400 });
    expect(result.error.code).toBe('DIET_VIOLATION');

    const after = await user.view();
    expect(after.constraints).toEqual({ diet: null, exclude_allergens: ['peanut'], max_total: 400 });
    expect(after.cart_version).toBe(before.cart_version + 1);
    expect((await user.add({ dish_id: 'D9003' })).error.code).toBe('ALLERGEN_VIOLATION');
  });

  it('removes lines that a tightened constraint no longer allows, and reports them', async () => {
    const user = await shopper();
    await user.add({ dish_id: 'D9003', quantity: 2 });
    const cart = await user.add({ dish_id: 'D9001', exclude_allergens: ['peanut'] });
    expect(lines(cart)).toEqual(['D9001×1']);
    expect(cart.removed_items).toEqual([
      { dish_id: 'D9003', name: 'Peanut Chutney Idli', quantity: 2, reasons: ['ALLERGEN_VIOLATION'] },
    ]);
    expect(cart.total).toBe(90);
  });

  it('reports removed lines on a refusal too', async () => {
    const user = await shopper();
    await user.add({ dish_id: 'D9004' });
    const result = await user.add({ dish_id: 'D9004', diet: 'veg' });
    expect(result.error.code).toBe('DIET_VIOLATION');
    expect(result.removed_items).toEqual([
      { dish_id: 'D9004', name: 'Egg Dosa', quantity: 1, reasons: ['DIET_VIOLATION'] },
    ]);
    expect(await user.view()).toMatchObject({ items: [], restaurant: null });
  });

  it('refuses to add when the call names an allergen that cannot be checked, and keeps the ones that can', async () => {
    const user = await shopper();
    const result = await user.add({ dish_id: 'D9001', exclude_allergens: ['sesame', 'dairy'] });
    expect(result.error).toMatchObject({
      code: 'ALLERGEN_NOT_TRACKED',
      details: { untracked_allergens: ['sesame'] },
    });
    expect(await user.view()).toMatchObject({ items: [], constraints: { exclude_allergens: ['dairy'] } });
  });

  it('refuses an unreadable limit instead of ignoring it', async () => {
    const user = await shopper();
    expect((await user.add({ dish_id: 'D9001', max_total: 'not much' })).error.code).toBe('VALIDATION_ERROR');
    expect((await user.view()).items).toEqual([]);
  });
});

describe('budget signals on the cart', () => {
  it('invariant 10: warns above the profile budget, and not at it', async () => {
    const user = await shopper({ ...NONVEG, budget: 440 });
    const at = await user.add({ dish_id: 'D9007', quantity: 2 });
    expect(at).toMatchObject({ total: 440, within_profile_budget: true, warnings: [] });
    const above = await user.add({ dish_id: 'D9007' });
    expect(above).toMatchObject({ total: 660, within_profile_budget: false });
    expect(above.warnings).toEqual([
      expect.objectContaining({ code: 'OVER_PROFILE_BUDGET', details: { total: 660, profile_budget: 440 } }),
    ]);
  });

  it('invariant 10: warns strictly above 2000 rupees, and not at exactly 2000', async () => {
    const user = await shopper();
    for (const id of ['D9006', 'D9007', 'D9008']) await user.add({ dish_id: id });
    const at = await user.add({ dish_id: 'D9009' });
    expect(at).toMatchObject({ total: 2000, warnings: [] });
    const above = await user.add({ dish_id: 'D9007' });
    expect(above.total).toBe(2220);
    expect(above.warnings.map((warning: Json) => warning.code)).toEqual(['ABOVE_2000']);
  });

  it('invariant 11: refuses an add that would take the total above the stated limit, and keeps the cart', async () => {
    const user = await shopper();
    const cart = await user.add({ dish_id: 'D9007', max_total: 300 });
    expect(cart).toMatchObject({ total: 220, within_stated_limit: true, constraints: { max_total: 300 } });

    const refused = await user.add({ dish_id: 'D9007' });
    expect(refused.error).toMatchObject({
      code: 'OVER_BUDGET',
      details: { dish_id: 'D9007', cart_total: 220, total_would_be: 440, max_total: 300, over_by: 140 },
    });
    expect(await user.view()).toMatchObject({ total: 220, cart_version: cart.cart_version });
  });

  it('invariant 11: refuses a single dish above the limit, as get_menu says, and still stores the limit', async () => {
    const user = await shopper();
    const refused = await user.add({ dish_id: 'D9007', quantity: 2, max_total: 300 });
    expect(refused.error.code).toBe('OVER_BUDGET');
    expect(await user.view()).toMatchObject({ items: [], constraints: { max_total: 300 } });
  });

  it('a limit lowered below the total is shown on the cart; taking dishes out stays possible', async () => {
    const user = await shopper();
    await user.add({ dish_id: 'D9007', quantity: 2 });
    const lowered = await user.add({ dish_id: 'D9007', quantity: 2, mode: 'set', max_total: 300 });
    expect(lowered).toMatchObject({
      total: 440,
      within_stated_limit: false,
      constraints: { max_total: 300 },
    });
    expect((await user.add({ dish_id: 'D9007' })).error.code).toBe('OVER_BUDGET');
    expect(await user.add({ dish_id: 'D9007', quantity: 1, mode: 'set' })).toMatchObject({
      total: 220,
      within_stated_limit: true,
    });
  });
});

describe('constraint arguments that cannot be read with certainty', () => {
  it('uses the alias when the canonical name is sent empty: the allergen is not lost', async () => {
    const user = await shopper();
    const result = await user.add({ dish_id: 'D9003', exclude_allergens: [], allergens: ['peanut'] });
    expect(result.error.code).toBe('ALLERGEN_VIOLATION');
    expect(await user.view()).toMatchObject({ items: [], constraints: { exclude_allergens: ['peanut'] } });
  });

  it.each([
    [{ max_total: 5000, budget: 100 }],
    [{ allergens: 'dairy', exclude: 'peanut' }],
    [{ exclude_allergens: ['dairy'], allergens: ['peanut'] }],
  ])('refuses one constraint stated twice with different values: %j', async (constraints) => {
    const user = await shopper();
    const result = await user.add({ dish_id: 'D9003', ...constraints });
    expect(result.error.code).toBe('VALIDATION_ERROR');
    expect(await user.view()).toMatchObject({
      items: [],
      constraints: { diet: null, exclude_allergens: [], max_total: null },
    });
  });

  it.each(['for 2 people under 600', '1e3', '2-3 hundred', '-500', -500, 0, 'under 400 rupees'])(
    'refuses the limit %j instead of guessing a number',
    async (maxTotal) => {
      const user = await shopper();
      const result = await user.add({ dish_id: 'D9001', max_total: maxTotal });
      expect(result.error).toMatchObject({ code: 'VALIDATION_ERROR', details: { argument: 'max_total' } });
      expect(await user.view()).toMatchObject({ items: [], constraints: { max_total: null } });
    },
  );

  it.each([
    [300, 300],
    [300.9, 300],
    ['300', 300],
    ['₹300', 300],
    ['Rs. 300', 300],
    ['300 rupees', 300],
    ['1,500', 1500],
    ['1.5k', 1500],
  ])('reads the limit %j as %i rupees', async (maxTotal, rupees) => {
    const user = await shopper();
    const cart = await user.add({ dish_id: 'D9001', max_total: maxTotal });
    expect(cart.constraints.max_total).toBe(rupees);
  });

  it.each(['non-veg is fine', 'veg no sesame', 'keto', 'halal'])(
    'refuses the diet %j instead of storing a guess that cannot be undone',
    async (diet) => {
      const user = await shopper();
      await user.add({ dish_id: 'D9004' });
      const result = await user.add({ dish_id: 'D9001', diet });
      expect(result.error).toMatchObject({ code: 'VALIDATION_ERROR', details: { argument: 'diet' } });
      expect(await user.view()).toMatchObject({ constraints: { diet: null } });
      expect(lines(await user.view())).toEqual(['D9004×1']);
    },
  );

  it.each(['veg', 'Vegetarian', 'jain', 'vegan', 'eggetarian', 'nonveg', 'non-vegetarian'])(
    'still reads the diet %j',
    async (diet) => {
      const user = await shopper();
      expect((await user.add({ dish_id: 'D9001', diet })).isError).toBe(false);
    },
  );

  it('reads "all" in the list of allergens as every tracked allergen', async () => {
    const user = await shopper();
    const result = await user.add({ dish_id: 'D9003', exclude_allergens: ['all'] });
    expect(result.error.code).toBe('ALLERGEN_VIOLATION');
    expect((await user.view()).constraints.exclude_allergens).toHaveLength(7);
  });
});

describe('the profile is read under the cart lock', () => {
  it('invariant 2: an add checks the profile as it is stored now, not as it was when the token was read', async () => {
    const token = await app.mintToken(NONVEG);
    const before = await authenticate(app.database.db, token);
    if (!before) throw new Error('token did not authenticate');
    await updateProfile(app.database.db, before, { diet: 'veg', allergens: ['dairy'] });

    const input = { quantity: 1, mode: 'add' as const, replaceCart: false };
    await expect(
      addToCart(app.database.db, before, { ...input, dishId: 'D9004' }, NO_CONSTRAINT_REQUEST),
    ).rejects.toMatchObject({ code: 'DIET_VIOLATION' });
    await expect(
      addToCart(app.database.db, before, { ...input, dishId: 'D9002' }, NO_CONSTRAINT_REQUEST),
    ).rejects.toMatchObject({ code: 'ALLERGEN_VIOLATION' });
  });
});

describe('invariant 1: carts belong to their token', () => {
  it('keeps two users apart, whatever ids a call carries', async () => {
    const first = await shopper();
    const second = await shopper();
    await first.add({ dish_id: 'D9001', quantity: 2 });

    const result = await second.add({
      dish_id: 'D9007',
      user_id: 'someone',
      cart_id: 'c_other',
      token: first.token,
    });
    expect(lines(result)).toEqual(['D9007×1']);
    expect(lines(await first.view())).toEqual(['D9001×2']);
    expect(lines(await second.view())).toEqual(['D9007×1']);
  });
});

describe('a profile change and the cart', () => {
  it('removes the lines the new profile does not allow and reports them', async () => {
    const token = await registerWebUser({ diet: 'nonveg', city: 'Bengaluru' });
    await callToolRaw(app.baseUrl, token, 'add_to_cart', { dish_id: 'D9006' });
    const before = (await callToolRaw(app.baseUrl, token, 'add_to_cart', { dish_id: 'D9007' }))
      .structuredContent;

    const response = await fetch(`${app.baseUrl}/api/profile`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ diet: 'veg' }),
    });
    expect(((await response.json()) as Json).removed_from_cart).toEqual([
      { dish_id: 'D9006', name: 'Butter Chicken', quantity: 1, reasons: ['DIET_VIOLATION'] },
    ]);

    const after = (await callToolRaw(app.baseUrl, token, 'view_cart')).structuredContent;
    expect(lines(after)).toEqual(['D9007×1']);
    expect(after.cart_version).toBe(before.cart_version + 1);
  });
});

describe('concurrency', () => {
  it('ten adds at once all count: no update is lost', async () => {
    const user = await shopper();
    const before = await user.view();
    const results = await Promise.all(Array.from({ length: 10 }, () => user.add({ dish_id: 'D9001' })));
    expect(results.every((result) => !result.isError)).toBe(true);
    const after = await user.view();
    expect(lines(after)).toEqual(['D9001×10']);
    expect(after.cart_version).toBe(before.cart_version + 10);
  });

  it('two different restaurants at once: exactly one wins', async () => {
    const user = await shopper();
    const results = await Promise.all([user.add({ dish_id: 'D9001' }), user.add({ dish_id: 'D9007' })]);
    expect(results.filter((result) => result.isError).map((result) => result.error.code)).toEqual([
      'CART_RESTAURANT_MISMATCH',
    ]);
    expect((await user.view()).items).toHaveLength(1);
  });
});

// The competition dataset is not part of the repository. Where it is present, the documented
// example (the example profile, get_menu on R001, add_to_cart with D0001) is run for real.
const DATASET_DIR = path.resolve('data/twiggy_genie_v1');
const hasDataset = existsSync(path.join(DATASET_DIR, 'restaurants.json'));

describe.skipIf(!hasDataset)('the documented example on the real dataset', () => {
  let real: TestApp;
  afterAll(async () => {
    await real?.close();
  });

  it('add_to_cart with D0001 does what the dataset fields say for the example profile', async () => {
    const read = (name: string) => JSON.parse(readFileSync(path.join(DATASET_DIR, name), 'utf8'));
    const dataset = parseDataset({ restaurants: read('restaurants.json'), dishes: read('dishes.json') });
    real = await startTestApp();
    await importDataset(real.database.db, dataset);

    const dish = dataset.dishes.find((row) => row.id === 'D0001');
    const restaurant = dataset.restaurants.find((row) => row.id === dish?.restaurant_id);
    if (!dish || !restaurant) throw new Error('D0001 is missing from the dataset');

    const token = await real.mintToken();
    const menu = (await callToolRaw(real.baseUrl, token, 'get_menu', { restaurant_id: restaurant.id }))
      .structuredContent;
    const listed = menu.dishes.find((row: Json) => row.id === 'D0001');
    const result = await callToolRaw(real.baseUrl, token, 'add_to_cart', { dish_id: 'D0001' });

    const allowed = restaurant.is_open && dish.veg_type === 'veg';
    expect(listed.orderable).toBe(allowed);
    expect(result.isError === true).toBe(!allowed);
    if (allowed) {
      expect(result.structuredContent).toMatchObject({
        items: [{ dish_id: 'D0001', unit_price: dish.price, quantity: 1 }],
        total: dish.price,
      });
    } else {
      expect(['DIET_VIOLATION', 'RESTAURANT_CLOSED']).toContain(result.structuredContent.error.code);
    }
  });
});
