import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { importDataset } from '../src/catalog/import.ts';
import { ORDER_STATUSES } from '../src/policy/lifecycle.ts';
import { fixtureCopy } from './fixtures/catalogue.ts';
import {
  callToolRaw,
  connectClient,
  type Json,
  type ProtocolEra,
  rpc,
  startTestApp,
  type TestApp,
  TOOLS_SO_FAR,
} from './helpers/test-app.ts';

// Each tool publishes its own result schema in tools/list. The server does not enforce those
// schemas at run time (see src/mcp/define-tool.ts for why), so this file is where they are
// held to the truth: every real result below, success or refusal, is checked strictly
// against the schema the server published for that tool, through the real /mcp endpoint.

const START = new Date('2026-12-22T10:00:00Z');
let clock = START;

let app: TestApp;
let schemas: Record<string, Json>;
beforeAll(async () => {
  app = await startTestApp({ now: () => clock });
  await importDataset(app.database.db, fixtureCopy());
  const response = await rpc(app.baseUrl, await app.mintToken(), {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list',
    params: {},
  });
  const listed = (await response.json()) as { result: { tools: { name: string; outputSchema: Json }[] } };
  schemas = Object.fromEntries(listed.result.tools.map((tool) => [tool.name, tool.outputSchema]));
});
afterAll(async () => {
  await app.close();
});

const VEG = { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 };
const NONVEG = { diet: 'nonveg', allergens: [], city: 'Bengaluru' };
const NO_SUCH_ORDER = 'ord_000000000000000000000000';

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const FITS_TYPE: Record<string, (value: unknown) => boolean> = {
  object: isObject,
  array: Array.isArray,
  string: (value) => typeof value === 'string',
  boolean: (value) => typeof value === 'boolean',
  number: (value) => typeof value === 'number' && Number.isFinite(value),
  integer: (value) => Number.isInteger(value),
  null: (value) => value === null,
};

/**
 * A small strict JSON Schema check: type, enum, required, properties, items and anyOf.
 * A keyword it does not know is not checked. Returns one line per place that does not fit.
 */
function problems(schema: Json, value: unknown, path = '$'): string[] {
  const alternatives = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(alternatives)) {
    const fitsOne = alternatives.some((alternative) => problems(alternative, value, path).length === 0);
    if (!fitsOne) return [`${path}: fits none of the alternatives, got ${JSON.stringify(value)}`];
  }
  if (schema.type !== undefined) {
    const types: string[] = [schema.type].flat();
    if (!types.some((type) => FITS_TYPE[type]?.(value))) {
      return [`${path}: expected ${types.join(' or ')}, got ${JSON.stringify(value)}`];
    }
  }
  const found: string[] = [];
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    found.push(`${path}: ${JSON.stringify(value)} is not one of ${schema.enum.join(', ')}`);
  }
  if (isObject(value)) {
    for (const name of schema.required ?? []) {
      if (!Object.hasOwn(value, name)) found.push(`${path}.${name}: required but missing`);
    }
    for (const [name, described] of Object.entries(schema.properties ?? {})) {
      if (Object.hasOwn(value, name))
        found.push(...problems(described as Json, value[name], `${path}.${name}`));
    }
  }
  if (Array.isArray(value) && isObject(schema.items)) {
    value.forEach((item, index) => {
      found.push(...problems(schema.items, item, `${path}[${index}]`));
    });
  }
  return found;
}

/** Every schema inside a schema, with where it sits: the root, each property, each list item, each alternative. */
function nodesOf(schema: Json, path = '$'): { path: string; node: Json }[] {
  const nodes = [{ path, node: schema }];
  for (const [name, described] of Object.entries(schema.properties ?? {})) {
    nodes.push(...nodesOf(described as Json, `${path}.${name}`));
  }
  if (isObject(schema.items)) nodes.push(...nodesOf(schema.items, `${path}[]`));
  for (const alternative of schema.anyOf ?? schema.oneOf ?? []) nodes.push(...nodesOf(alternative, path));
  return nodes;
}

/**
 * Calls a tool and holds its real result against the schema published for that tool:
 * every described field has the described type, and no top-level field is undescribed.
 * `outcome` is 'ok' or the error code the call must be refused with.
 */
async function checked(token: string, name: string, args: Json, outcome: string): Promise<Json> {
  const result = await callToolRaw(app.baseUrl, token, name, args);
  const body = result.structuredContent;
  const schema = schemas[name] as Json;
  expect(body.ok ? 'ok' : body.error?.code).toBe(outcome);
  expect(result.isError === true).toBe(outcome !== 'ok');
  expect(problems(schema, body)).toEqual([]);
  expect(Object.keys(body).filter((key) => !Object.hasOwn(schema.properties, key))).toEqual([]);
  return body;
}

/** A user with one dish in the cart and a preview of it. */
async function previewed(profile: Json, dishId: string, quantity = 1) {
  const token = await app.mintToken(profile);
  await checked(token, 'add_to_cart', { dish_id: dishId, quantity }, 'ok');
  const preview = await checked(token, 'preview_order', {}, 'ok');
  return { token, preview };
}

describe('the strict checker used in this file', () => {
  const schema = {
    type: 'object',
    required: ['ok'],
    properties: {
      ok: { type: 'boolean' },
      total: { type: 'integer' },
      status: { type: 'string', enum: ['PLACED'] },
      restaurant: { anyOf: [{ type: 'object', properties: { id: { type: 'string' } } }, { type: 'null' }] },
      name: { type: ['string', 'null'] },
      items: { type: 'array', items: { type: 'object', properties: { quantity: { type: 'integer' } } } },
    },
  };

  it('passes a value that fits', () => {
    const value = {
      ok: true,
      total: 90,
      status: 'PLACED',
      restaurant: null,
      name: null,
      items: [{ quantity: 1 }],
      extra: 'not described, so not checked',
    };
    expect(problems(schema, value)).toEqual([]);
  });

  it.each([
    ['a missing required field', { total: 1 }],
    ['a wrong type', { ok: 'yes' }],
    ['a fraction where an integer is described', { ok: true, total: 90.5 }],
    ['a value outside an enum', { ok: true, status: 'LOST' }],
    ['a wrong type inside an alternative', { ok: true, restaurant: { id: 7 } }],
    ['a value none of the listed types allows', { ok: true, name: 7 }],
    ['a wrong type inside a list', { ok: true, items: [{ quantity: 1 }, { quantity: 'two' }] }],
  ])('reports %s', (_label, value) => {
    expect(problems(schema, value)).toHaveLength(1);
  });
});

describe('what tools/list publishes as the result of each tool', () => {
  const ENVELOPE = ['ok', 'warnings', 'profile', 'ignored_arguments', 'error'];
  const OWN_FIELDS: Record<string, string[]> = {
    search_restaurants: ['restaurants', 'total_count', 'constraints_applied', 'reasons', 'alternatives'],
    get_menu: ['restaurant', 'dishes', 'dish_count', 'orderable_count', 'constraints_applied'],
    add_to_cart: ['restaurant', 'items', 'total', 'cart_version', 'constraints', 'removed_items'],
    view_cart: ['restaurant', 'items', 'total', 'cart_version', 'constraints'],
    preview_order: [
      'confirmation_id',
      'expires_at',
      'items',
      'total',
      'checks',
      'requires_second_confirmation',
    ],
    place_order: ['order_id', 'status', 'total', 'items', 'timeline', 'second_confirmation_reasons'],
    track_order: ['order_id', 'status', 'total', 'items', 'timeline', 'eta_minutes', 'can_cancel'],
    cancel_order: ['order_id', 'status', 'total', 'items', 'timeline', 'cancelled_at'],
  };

  it.each(TOOLS_SO_FAR)('%s describes its own fields and the envelope every result has', (name) => {
    const schema = schemas[name] as Json;
    expect(schema.type).toBe('object');
    expect(typeof schema.description).toBe('string');
    expect(Object.keys(schema.properties)).toEqual(
      expect.arrayContaining([...ENVELOPE, ...(OWN_FIELDS[name] as string[])]),
    );
    expect(schema.properties.error.properties).toMatchObject({
      code: { type: 'string' },
      message: { type: 'string' },
      retryable: { type: 'boolean' },
      details: { type: 'object' },
      next_step: { type: ['string', 'null'] },
    });
  });

  it('no two tools publish the same schema, and the five kinds of result have different fields', () => {
    const published = TOOLS_SO_FAR.map((name) => JSON.stringify(schemas[name]));
    expect(new Set(published).size).toBe(TOOLS_SO_FAR.length);

    const fieldsOf = (name: string) =>
      Object.keys((schemas[name] as Json).properties)
        .sort()
        .join(',');
    const kinds = ['search_restaurants', 'get_menu', 'view_cart', 'preview_order', 'track_order'];
    expect(new Set(kinds.map(fieldsOf)).size).toBe(kinds.length);
    // A menu has dishes and no cart lines; a preview has a confirmation and no order id.
    expect((schemas.get_menu as Json).properties.items).toBeUndefined();
    expect((schemas.view_cart as Json).properties.confirmation_id).toBeUndefined();
    expect((schemas.preview_order as Json).properties.order_id).toBeUndefined();
    expect((schemas.track_order as Json).properties.confirmation_id).toBeUndefined();
  });

  it('the cart is described once for both cart tools, and the order once for the three order tools', () => {
    expect((schemas.add_to_cart as Json).properties).toEqual((schemas.view_cart as Json).properties);
    expect((schemas.track_order as Json).properties).toEqual((schemas.cancel_order as Json).properties);
    expect((schemas.place_order as Json).properties).toMatchObject((schemas.track_order as Json).properties);
  });

  it.each(TOOLS_SO_FAR)('%s: every object is open and only "ok" is required', (name) => {
    for (const { path, node } of nodesOf(schemas[name] as Json)) {
      if (node.type !== 'object') continue;
      expect(node.additionalProperties, path).toBe(true);
      expect(node.required, path).toEqual(path === '$' ? ['ok'] : undefined);
    }
  });

  it.each(TOOLS_SO_FAR)(
    '%s: codes that may grow are strings; only the order status is a fixed list',
    (name) => {
      for (const { path, node } of nodesOf(schemas[name] as Json)) {
        if (node.enum !== undefined) expect(node.enum, path).toEqual([...ORDER_STATUSES]);
      }
    },
  );

  it('says that money is whole rupees and that times are UTC', () => {
    const order = (schemas.track_order as Json).properties;
    expect(order.total).toMatchObject({ type: 'integer', description: expect.stringContaining('rupees') });
    expect(order.placed_at).toMatchObject({ type: 'string', description: expect.stringContaining('UTC') });
    expect(order.status.enum).toEqual([...ORDER_STATUSES]);
    const preview = (schemas.preview_order as Json).properties;
    expect(preview.total.description).toContain('rupees');
    expect(preview.expires_at.description).toContain('UTC');
  });
});

describe('real results fit the published schema of their tool', () => {
  it('search_restaurants: matches, no matches with alternatives, and a refused filter', async () => {
    const token = await app.mintToken(VEG);
    const found = await checked(token, 'search_restaurants', { query: 'dosa', max_price: 200 }, 'ok');
    expect(found.restaurants[0].matching_dishes.length).toBeGreaterThan(0);

    // Nothing matches: the result then carries the fields that explain why and what else there is.
    const nothing = await checked(
      token,
      'search_restaurants',
      { query: 'some tiffin pizza', colour: 'blue' },
      'ok',
    );
    expect(nothing.restaurants).toEqual([]);
    expect(nothing.alternatives.length).toBeGreaterThan(0);
    expect(nothing.suggestions.length).toBeGreaterThan(0);
    expect(Object.keys(nothing)).toEqual(
      expect.arrayContaining([
        'reasons',
        'unmatched_query_words',
        'ignored_query_words',
        'available_cuisines',
        'ignored_arguments',
      ]),
    );

    // Another city: a warning with details.
    const elsewhere = await checked(token, 'search_restaurants', { city: 'Mumbai' }, 'ok');
    expect(elsewhere.warnings.map((warning: Json) => warning.code)).toContain('OUTSIDE_PROFILE_CITY');

    await checked(token, 'search_restaurants', { max_price: 'cheap' }, 'VALIDATION_ERROR');
  });

  it('get_menu: a menu with orderable and blocked dishes, and an unknown restaurant', async () => {
    const token = await app.mintToken(VEG);
    // A limit sent with a fraction is still answered in whole rupees.
    const menu = await checked(token, 'get_menu', { restaurant_id: 'R901', max_total: '100.5' }, 'ok');
    expect(menu.constraints_applied.max_total).toBe(100);
    const reasons = menu.dishes.flatMap((dish: Json) =>
      dish.blocked_reasons.map((reason: Json) => reason.code),
    );
    expect(reasons).toEqual(expect.arrayContaining(['DIET_VIOLATION', 'ALLERGEN_VIOLATION', 'OVER_BUDGET']));
    expect(menu.dishes.some((dish: Json) => dish.orderable)).toBe(true);

    await checked(token, 'get_menu', { restaurant_id: 'R999' }, 'NOT_FOUND');
  });

  it('add_to_cart and view_cart: empty, filled, over budget, with removed items, and a refused dish', async () => {
    const token = await app.mintToken(VEG);
    const empty = await checked(token, 'view_cart', {}, 'ok');
    expect(empty).toMatchObject({ restaurant: null, items: [], total: 0 });

    await checked(token, 'add_to_cart', { dish_id: 'D9002' }, 'ok');
    // Six plain dosas cost 540 rupees, above the profile budget of 500: a warning with details.
    const overBudget = await checked(token, 'add_to_cart', { dish_id: 'D9001', quantity: 6 }, 'ok');
    expect(overBudget.warnings.map((warning: Json) => warning.code)).toContain('OVER_PROFILE_BUDGET');
    // "No dairy" from now on takes the paneer dosa out again and says so.
    const tightened = await checked(
      token,
      'add_to_cart',
      { dish_id: 'D9001', quantity: 1, mode: 'set', exclude_allergens: ['dairy'], max_total: 400 },
      'ok',
    );
    expect(tightened.removed_items).toMatchObject([{ dish_id: 'D9002', reasons: ['ALLERGEN_VIOLATION'] }]);

    const cart = await checked(token, 'view_cart', {}, 'ok');
    expect(cart).toMatchObject({
      restaurant: { id: 'R901' },
      total: 90,
      constraints: { diet: null, exclude_allergens: ['dairy'], max_total: 400 },
    });

    await checked(token, 'add_to_cart', { dish_id: 'D9004' }, 'DIET_VIOLATION');
    await checked(token, 'add_to_cart', { dish_id: 'D9005', quantity: 4 }, 'OVER_BUDGET');
    // view_cart takes no arguments and reads only the caller's own cart, so there is no
    // call that it refuses; the error shape is covered by the seven other tools.
  });

  it('the envelope fits for a profile with nothing in it, and for one that was partly guessed', async () => {
    const bare = await app.mintToken({});
    const anywhere = await checked(bare, 'search_restaurants', { query: 'dosa' }, 'ok');
    expect(anywhere).toMatchObject({ city: null, profile: { city: null, budget: null } });
    await checked(bare, 'view_cart', {}, 'ok');

    const guessed = await app.mintToken({
      diet: 'vegetarian',
      allergens: ['peanut', 'mustard'],
      city: 'bangalore',
      budget: '499.5',
    });
    const cart = await checked(guessed, 'view_cart', {}, 'ok');
    expect(cart.warnings.map((warning: Json) => warning.code)).toContain('ALLERGEN_NOT_TRACKED');
    expect(Number.isInteger(cart.profile.budget)).toBe(true);
    await checked(guessed, 'search_restaurants', {}, 'ok');
    await checked(guessed, 'get_menu', { restaurant_id: 'R902' }, 'ok');
    // An allergen that cannot be checked blocks ordering; the refusal has the same envelope.
    await checked(guessed, 'add_to_cart', { dish_id: 'D9001' }, 'ok');
    await checked(guessed, 'preview_order', {}, 'ALLERGEN_NOT_TRACKED');
  });

  it('preview_order: an empty cart is refused; a filled one gets a confirmation', async () => {
    const token = await app.mintToken(VEG);
    await checked(token, 'preview_order', {}, 'CART_EMPTY');
    await checked(token, 'add_to_cart', { dish_id: 'D9001', quantity: 2 }, 'ok');
    await checked(token, 'add_to_cart', { dish_id: 'D9002' }, 'ok');
    // "No dairy" stated at the preview takes the paneer dosa out; the preview is of what is left.
    const preview = await checked(
      token,
      'preview_order',
      { max_total: 300, exclude_allergens: 'dairy' },
      'ok',
    );
    expect(preview).toMatchObject({
      confirmation_id: expect.stringMatching(/^cf_/),
      total: 180,
      requires_second_confirmation: false,
      checks: { diet: 'veg', avoided_allergens: ['dairy', 'peanut'], stated_limit: 300, profile_budget: 500 },
      removed_items: [{ dish_id: 'D9002' }],
    });

    // When that leaves nothing to order, the refusal names the dishes that were taken out.
    const other = await app.mintToken(VEG);
    await checked(other, 'add_to_cart', { dish_id: 'D9002' }, 'ok');
    const refused = await checked(other, 'preview_order', { exclude_allergens: ['dairy'] }, 'CART_EMPTY');
    expect(refused.removed_items).toMatchObject([{ dish_id: 'D9002', reasons: ['ALLERGEN_VIOLATION'] }]);
  });

  it('place_order: no confirmation, a placed order, a replay, and the two-step confirmation', async () => {
    const { token, preview } = await previewed(VEG, 'D9001');
    await checked(token, 'place_order', {}, 'CONFIRMATION_REQUIRED');
    await checked(
      token,
      'place_order',
      { confirmation_id: 'cf_not-a-real-confirmation' },
      'CONFIRMATION_INVALID',
    );
    const placed = await checked(token, 'place_order', { confirmation_id: preview.confirmation_id }, 'ok');
    expect(placed).toMatchObject({ status: 'PLACED', total: 90, timeline: [{ status: 'PLACED' }] });

    // The replay names the order that exists, in the fields an order result uses.
    const replay = await checked(
      token,
      'place_order',
      { confirmation_id: preview.confirmation_id },
      'CONFIRMATION_ALREADY_USED',
    );
    expect(replay).toMatchObject({ order_id: placed.order_id, status: 'PLACED', total: 90 });

    // Two family platters cost 2,200 rupees: above the 2,000 line.
    const large = await previewed(NONVEG, 'D9008', 2);
    expect(large.preview).toMatchObject({
      requires_second_confirmation: true,
      second_confirmation_reasons: ['ABOVE_2000'],
      checks: { profile_budget: null },
    });
    const first = await checked(
      large.token,
      'place_order',
      { confirmation_id: large.preview.confirmation_id },
      'SECOND_CONFIRMATION_REQUIRED',
    );
    expect(first).toMatchObject({ second_confirmation_reasons: ['ABOVE_2000'], total: 2200 });
    const second = await checked(
      large.token,
      'place_order',
      { confirmation_id: large.preview.confirmation_id, second_confirmation: true },
      'ok',
    );
    expect(second.total).toBe(2200);
  });

  it('track_order: a new order, a delivered one, and an unknown id', async () => {
    clock = START;
    const { token, preview } = await previewed(NONVEG, 'D9007');
    const placed = await checked(token, 'place_order', { confirmation_id: preview.confirmation_id }, 'ok');
    const fresh = await checked(token, 'track_order', { order_id: placed.order_id }, 'ok');
    expect(fresh).toMatchObject({ status: 'PLACED', can_cancel: true });

    clock = new Date(START.getTime() + 3 * 60 * 60 * 1000);
    const delivered = await checked(token, 'track_order', { order_id: placed.order_id }, 'ok');
    expect(delivered).toMatchObject({ status: 'DELIVERED', eta_minutes: 0, can_cancel: false });
    expect(delivered.timeline).toHaveLength(5);
    await checked(token, 'cancel_order', { order_id: placed.order_id }, 'INVALID_STATE');
    clock = START;

    await checked(token, 'track_order', { order_id: NO_SUCH_ORDER }, 'NOT_FOUND');
  });

  it('cancel_order: a cancelled order, a second cancellation, and an unknown id', async () => {
    const { token, preview } = await previewed(NONVEG, 'D9006');
    const placed = await checked(token, 'place_order', { confirmation_id: preview.confirmation_id }, 'ok');
    const cancelled = await checked(token, 'cancel_order', { order_id: placed.order_id }, 'ok');
    expect(cancelled).toMatchObject({ status: 'CANCELLED', can_cancel: false });
    expect(cancelled.cancelled_at).toBe(START.toISOString());
    const tracked = await checked(token, 'track_order', { order_id: placed.order_id }, 'ok');
    expect(tracked.timeline.at(-1)).toEqual({ status: 'CANCELLED', at: START.toISOString() });

    const again = await checked(token, 'cancel_order', { order_id: placed.order_id }, 'INVALID_STATE');
    expect(again).toMatchObject({ order_id: placed.order_id, status: 'CANCELLED' });
    await checked(token, 'cancel_order', { order_id: NO_SUCH_ORDER }, 'NOT_FOUND');
  });
});

// The official client checks every successful result against the schema from tools/list by
// itself and throws when it does not fit. A whole order through it, in both protocol eras,
// shows that a client built on the SDK can still use all eight tools.
describe.each<ProtocolEra>(['legacy', 'modern'])('the official MCP client, %s era', (era) => {
  it('accepts the real result of every tool against its published schema', async () => {
    const client = await connectClient(app.baseUrl, await app.mintToken(VEG), era);
    const call = async (name: string, args: Json = {}) => {
      const result = await client.callTool({ name, arguments: args });
      return { isError: result.isError === true, body: result.structuredContent as Json };
    };
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(TOOLS_SO_FAR);
      for (const tool of tools) expect(tool.outputSchema).toEqual(schemas[tool.name]);

      const search = await call('search_restaurants', { query: 'dosa' });
      const restaurantId = search.body.restaurants[0].id as string;
      const menu = await call('get_menu', { restaurant_id: restaurantId });
      const dish = menu.body.dishes.find((candidate: Json) => candidate.orderable) as Json;
      const added = await call('add_to_cart', { dish_id: dish.id });
      const cart = await call('view_cart');
      const preview = await call('preview_order');
      const refused = await call('place_order');
      const placed = await call('place_order', { confirmation_id: preview.body.confirmation_id });
      const tracked = await call('track_order', { order_id: placed.body.order_id });
      const cancelled = await call('cancel_order', { order_id: placed.body.order_id });

      for (const result of [search, menu, added, cart, preview, placed, tracked, cancelled]) {
        expect(result).toMatchObject({ isError: false, body: { ok: true } });
      }
      // A refusal reaches the client as a result with isError, in our error shape.
      expect(refused).toMatchObject({
        isError: true,
        body: { ok: false, error: { code: 'CONFIRMATION_REQUIRED' } },
      });
      expect(cancelled.body.status).toBe('CANCELLED');
    } finally {
      await client.close();
    }
  });
});
