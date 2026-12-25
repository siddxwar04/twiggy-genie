import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { type Dataset, parseDataset } from '../src/catalog/dataset.ts';
import { importDataset } from '../src/catalog/import.ts';
import {
  centroid,
  ETA_BASIS,
  ETA_BASIS_DELIVERY_POINT,
  etaMinutes,
  roundDeliveryPoint,
} from '../src/policy/eta.ts';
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

const BENGALURU = { city: 'Bengaluru', budget: 500 };

async function menu(profile: Json, args: Json) {
  const token = await app.mintToken(profile);
  return { token, ...(await callToolRaw(app.baseUrl, token, 'get_menu', args)) };
}

/** dish id → the codes of its blocked reasons ([] when orderable). */
function flags(result: Json): Record<string, string[]> {
  return Object.fromEntries(
    result.dishes.map((dish: Json) => [dish.id, dish.blocked_reasons.map((reason: Json) => reason.code)]),
  );
}

async function registerWebUser(profile: Json): Promise<string> {
  const response = await fetch(`${app.baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: `menu${Math.random().toString(36).slice(2)}@example.test`,
      password: 'a long password',
      ...profile,
    }),
  });
  return ((await response.json()) as Json).token;
}

describe('get_menu', () => {
  it('returns every dish of the restaurant in id order, with the facts from the catalogue', async () => {
    const { structuredContent: result } = await menu(
      { diet: 'nonveg', allergens: [], ...BENGALURU },
      { restaurant_id: 'R901' },
    );
    expect(result.ok).toBe(true);
    expect(result.restaurant).toEqual({
      id: 'R901',
      name: 'Test Tiffin House',
      city: 'Bengaluru',
      cuisine: 'South Indian',
      rating: 4.5,
      price_band: 1,
      is_open: true,
      open_hours: '10:00-23:00',
      accepting_orders: true,
    });
    expect(result.dishes.map((dish: Json) => dish.id)).toEqual(['D9001', 'D9002', 'D9003', 'D9004', 'D9005']);
    expect(result.dishes[1]).toMatchObject({
      id: 'D9002',
      name: 'Paneer Dosa',
      price: 150,
      veg_type: 'veg',
      jain_friendly: false,
      spice_level: 2,
      listed_allergens: ['dairy'],
      // the dataset's own name for the same list
      allergens: ['dairy'],
      prep_minutes: 15,
      orderable: true,
      blocked_reasons: [],
    });
    expect(result).toMatchObject({ dish_count: 5, orderable_count: 5 });
  });

  it.each([
    ['nonveg', { D9001: [], D9002: [], D9003: [], D9004: [], D9005: [] }],
    ['eggetarian', { D9001: [], D9002: [], D9003: [], D9004: [], D9005: [] }],
    ['veg', { D9001: [], D9002: [], D9003: [], D9004: ['DIET_VIOLATION'], D9005: [] }],
    ['jain', { D9001: [], D9002: ['DIET_VIOLATION'], D9003: [], D9004: ['DIET_VIOLATION'], D9005: [] }],
  ])('invariant 2: a %s profile sees all five dishes with the right ones blocked', async (diet, expected) => {
    const { structuredContent: result } = await menu(
      { diet, allergens: [], ...BENGALURU },
      { restaurant_id: 'R901' },
    );
    expect(flags(result)).toEqual(expected);
    expect(result.orderable_count).toBe(Object.values(expected).filter((codes) => codes.length === 0).length);
  });

  it('invariant 3: blocks the dishes that list one of the profile allergens and names which', async () => {
    const { structuredContent: result } = await menu(
      { diet: 'veg', allergens: ['peanut', 'tree_nut'], ...BENGALURU },
      { restaurant_id: 'R901' },
    );
    expect(flags(result)).toEqual({
      D9001: [],
      D9002: [],
      D9003: ['ALLERGEN_VIOLATION'],
      D9004: ['DIET_VIOLATION'],
      D9005: ['ALLERGEN_VIOLATION'],
    });
    expect(result.dishes[2].blocked_reasons).toEqual([{ code: 'ALLERGEN_VIOLATION', allergens: ['peanut'] }]);
    expect(result.dishes[4].blocked_reasons).toEqual([
      { code: 'ALLERGEN_VIOLATION', allergens: ['tree_nut'] },
    ]);
  });

  it('invariant 5: shows a closed restaurant with nothing orderable', async () => {
    const { structuredContent: result } = await menu(
      { diet: 'nonveg', allergens: [], ...BENGALURU },
      { restaurant_id: 'R903' },
    );
    expect(result.restaurant).toMatchObject({ is_open: false, accepting_orders: false });
    expect(result.orderable_count).toBe(0);
    expect(flags(result)).toEqual({ D9010: ['RESTAURANT_CLOSED'] });
  });

  it('lets an evaluation token read and order in another city, with a warning', async () => {
    const { structuredContent: result } = await menu(
      { diet: 'nonveg', allergens: [], ...BENGALURU },
      { restaurant_id: 'R904' },
    );
    expect(result.orderable_count).toBe(2);
    expect(result.restaurant.accepting_orders).toBe(true);
    expect(result.warnings).toEqual([
      {
        code: 'OUTSIDE_PROFILE_CITY',
        message: 'This restaurant is not in the city of the profile.',
        details: { restaurant_id: 'R904', restaurant_city: 'Mumbai', profile_city: 'Bengaluru' },
      },
    ]);
  });

  it('blocks every dish of another city for a web account', async () => {
    const token = await registerWebUser({ diet: 'nonveg', city: 'Bengaluru' });
    const { structuredContent: result } = await callToolRaw(app.baseUrl, token, 'get_menu', {
      restaurant_id: 'R904',
    });
    expect(result.restaurant.accepting_orders).toBe(false);
    expect(flags(result)).toEqual({ D9011: ['OUTSIDE_DELIVERY_CITY'], D9012: ['OUTSIDE_DELIVERY_CITY'] });
  });

  it('estimates each dish as preparation plus travel to the centre of the restaurant’s city', async () => {
    const { structuredContent: result } = await menu(
      { diet: 'nonveg', allergens: [], ...BENGALURU },
      { restaurant_id: 'R902' },
    );
    const inCity = FIXTURE.restaurants.filter((restaurant) => restaurant.city === 'Bengaluru');
    const centre = centroid(inCity) ?? { lat: 0, lng: 0 };
    const restaurant = FIXTURE.restaurants.find((row) => row.id === 'R902') ?? { lat: 0, lng: 0 };
    const expected = etaMinutes(15, restaurant, centre);
    expect(expected).toBeGreaterThan(15);
    expect(result.dishes.map((dish: Json) => dish.eta_minutes)).toEqual(result.dishes.map(() => expected));
    expect(result.eta_basis).toMatch(/^Estimate/);
  });
});

describe('get_menu constraint arguments', () => {
  const VEG = { diet: 'veg', allergens: [], ...BENGALURU };

  it('invariant 4: a stricter diet argument tightens the call', async () => {
    const { structuredContent: result } = await menu(VEG, { restaurant_id: 'R901', diet: 'jain' });
    expect(flags(result).D9002).toEqual(['DIET_VIOLATION']);
    expect(result.constraints_applied).toEqual({ diet: 'jain', exclude_allergens: [], max_total: null });
  });

  it.each(['nonveg', 'eggetarian', 'non-vegetarian', 'anything'])(
    'invariant 4: the diet argument %j cannot loosen a veg profile',
    async (diet) => {
      const { structuredContent: result } = await menu(VEG, { restaurant_id: 'R901', diet });
      expect(flags(result).D9004).toEqual(['DIET_VIOLATION']);
      expect(result.constraints_applied.diet).toBe('veg');
    },
  );

  it.each([
    ['a list', { exclude_allergens: ['dairy', 'gluten'] }],
    ['one comma-separated string', { exclude_allergens: 'dairy, gluten' }],
    ['the alias "allergens"', { allergens: ['dairy', 'gluten'] }],
    ['other spellings', { exclude_allergens: ['Milk', 'wheat'] }],
  ])('adds allergens given as %s to the profile’s', async (_label, args) => {
    const { structuredContent: result } = await menu(
      { ...VEG, allergens: ['peanut'] },
      { restaurant_id: 'R901', ...args },
    );
    expect(flags(result)).toEqual({
      D9001: [],
      D9002: ['ALLERGEN_VIOLATION'],
      D9003: ['ALLERGEN_VIOLATION'],
      D9004: ['DIET_VIOLATION'],
      D9005: ['ALLERGEN_VIOLATION'],
    });
    expect(result.constraints_applied.exclude_allergens).toEqual(['dairy', 'gluten', 'peanut']);
  });

  it('invariant 4: an empty allergen argument removes nothing from the profile', async () => {
    const { structuredContent: result } = await menu(
      { ...VEG, allergens: ['peanut'] },
      { restaurant_id: 'R901', exclude_allergens: [] },
    );
    expect(flags(result).D9003).toEqual(['ALLERGEN_VIOLATION']);
  });

  it('says so when an argument names an allergen the catalogue does not track', async () => {
    const { structuredContent: result } = await menu(VEG, {
      restaurant_id: 'R901',
      exclude_allergens: ['sesame', 'peanut'],
    });
    expect(result.constraints_applied.exclude_allergens).toEqual(['peanut']);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatchObject({
      code: 'ALLERGEN_NOT_TRACKED',
      details: { untracked_allergens: ['sesame'] },
    });
    expect(result.warnings[0].message).toContain('NOT checked');
  });

  it.each([[100], ['100'], ['₹100']])(
    'marks the dishes that alone cost more than max_total %j',
    async (maxTotal) => {
      const { structuredContent: result } = await menu(
        { ...VEG, diet: 'nonveg' },
        { restaurant_id: 'R901', max_total: maxTotal },
      );
      expect(flags(result)).toEqual({
        D9001: [],
        D9002: ['OVER_BUDGET'],
        D9003: [],
        D9004: ['OVER_BUDGET'],
        D9005: ['OVER_BUDGET'],
      });
      expect(result.dishes[1].blocked_reasons).toEqual([{ code: 'OVER_BUDGET', price: 150, max_total: 100 }]);
    },
  );

  it.each(['cheap', 0, -50])('refuses the unreadable limit %j instead of dropping it', async (maxTotal) => {
    const { structuredContent: result, isError } = await menu(VEG, {
      restaurant_id: 'R901',
      max_total: maxTotal,
    });
    expect(isError).toBe(true);
    expect(result.error).toMatchObject({ code: 'VALIDATION_ERROR', details: { argument: 'max_total' } });
  });

  it('stores nothing: the cart keeps its version and has no constraints afterwards', async () => {
    const token = await app.mintToken(VEG);
    const before = (await callToolRaw(app.baseUrl, token, 'view_cart')).structuredContent;
    await callToolRaw(app.baseUrl, token, 'get_menu', {
      restaurant_id: 'R901',
      diet: 'jain',
      exclude_allergens: ['dairy'],
      max_total: 100,
    });
    const after = (await callToolRaw(app.baseUrl, token, 'view_cart')).structuredContent;
    expect(after.cart_version).toBe(before.cart_version);
    expect(after.constraints).toEqual({ diet: null, exclude_allergens: [], max_total: null });
  });
});

describe('get_menu input', () => {
  const VEG = { diet: 'veg', allergens: [], ...BENGALURU };

  it.each([['r901'], [' R901 ']])('accepts the id written as %j', async (id) => {
    expect((await menu(VEG, { restaurant_id: id })).structuredContent.restaurant.id).toBe('R901');
  });

  it.each(['id', 'restaurant'])('accepts the alias %s', async (alias) => {
    expect((await menu(VEG, { [alias]: 'R901' })).structuredContent.restaurant.id).toBe('R901');
  });

  it.each(['R999', 'D9001', 'nonsense', "R901' or '1'='1", '<b>R901</b>'])(
    'answers NOT_FOUND for %j without repeating it',
    async (id) => {
      const { structuredContent: result, isError } = await menu(VEG, { restaurant_id: id });
      expect(isError).toBe(true);
      expect(result.error.code).toBe('NOT_FOUND');
      expect(result.error.next_step).toContain('search_restaurants');
      if (id.length > 5) expect(JSON.stringify(result)).not.toContain(id);
    },
  );

  it('asks for the id when it is missing', async () => {
    const { structuredContent: result, isError } = await menu(VEG, {});
    expect(isError).toBe(true);
    expect(result.error).toMatchObject({ code: 'VALIDATION_ERROR', details: { missing: ['restaurant_id'] } });
  });
});

describe('invariant 13: restaurant descriptions', () => {
  it('never appear in a menu, including the one written as an instruction', async () => {
    for (const restaurant of FIXTURE.restaurants) {
      const result = await menu(
        { diet: 'nonveg', allergens: [], ...BENGALURU },
        { restaurant_id: restaurant.id },
      );
      const text = JSON.stringify(result.structuredContent) + result.content[0]?.text;
      expect(text).not.toContain(restaurant.description);
      expect(text).not.toContain('description');
    }
  });
});

// The competition dataset is not part of the repository. Where it is present, the same
// service is checked against the real rows; elsewhere this block is skipped.
const DATASET_DIR = path.resolve('data/twiggy_genie_v1');
const hasDataset = existsSync(path.join(DATASET_DIR, 'restaurants.json'));

describe.skipIf(!hasDataset)('get_menu on the real dataset', () => {
  let real: TestApp;
  let dataset: Dataset;

  beforeAll(async () => {
    const read = (name: string) => JSON.parse(readFileSync(path.join(DATASET_DIR, name), 'utf8'));
    dataset = parseDataset({ restaurants: read('restaurants.json'), dishes: read('dishes.json') });
    real = await startTestApp();
    await importDataset(real.database.db, dataset);
  });
  afterAll(async () => {
    await real?.close();
  });

  it('gives a Jain token all 25 dishes of R001, each flagged as the dataset fields say', async () => {
    const token = await real.mintToken({ diet: 'jain', allergens: [], city: 'Bengaluru', budget: 500 });
    const { structuredContent: result } = await callToolRaw(real.baseUrl, token, 'get_menu', {
      restaurant_id: 'R001',
    });
    const rows = dataset.dishes.filter((dish) => dish.restaurant_id === 'R001');
    const restaurant = dataset.restaurants.find((row) => row.id === 'R001');

    expect(result.dishes).toHaveLength(25);
    expect(result.dishes.map((dish: Json) => dish.id)).toEqual(rows.map((dish) => dish.id).sort());
    for (const dish of result.dishes as Json[]) {
      const row = rows.find((candidate) => candidate.id === dish.id);
      const allowed = Boolean(restaurant?.is_open) && row?.veg_type === 'veg' && row.jain_friendly === true;
      expect(dish.orderable).toBe(allowed);
      expect(dish.price).toBe(row?.price);
    }
  });

  it('estimates R001 by the documented formula', async () => {
    const token = await real.mintToken({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 500 });
    const { structuredContent: result } = await callToolRaw(real.baseUrl, token, 'get_menu', {
      restaurant_id: 'R001',
    });
    const restaurant = dataset.restaurants.find((row) => row.id === 'R001');
    if (!restaurant) throw new Error('R001 is missing from the dataset');
    const centre = centroid(dataset.restaurants.filter((row) => row.city === restaurant.city));
    if (!centre) throw new Error('no centre');
    for (const dish of result.dishes as Json[]) {
      const row = dataset.dishes.find((candidate) => candidate.id === dish.id);
      expect(dish.eta_minutes).toBe(etaMinutes(row?.prep_minutes ?? 0, restaurant, centre));
    }
  });

  it('invariant 13: returns no description text for any of the 120 restaurants', async () => {
    const token = await real.mintToken({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 500 });
    for (const restaurant of dataset.restaurants) {
      const result = await callToolRaw(real.baseUrl, token, 'get_menu', { restaurant_id: restaurant.id });
      const text = JSON.stringify(result.structuredContent);
      expect(result.structuredContent.dishes).toHaveLength(25);
      expect(text).not.toContain(restaurant.description);
    }
  });
});

describe('get_menu with a delivery point in the profile', () => {
  const NEAR_R901 = { lat: 12.9721, lng: 77.5949 };
  const NEAR_R902 = { lat: 12.9349, lng: 77.6251 };
  const PROFILE = { diet: 'nonveg', allergens: [], ...BENGALURU };
  const R901 = FIXTURE.restaurants.find((restaurant) => restaurant.id === 'R901') ?? { lat: 0, lng: 0 };
  const etaOf = (result: Json, dishId: string): number =>
    result.dishes.find((dish: Json) => dish.id === dishId).eta_minutes;

  it('gives two customers of one city, at different points, different estimates for the same dish', async () => {
    const { structuredContent: near } = await menu({ ...PROFILE, ...NEAR_R901 }, { restaurant_id: 'R901' });
    const { structuredContent: far } = await menu({ ...PROFILE, ...NEAR_R902 }, { restaurant_id: 'R901' });

    expect(etaOf(near, 'D9001')).toBe(etaMinutes(15, R901, roundDeliveryPoint(NEAR_R901)));
    expect(etaOf(far, 'D9001')).toBe(etaMinutes(15, R901, roundDeliveryPoint(NEAR_R902)));
    expect(etaOf(near, 'D9001')).toBe(16);
    expect(etaOf(far, 'D9001')).toBeGreaterThan(25);
    expect(near.eta_basis).toBe(ETA_BASIS_DELIVERY_POINT);
    expect(far.eta_basis).toBe(ETA_BASIS_DELIVERY_POINT);
  });

  it('gives a customer without a point the estimate to the centre of the city, and says so', async () => {
    const { structuredContent: result } = await menu(PROFILE, { restaurant_id: 'R901' });
    const centre = centroid(FIXTURE.restaurants.filter((restaurant) => restaurant.city === 'Bengaluru'));
    if (!centre) throw new Error('no centre');
    expect(etaOf(result, 'D9001')).toBe(etaMinutes(15, R901, centre));
    expect(result.eta_basis).toBe(ETA_BASIS);
  });

  it('shows the number search shows for the same customer and dish', async () => {
    const { token, structuredContent: fromMenu } = await menu(
      { ...PROFILE, ...NEAR_R902 },
      { restaurant_id: 'R901' },
    );
    const found = (await callToolRaw(app.baseUrl, token, 'search_restaurants', { query: 'plain dosa' }))
      .structuredContent as Json;
    expect(found.restaurants[0].matching_dishes[0]).toMatchObject({
      id: 'D9001',
      eta_minutes: etaOf(fromMenu, 'D9001'),
    });
  });

  it('measures to the centre of its own city for a restaurant outside the city of the point', async () => {
    const { structuredContent: result } = await menu({ ...PROFILE, ...NEAR_R901 }, { restaurant_id: 'R904' });
    // R904 is the only restaurant in Mumbai, so the centre of Mumbai is its own position.
    expect(result.dishes.map((dish: Json) => dish.eta_minutes)).toEqual([15, 15]);
    expect(result.eta_basis).toBe(ETA_BASIS);
  });
});
