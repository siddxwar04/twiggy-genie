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
  type Position,
  roundDeliveryPoint,
} from '../src/policy/eta.ts';
import { dietAllows } from '../src/policy/rules.ts';
import { CITIES, DIETS } from '../src/policy/vocabulary.ts';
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

async function search(profile: Json, args: Json = {}): Promise<Json> {
  const token = await app.mintToken(profile);
  const result = await callToolRaw(app.baseUrl, token, 'search_restaurants', args);
  return { ...(result.structuredContent as Json), isError: result.isError === true };
}

const ids = (result: Json): string[] => result.restaurants.map((restaurant: Json) => restaurant.id);
const dishIds = (restaurant: Json): string[] => restaurant.matching_dishes.map((dish: Json) => dish.id);
const codes = (list: Json[]): string[] => list.map((entry) => entry.code);

/** Every dish id that appears anywhere in a result: the main list and the alternatives. */
function everyDishIn(result: Json): string[] {
  const lists = [result.restaurants, ...(result.alternatives ?? []).map((entry: Json) => entry.restaurants)];
  return lists.flat().flatMap((restaurant: Json) => dishIds(restaurant));
}

async function registerWebUser(profile: Json): Promise<string> {
  const response = await fetch(`${app.baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: `search${Math.random().toString(36).slice(2)}@example.test`,
      password: 'a long password',
      ...profile,
    }),
  });
  return ((await response.json()) as Json).token;
}

describe('search_restaurants', () => {
  it('lists the open restaurants of the profile city, best rated first, with their cheapest dishes', async () => {
    const result = await search(NONVEG);
    expect(result.ok).toBe(true);
    expect(ids(result)).toEqual(['R901', 'R902']);
    expect(result).toMatchObject({ total_count: 2, city: 'Bengaluru' });
    expect(result.restaurants[0]).toMatchObject({
      id: 'R901',
      name: 'Test Tiffin House',
      city: 'Bengaluru',
      cuisine: 'South Indian',
      rating: 4.5,
      price_band: 1,
      is_open: true,
      matching_dish_count: 5,
    });
    expect(dishIds(result.restaurants[0])).toEqual(['D9003', 'D9001', 'D9005']);
    expect(result.restaurants[0].matching_dishes[0]).toMatchObject({
      id: 'D9003',
      name: 'Peanut Chutney Idli',
      price: 80,
      veg_type: 'veg',
      listed_allergens: ['peanut'],
      allergens: ['peanut'],
    });
    expect(result.eta_basis).toMatch(/^Estimate/);
    expect(result.warnings).toEqual([]);
  });

  it('gives each restaurant the estimate of its quickest matching dish, by the documented formula', async () => {
    const result = await search(NONVEG);
    const centre = centroid(FIXTURE.restaurants.filter((row) => row.city === 'Bengaluru'));
    if (!centre) throw new Error('no centre');
    for (const restaurant of result.restaurants as Json[]) {
      const row = FIXTURE.restaurants.find((candidate) => candidate.id === restaurant.id);
      if (!row) throw new Error('unknown restaurant');
      expect(restaurant.eta_minutes).toBe(etaMinutes(15, row, centre));
    }
  });

  it.each([
    ['dosa', ['D9001', 'D9004', 'D9002']],
    ['DOSAS', ['D9001', 'D9004', 'D9002']],
    ['paneer dosa', ['D9002']],
    ['  Paneer,   dosa!  ', ['D9002']],
    ['idl', ['D9003']],
  ])('query %j finds the dishes whose name has every word', async (query, expected) => {
    const result = await search(NONVEG, { query });
    expect(ids(result)).toEqual(['R901']);
    expect(dishIds(result.restaurants[0])).toEqual(expected);
  });

  it.each([
    ['a restaurant name', 'test grill corner'],
    ['a cuisine', 'north indian'],
    ['a dish word with the restaurant name', 'grill dal'],
  ])('query by %s', async (_label, query) => {
    expect(ids(await search(NONVEG, { query }))).toEqual(['R902']);
  });

  it.each(['q', 'search', 'keyword', 'text'])('accepts the alias %s for query', async (alias) => {
    expect(ids(await search(NONVEG, { [alias]: 'thali' }))).toEqual(['R902']);
  });

  it.each(['idlies', 'dosas', 'platters'])('finds the plural %j', async (query) => {
    expect((await search(NONVEG, { query })).restaurants.length).toBeGreaterThan(0);
  });

  it('reports the words beyond the eighth instead of dropping them silently', async () => {
    const result = await search(NONVEG, { query: 'one two three four five six seven eight dosa' });
    expect(result.ignored_query_words).toContain('dosa');
    expect(result.unmatched_query_words).toHaveLength(8);
  });

  it('reads the cuisine "South Indian food" as South Indian', async () => {
    expect(ids(await search(NONVEG, { cuisine: 'South Indian food' }))).toEqual(['R901']);
  });

  it('sets filler words aside and reports them', async () => {
    const result = await search(NONVEG, { query: 'please find me some South Indian food' });
    expect(ids(result)).toEqual(['R901']);
    expect(result.ignored_query_words.sort()).toEqual(['find', 'food', 'me', 'please', 'some']);
  });

  it('never drops a word that describes the food: it reports it and offers the rest as an alternative', async () => {
    const result = await search(NONVEG, { query: 'something spicy with paneer' });
    expect(result.restaurants).toEqual([]);
    expect(result.unmatched_query_words).toEqual(['spicy']);
    expect(result.reasons).toEqual([{ code: 'NO_TEXT_MATCH', dishes: 0 }]);
    expect(result.alternatives[0]).toMatchObject({ relaxed: 'query_words' });
    expect(result.alternatives[0].note).toContain('spicy');
    expect(dishIds(result.alternatives[0].restaurants[0])).toEqual(['D9002']);
  });

  it('finds nothing, rather than everything, when no word of the query exists here', async () => {
    const result = await search(NONVEG, { query: 'sushi platter deluxe nice' });
    expect(result.restaurants).toEqual([]);
    expect(result.unmatched_query_words).toEqual(['sushi', 'deluxe', 'nice']);
    const vague = await search(NONVEG, { query: 'nice' });
    expect(vague.restaurants).toEqual([]);
    expect(vague.alternatives.map((entry: Json) => entry.relaxed)).toEqual(['cheapest']);
  });

  it('keeps search rows small: the full detail of a dish is in get_menu', async () => {
    const result = await search(NONVEG);
    expect(Object.keys(result.restaurants[0].matching_dishes[0]).sort()).toEqual(
      [
        'allergens',
        'eta_minutes',
        'id',
        'jain_friendly',
        'listed_allergens',
        'name',
        'price',
        'restaurant_id',
        'spice_level',
        'veg_type',
      ].sort(),
    );
    expect(result.restaurants[0]).not.toHaveProperty('open_hours');
  });

  describe('filters under the other names callers use', () => {
    const everyDish = (result: Json): Json[] =>
      result.restaurants.flatMap((restaurant: Json) => restaurant.matching_dishes);

    it('a dish row names its restaurant, as the dataset does', async () => {
      const result = await search(NONVEG);
      for (const restaurant of result.restaurants) {
        for (const dish of restaurant.matching_dishes) expect(dish.restaurant_id).toBe(restaurant.id);
      }
    });

    it.each([[{ veg_only: true }], [{ vegetarian: 'yes' }], [{ isVeg: 1 }], [{ veg_type: 'veg' }]])(
      'invariant 4: %j shows a meat-eater vegetarian dishes only',
      async (args) => {
        const all = everyDish(await search(NONVEG));
        expect(all.some((dish) => dish.veg_type !== 'veg')).toBe(true);
        const result = await search(NONVEG, args);
        expect(result.isError).toBe(false);
        expect(result.ignored_arguments).toBeUndefined();
        expect(everyDish(result).length).toBeGreaterThan(0);
        expect(everyDish(result).every((dish) => dish.veg_type === 'veg')).toBe(true);
      },
    );

    it.each([[{ jain_only: true }], [{ jain_friendly: true }], [{ veg_only: true, diet: 'jain' }]])(
      'invariant 4: %j shows Jain-friendly vegetarian dishes only',
      async (args) => {
        const dishes = everyDish(await search(NONVEG, args));
        expect(dishes.length).toBeGreaterThan(0);
        expect(dishes.every((dish) => dish.veg_type === 'veg' && dish.jain_friendly === true)).toBe(true);
      },
    );

    it('invariant 4: a flag cannot loosen the profile, and false changes nothing', async () => {
      const jain = { ...VEG, diet: 'jain' };
      const strict = everyDish(await search(jain));
      for (const args of [{ veg_only: true }, { veg_only: false }, { jain_only: false }]) {
        expect(everyDish(await search(jain, args)).map((dish) => dish.id)).toEqual(
          strict.map((dish) => dish.id),
        );
      }
    });

    it('reads allergies, price_max and maxPrice like exclude_allergens and max_price', async () => {
      const plain = await search(NONVEG, { exclude_allergens: ['dairy'], max_price: 200 });
      for (const args of [
        { allergies: ['dairy'], price_max: 200 },
        { avoid_allergens: 'dairy', maxPrice: '200' },
        { excludeAllergens: ['dairy'], max_dish_price: 200 },
      ]) {
        const result = await search(NONVEG, args);
        expect(result.ignored_arguments).toBeUndefined();
        expect(everyDish(result).map((dish) => dish.id)).toEqual(everyDish(plain).map((dish) => dish.id));
      }
      expect(everyDish(plain).every((dish) => !dish.allergens.includes('dairy') && dish.price <= 200)).toBe(
        true,
      );
    });

    it('options sent as empty text are options not given', async () => {
      const plain = await search(NONVEG);
      const result = await search(NONVEG, { query: '', cuisine: '', city: '', diet: '', max_price: '' });
      expect(result.isError).toBe(false);
      expect(ids(result)).toEqual(ids(plain));
    });
  });

  it('is read-only: the cart keeps its version', async () => {
    const token = await app.mintToken(NONVEG);
    const before = (await callToolRaw(app.baseUrl, token, 'view_cart')).structuredContent.cart_version;
    await callToolRaw(app.baseUrl, token, 'search_restaurants', {
      query: 'dosa',
      diet: 'jain',
      max_total: 100,
    });
    const after = (await callToolRaw(app.baseUrl, token, 'view_cart')).structuredContent;
    expect(after.cart_version).toBe(before);
    expect(after.constraints).toEqual({ diet: null, exclude_allergens: [], max_total: null });
  });
});

describe('search filters', () => {
  it('max_price keeps only dishes at or below the price', async () => {
    const result = await search(NONVEG, { max_price: 90 });
    expect(ids(result)).toEqual(['R901']);
    expect(dishIds(result.restaurants[0])).toEqual(['D9003', 'D9001']);
  });

  it('min_rating keeps only restaurants rated at least that', async () => {
    expect(ids(await search(NONVEG, { min_rating: 4.5 }))).toEqual(['R901']);
    expect(ids(await search(NONVEG, { min_rating: 4.1 }))).toEqual(['R901', 'R902']);
    expect(ids(await search(NONVEG, { rating: '4.2' }))).toEqual(['R901']);
  });

  it('price_band keeps only restaurants in that band', async () => {
    expect(ids(await search(NONVEG, { price_band: 3 }))).toEqual(['R902']);
  });

  it.each([
    ['north', ['R902']],
    ['South Indian', ['R901']],
    ['indian', ['R901', 'R902']],
  ])('cuisine %j', async (cuisine, expected) => {
    expect(ids(await search(NONVEG, { cuisine }))).toEqual(expected);
  });

  it('max_eta_minutes keeps only dishes estimated at or below it', async () => {
    const all = await search(NONVEG);
    const [quick, slow] = [...all.restaurants].sort((a: Json, b: Json) => a.eta_minutes - b.eta_minutes);
    expect(slow.eta_minutes).toBeGreaterThan(quick.eta_minutes);
    expect(ids(await search(NONVEG, { max_eta_minutes: quick.eta_minutes }))).toEqual([quick.id]);
    expect(ids(await search(NONVEG, { max_eta: slow.eta_minutes })).sort()).toEqual(['R901', 'R902']);
  });

  it('spice level filters dishes', async () => {
    // Every dish in the test catalogue has spice level 2.
    expect(ids(await search(NONVEG, { min_spice_level: 2, max_spice_level: 2 }))).toEqual(['R901', 'R902']);
    const hot = await search(NONVEG, { min_spice_level: 3 });
    expect(ids(hot)).toEqual([]);
    // Nine dishes are not spicy enough; the tenth belongs to the closed restaurant.
    expect(hot.reasons).toEqual([
      { code: 'SPICE_LEVEL', dishes: 9 },
      { code: 'RESTAURANT_CLOSED', dishes: 1 },
    ]);
    expect(hot.alternatives[0]).toMatchObject({ relaxed: 'filters' });
  });

  it('open_only false also lists closed restaurants, marked as closed', async () => {
    expect(ids(await search(NONVEG, { query: 'noodles' }))).toEqual([]);
    const result = await search(NONVEG, { query: 'noodles', open_only: false });
    expect(ids(result)).toEqual(['R903']);
    expect(result.restaurants[0].is_open).toBe(false);
    expect(ids(await search(NONVEG, { open_only: 'false' }))).toEqual(['R901', 'R902', 'R903']);
  });

  it('limit caps the list and total_count still counts every match', async () => {
    const result = await search(NONVEG, { limit: '1' });
    expect(ids(result)).toEqual(['R901']);
    expect(result.total_count).toBe(2);
    expect(ids(await search(NONVEG, { limit: 5000 }))).toHaveLength(2);
  });

  it.each([
    [{ min_rating: 9 }],
    [{ price_band: 0 }],
    [{ limit: 0 }],
    [{ max_price: 'cheap' }],
    [{ open_only: 'maybe' }],
    [{ city: 'Kolkata' }],
  ])('refuses the argument %j', async (args) => {
    const result = await search(NONVEG, args);
    expect(result.isError).toBe(true);
    expect(result.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('search and the city', () => {
  it('searches another city for an evaluation token, with a warning', async () => {
    const result = await search(NONVEG, { city: 'Mumbai' });
    expect(ids(result)).toEqual(['R904']);
    expect(result.city).toBe('Mumbai');
    expect(codes(result.warnings)).toEqual(['OUTSIDE_PROFILE_CITY']);
  });

  it.each(['bombay', 'mumbai', 'Mumbai, India'])('reads the city written as %j', async (city) => {
    expect(ids(await search(NONVEG, { city }))).toEqual(['R904']);
    expect(ids(await search(NONVEG, { location: city }))).toEqual(['R904']);
  });

  it('searches every city when the profile has none', async () => {
    const result = await search({ diet: 'nonveg', allergens: [] });
    expect(ids(result)).toEqual(['R901', 'R904', 'R902']);
    expect(result.city).toBeNull();
  });

  it('returns nothing outside the delivery city of a web account, and says why', async () => {
    const token = await registerWebUser({ diet: 'nonveg', city: 'Bengaluru' });
    const { structuredContent: result } = await callToolRaw(app.baseUrl, token, 'search_restaurants', {
      city: 'Mumbai',
    });
    expect(result.restaurants).toEqual([]);
    expect(codes(result.reasons)).toEqual(['OUTSIDE_DELIVERY_CITY']);
    expect(result.alternatives).toEqual([]);
  });
});

describe('invariants 2 and 3: search never offers a dish the caller may not have', () => {
  it.each([...DIETS])('a %s profile is offered only dishes its diet allows', async (diet) => {
    const result = await search({ diet, allergens: [] }, { open_only: false, limit: 50 });
    const offered = result.restaurants.flatMap((restaurant: Json) => dishIds(restaurant));
    expect(offered.length).toBeGreaterThan(0);
    for (const id of offered) {
      const dish = FIXTURE.dishes.find((row) => row.id === id);
      if (!dish) throw new Error(`unknown dish ${id}`);
      expect(
        dietAllows(diet, { vegType: dish.veg_type, jainFriendly: dish.jain_friendly, allergens: [] }),
      ).toBe(true);
    }
  });

  it('says a diet blocked the match and offers only allowed alternatives', async () => {
    const result = await search(VEG, { query: 'chicken' });
    expect(result.restaurants).toEqual([]);
    expect(result.reasons).toEqual([{ code: 'DIET_VIOLATION', dishes: 1 }]);
    expect(codes(result.warnings)).toEqual(['NO_MATCHES']);
    expect(result.alternatives.map((entry: Json) => entry.relaxed)).toEqual(['cuisine', 'cheapest']);
    expect(dishIds(result.alternatives[0].restaurants[0])).toEqual(['D9007', 'D9009']);
    const offered = everyDishIn(result);
    expect(offered).not.toContain('D9006');
    expect(offered).not.toContain('D9008');
    expect(offered).not.toContain('D9004');
  });

  it('says an allergen blocked the match and offers nothing that lists it', async () => {
    const result = await search({ ...VEG, allergens: ['peanut'] }, { query: 'idli' });
    expect(result.restaurants).toEqual([]);
    expect(result.reasons).toEqual([{ code: 'ALLERGEN_VIOLATION', dishes: 1 }]);
    const offered = everyDishIn(result);
    expect(offered.length).toBeGreaterThan(0);
    expect(offered).not.toContain('D9003');
  });

  it('never relaxes diet, allergens or open status in the alternatives', async () => {
    const result = await search(
      { diet: 'jain', allergens: ['gluten'], city: 'Bengaluru' },
      { query: 'thali', max_price: 10 },
    );
    expect(result.restaurants).toEqual([]);
    // Jain and no gluten leaves exactly two dishes in the open restaurants of the city.
    expect([...new Set(everyDishIn(result))].sort()).toEqual(['D9001', 'D9003']);
  });

  it('invariant 4: constraint arguments tighten the search and cannot loosen it', async () => {
    const jain = await search(NONVEG, { diet: 'jain' });
    expect(dishIds(jain.restaurants[0])).toEqual(['D9003', 'D9001', 'D9005']);
    expect(dishIds(jain.restaurants[1])).toEqual(['D9009']);

    const loosened = await search(VEG, { query: 'chicken', diet: 'nonveg' });
    expect(loosened.restaurants).toEqual([]);
    expect(loosened.constraints_applied.diet).toBe('veg');

    const noNuts = await search(NONVEG, { exclude_allergens: 'peanut, tree nut', max_total: 100 });
    expect(ids(noNuts)).toEqual(['R901']);
    expect(dishIds(noNuts.restaurants[0])).toEqual(['D9001']);
  });

  it('applies the constraints already stored on the cart', async () => {
    const token = await app.mintToken(NONVEG);
    await callToolRaw(app.baseUrl, token, 'add_to_cart', { dish_id: 'D9001', exclude_allergens: ['peanut'] });
    const { structuredContent: result } = await callToolRaw(app.baseUrl, token, 'search_restaurants', {
      query: 'idli',
    });
    expect(result.restaurants).toEqual([]);
    expect(codes(result.reasons)).toEqual(['ALLERGEN_VIOLATION']);
  });

  it('warns when an argument names an allergen that cannot be checked', async () => {
    const result = await search(NONVEG, { exclude_allergens: ['sesame'] });
    expect(codes(result.warnings)).toEqual(['ALLERGEN_NOT_TRACKED']);
  });
});

describe('when nothing matches', () => {
  it('invariant 5: a closed restaurant is the reason, and it is not offered', async () => {
    const result = await search(NONVEG, { query: 'noodles' });
    expect(result.reasons).toEqual([{ code: 'RESTAURANT_CLOSED', dishes: 1 }]);
    expect(everyDishIn(result)).not.toContain('D9010');
    expect(result.suggestions).toEqual([]);
  });

  it('suggests restaurants whose name shares a word with the query, open or not', async () => {
    const closed = await search(NONVEG, { query: 'closed kitchen' });
    expect(closed.suggestions).toEqual([
      { id: 'R903', name: 'Test Closed Kitchen', city: 'Bengaluru', is_open: false },
    ]);

    const blocked = await search(VEG, { query: 'grill chicken' });
    expect(blocked.suggestions).toEqual([
      { id: 'R902', name: 'Test Grill Corner', city: 'Bengaluru', is_open: true },
    ]);
  });

  it('suggests a restaurant of another city by name, showing its city', async () => {
    const result = await search(NONVEG, { query: 'sea table' });
    expect(result.restaurants).toEqual([]);
    expect(result.suggestions).toEqual([
      { id: 'R904', name: 'Test Sea Table', city: 'Mumbai', is_open: true },
    ]);
  });

  it('names the cuisines that exist when the cuisine asked for does not', async () => {
    const result = await search(NONVEG, { cuisine: 'Desserts' });
    expect(result.reasons).toEqual([{ code: 'NO_TEXT_MATCH', dishes: 0 }]);
    expect(result.available_cuisines).toEqual(['Chinese', 'North Indian', 'South Indian']);
    expect(result.alternatives.map((entry: Json) => entry.relaxed)).toEqual(['cheapest']);
  });

  it('says in the cuisine and cheapest alternatives that the limits are not applied there', async () => {
    const result = await search(NONVEG, { query: 'platter', max_price: 500, max_total: 600 });
    const notes = Object.fromEntries(result.alternatives.map((entry: Json) => [entry.relaxed, entry.note]));
    expect(notes.cheapest).toContain('Not limited by: max_price, max_total.');
    const unlimited = await search(NONVEG, { cuisine: 'Desserts' });
    expect(unlimited.alternatives[0].note).not.toContain('Not limited by');
  });

  it('offers the same search without the number filters, and labels it', async () => {
    const result = await search(NONVEG, { query: 'platter', max_price: 500, min_rating: 4 });
    expect(result.reasons).toEqual([{ code: 'ABOVE_MAX_PRICE', dishes: 1 }]);
    expect(result.alternatives[0]).toMatchObject({ relaxed: 'filters' });
    expect(result.alternatives[0].note).toContain('max_price, min_rating');
    expect(dishIds(result.alternatives[0].restaurants[0])).toEqual(['D9008']);
  });

  it('selects nothing by itself: the cart stays empty', async () => {
    const token = await app.mintToken(VEG);
    await callToolRaw(app.baseUrl, token, 'search_restaurants', { query: 'chicken' });
    expect((await callToolRaw(app.baseUrl, token, 'view_cart')).structuredContent.items).toEqual([]);
  });
});

describe('invariant 13: restaurant descriptions', () => {
  it('never appear in a search result, an alternative or a suggestion', async () => {
    const results = [
      await search({ diet: 'nonveg', allergens: [] }, { open_only: false }),
      await search({ diet: 'jain', allergens: ['gluten'] }, { query: 'sea table prawn' }),
      await search(NONVEG, { city: 'Mumbai', query: 'test' }),
    ];
    for (const result of results) {
      const text = JSON.stringify(result);
      for (const restaurant of FIXTURE.restaurants) expect(text).not.toContain(restaurant.description);
      expect(text).not.toContain('description');
    }
  });
});

// The competition dataset is not part of the repository. Where it is present, the same
// service is checked against the real rows; elsewhere this block is skipped.
const DATASET_DIR = path.resolve('data/twiggy_genie_v1');
const hasDataset = existsSync(path.join(DATASET_DIR, 'restaurants.json'));

describe.skipIf(!hasDataset)('search_restaurants on the real dataset', () => {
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

  const realSearch = async (profile: Json, args: Json): Promise<Json> => {
    const token = await real.mintToken(profile);
    return (await callToolRaw(real.baseUrl, token, 'search_restaurants', args)).structuredContent;
  };

  it('invariants 2, 3 and 5: for every city and diet, offers exactly the open restaurants with an allowed dish', async () => {
    for (const city of CITIES) {
      for (const diet of DIETS) {
        const allergens = ['peanut', 'dairy'] as const;
        const result = await realSearch({ diet, allergens, city }, { limit: 50 });

        const allowedDish = (dish: Dataset['dishes'][number]) =>
          dietAllows(diet, { vegType: dish.veg_type, jainFriendly: dish.jain_friendly, allergens: [] }) &&
          !dish.allergens.some((allergen) => allergens.includes(allergen as (typeof allergens)[number]));
        const expected = dataset.restaurants
          .filter((row) => row.city === city && row.is_open)
          .filter((row) => dataset.dishes.some((dish) => dish.restaurant_id === row.id && allowedDish(dish)))
          .map((row) => row.id)
          .sort();

        expect(ids(result).sort()).toEqual(expected);
        for (const restaurant of result.restaurants as Json[]) {
          for (const offered of restaurant.matching_dishes as Json[]) {
            const dish = dataset.dishes.find((row) => row.id === offered.id);
            expect(dish && allowedDish(dish)).toBe(true);
            expect(dish?.restaurant_id).toBe(restaurant.id);
            expect(offered.price).toBe(dish?.price);
          }
        }
      }
    }
  });

  it('finds a restaurant by its full name and does not confuse numbers in names', async () => {
    for (const row of dataset.restaurants.filter((_row, index) => index % 12 === 0)) {
      const result = await realSearch(
        { diet: 'nonveg', allergens: [], city: row.city },
        { query: row.name, open_only: false },
      );
      expect(ids(result)).toEqual([row.id]);
    }
  });

  it('invariant 13: returns no description text, whatever is searched', async () => {
    const results = [
      await realSearch({ diet: 'nonveg', allergens: [] }, { open_only: false, limit: 50 }),
      await realSearch(
        { diet: 'jain', allergens: ['gluten'], city: 'Delhi' },
        { query: 'prawn chicken egg' },
      ),
    ];
    for (const result of results) {
      const text = JSON.stringify(result);
      for (const restaurant of dataset.restaurants) expect(text).not.toContain(restaurant.description);
    }
  });
});

describe('search_restaurants with a delivery point in the profile', () => {
  // Both points are in Bengaluru: one beside R901, one beside R902, about 5 km apart.
  const NEAR_R901 = { lat: 12.9721, lng: 77.5949 };
  const NEAR_R902 = { lat: 12.9349, lng: 77.6251 };
  const row = (id: string) => {
    const found = FIXTURE.restaurants.find((restaurant) => restaurant.id === id);
    if (!found) throw new Error(`no fixture restaurant ${id}`);
    return found;
  };
  const bengaluruCentre = (): Position => {
    const centre = centroid(FIXTURE.restaurants.filter((restaurant) => restaurant.city === 'Bengaluru'));
    if (!centre) throw new Error('no centre');
    return centre;
  };
  /** restaurant id → the estimate its row shows. Every fixture dish takes 15 minutes to prepare. */
  const etas = (result: Json): Record<string, number> =>
    Object.fromEntries(result.restaurants.map((restaurant: Json) => [restaurant.id, restaurant.eta_minutes]));
  const expected = (destination: Position) => ({
    R901: etaMinutes(15, row('R901'), destination),
    R902: etaMinutes(15, row('R902'), destination),
  });

  it('gives two customers of one city, at different points, different estimates for the same dishes', async () => {
    const first = await search({ ...NONVEG, ...NEAR_R901 });
    const second = await search({ ...NONVEG, ...NEAR_R902 });

    expect(etas(first)).toEqual(expected(roundDeliveryPoint(NEAR_R901)));
    expect(etas(second)).toEqual(expected(roundDeliveryPoint(NEAR_R902)));
    // Each is quickest from the restaurant next door and slower from the one across town.
    expect(etas(first).R901).toBe(16);
    expect(etas(second).R902).toBe(16);
    expect(etas(first).R902).toBeGreaterThan(25);
    expect(etas(second).R901).toBeGreaterThan(25);

    // The dish rows carry the same number as their restaurant row.
    for (const result of [first, second]) {
      for (const restaurant of result.restaurants as Json[]) {
        for (const dish of restaurant.matching_dishes as Json[]) {
          expect(dish.eta_minutes).toBe(restaurant.eta_minutes);
        }
      }
      expect(result.eta_basis).toBe(ETA_BASIS_DELIVERY_POINT);
    }
  });

  it('gives a customer without a point the estimate to the centre of the city, as before', async () => {
    const result = await search(NONVEG);
    expect(etas(result)).toEqual(expected(bengaluruCentre()));
    expect(etas(result)).not.toEqual(expected(roundDeliveryPoint(NEAR_R902)));
    expect(result.eta_basis).toBe(ETA_BASIS);
  });

  it('filters by max_eta_minutes on the very number the rows show', async () => {
    // Twenty minutes separates the two restaurants for both customers, in opposite ways.
    const withPoint = await search({ ...NONVEG, ...NEAR_R902 }, { max_eta_minutes: 20 });
    const withoutPoint = await search(NONVEG, { max_eta_minutes: 20 });
    expect(ids(withPoint)).toEqual(['R902']);
    expect(ids(withoutPoint)).toEqual(['R901']);
    for (const result of [withPoint, withoutPoint]) {
      for (const restaurant of result.restaurants as Json[]) {
        expect(restaurant.eta_minutes).toBeLessThanOrEqual(20);
      }
    }

    // At exactly the estimate a row shows the row stays; one minute less and it is gone.
    const shown = etas(await search({ ...NONVEG, ...NEAR_R902 })).R901 as number;
    expect(ids(await search({ ...NONVEG, ...NEAR_R902 }, { max_eta_minutes: shown }))).toContain('R901');
    const tighter = await search({ ...NONVEG, ...NEAR_R902 }, { max_eta_minutes: shown - 1 });
    expect(ids(tighter)).not.toContain('R901');
  });

  it('measures to the centre of the other city when the search leaves the city of the point', async () => {
    const result = await search({ ...NONVEG, ...NEAR_R901 }, { city: 'Mumbai' });
    expect(ids(result)).toEqual(['R904']);
    // R904 is the only restaurant in Mumbai, so the centre of Mumbai is its own position.
    expect(result.restaurants[0].eta_minutes).toBe(15);
    expect(result.eta_basis).toBe(ETA_BASIS);
  });

  it('uses the point of a web account in the same way', async () => {
    const token = await registerWebUser({ diet: 'nonveg', city: 'Bengaluru', location: NEAR_R902 });
    const result = (await callToolRaw(app.baseUrl, token, 'search_restaurants')).structuredContent as Json;
    expect(etas(result)).toEqual(expected(roundDeliveryPoint(NEAR_R902)));
    expect(result.eta_basis).toBe(ETA_BASIS_DELIVERY_POINT);
  });
});
