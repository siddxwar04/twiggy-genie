import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  asWav,
  microphoneProblem,
  plainType,
  recordingType,
  wavFile,
  withSpoken,
} from '../web/src/lib/dictation.ts';

import {
  allergenLine,
  blockedText,
  clockTime,
  DIET_RULE,
  orderBarLine,
  orderRuleName,
  orderRulePath,
  rupees,
  stepText,
} from '../web/src/lib/format.ts';
import { guestCredentials } from '../web/src/lib/guest.ts';
import { alternativeLabel, withResults } from '../web/src/lib/results.ts';
import { takeEvents } from '../web/src/lib/sse.ts';
import type { Cart, Order, Profile, Review } from '../web/src/lib/types.ts';
import {
  INITIAL_ORDER_STATE,
  isActive,
  orderReducer,
  quantityOf,
  rulesInForce,
} from '../web/src/state/order-state.ts';

// The parts of the web app that are plain functions: reading the event stream, the fixed
// wording, and the rules for what the order ticket shows.

describe('reading the chat event stream', () => {
  it('returns whole events and keeps an unfinished one for the next piece', () => {
    const first = takeEvents('event: text\ndata: {"text":"Hello"}\n\nevent: cart\ndata: {"cart":{"to');
    expect(first.events).toEqual([{ type: 'text', text: 'Hello' }]);

    const second = takeEvents(`${first.rest}tal":90}}\n\n`);
    expect(second.events).toEqual([{ type: 'cart', cart: { total: 90 } }]);
    expect(second.rest).toBe('');
  });

  it('ignores keep-alive comments and pieces that are not JSON', () => {
    const { events } = takeEvents(
      ': keep-alive\n\nevent: text\ndata: not json\n\nevent: done\ndata: {"reason":"completed"}\n\n',
    );
    expect(events).toEqual([{ type: 'done', reason: 'completed' }]);
  });

  it('takes the event name from the event line, not from a field in the data', () => {
    const { events } = takeEvents('event: text\ndata: {"type":"order","text":"hi"}\n\n');
    expect(events).toEqual([{ type: 'text', text: 'hi' }]);
  });
});

describe('wording', () => {
  it('writes money with the rupee sign and Indian grouping', () => {
    expect(rupees(272)).toBe('₹272');
    expect(rupees(2118)).toBe('₹2,118');
    expect(rupees(125000)).toBe('₹1,25,000');
  });

  it('the phone bar does not call a cancelled or delivered order "placed"', () => {
    expect(orderBarLine('PLACED')).toEqual({ text: 'Order placed', hint: 'Track' });
    expect(orderBarLine('PREPARING')).toEqual({ text: 'Order placed · Being prepared', hint: 'Track' });
    expect(orderBarLine('CANCELLED')).toEqual({ text: 'Order cancelled', hint: 'View' });
    expect(orderBarLine('DELIVERED')).toEqual({ text: 'Order delivered', hint: 'View' });
  });

  it('shows times in Indian time whatever the device is set to', () => {
    expect(clockTime('2026-12-23T14:12:00.000Z')).toBe('7:42 pm');
  });

  it('states only what the restaurant lists about allergens', () => {
    expect(allergenLine([], [])).toEqual({ text: 'No listed allergens', conflict: false });
    expect(allergenLine(['dairy', 'gluten'], [])).toEqual({ text: 'Lists dairy, gluten', conflict: false });
    expect(allergenLine([], ['peanut'])).toEqual({ text: 'No listed peanut', conflict: false });
    expect(allergenLine(['dairy', 'tree_nut'], ['peanut'])).toEqual({
      text: 'No listed peanut · lists dairy, tree nut',
      conflict: false,
    });
    expect(allergenLine(['shellfish', 'dairy'], ['shellfish'])).toEqual({
      text: 'Lists shellfish — on your allergen list',
      conflict: true,
    });
  });

  it('never words a refused step as if it had been done', () => {
    const step = { id: 'c1', arguments: {}, code: 'SECOND_CONFIRMATION_REQUIRED', message: null, ms: 12 };
    expect(stepText({ ...step, name: 'place_order', state: 'ok' })).toBe('Placed the order');
    expect(stepText({ ...step, name: 'place_order', state: 'refused' })).toBe('Order not placed');
    expect(stepText({ ...step, name: 'add_to_cart', state: 'refused' })).toBe('Order not changed');
    expect(stepText({ ...step, name: 'some_new_tool', state: 'refused' })).toBe('Step refused');
  });

  it('never promises that a dish is free of an allergen or safe', () => {
    const lines = [
      allergenLine([], []).text,
      allergenLine([], ['peanut', 'dairy']).text,
      allergenLine(['gluten'], ['peanut']).text,
      blockedText({ code: 'ALLERGEN_VIOLATION', allergens: ['peanut'] }, 'veg'),
      blockedText({ code: 'DIET_VIOLATION' }, 'jain'),
    ];
    for (const line of lines) expect(line).not.toMatch(/-free|\bsafe\b|allergy-safe|healthy/i);
  });
});

function cart(version: number, items: Cart['items'] = []): Cart {
  return {
    restaurant: items.length > 0 ? { id: 'R900', name: 'Test Kitchen', city: 'Pune', is_open: true } : null,
    items,
    total: items.reduce((sum, item) => sum + item.line_total, 0),
    cart_version: version,
    constraints: { diet: null, exclude_allergens: [], max_total: null },
    within_profile_budget: true,
    within_stated_limit: true,
    warnings: [],
  };
}

const line = { dish_id: 'D9001', name: 'Test Dosa', unit_price: 90, quantity: 1, line_total: 90 };

function review(version: number, id = 'cf_test'): Review {
  return {
    confirmation_id: id,
    expires_at: '2026-12-23T10:10:00.000Z',
    cart_version: version,
    restaurant: { id: 'R900', name: 'Test Kitchen' },
    items: [line],
    total: 90,
    eta_minutes: 30,
    checks: {
      diet: 'veg',
      diet_ok: true,
      avoided_allergens: [],
      no_listed_allergen_conflict: true,
      restaurant_open: true,
      stated_limit: null,
      within_stated_limit: true,
      profile_budget: null,
      within_profile_budget: true,
    },
    requires_second_confirmation: false,
    second_confirmation_reasons: [],
  };
}

const placed: Order = {
  order_id: 'ord_1',
  status: 'PLACED',
  total: 90,
  restaurant: { id: 'R900', name: 'Test Kitchen' },
};

describe('what the order ticket shows', () => {
  it('keeps a review while the cart is the version that was reviewed', () => {
    let state = orderReducer(INITIAL_ORDER_STATE, { type: 'cart', cart: cart(4, [line]) });
    state = orderReducer(state, { type: 'review-ready', review: review(4) });
    state = orderReducer(state, { type: 'cart', cart: cart(4, [line]) });
    expect(state.review?.confirmation_id).toBe('cf_test');
    expect(state.reviewNotice).toBeNull();
  });

  it('takes a review off the screen as soon as the cart has changed', () => {
    let state = orderReducer(INITIAL_ORDER_STATE, { type: 'cart', cart: cart(4, [line]) });
    state = orderReducer(state, { type: 'review-ready', review: review(4) });
    state = orderReducer(state, { type: 'second-step', confirmationId: 'cf_test' });
    state = orderReducer(state, { type: 'cart', cart: cart(5, [{ ...line, quantity: 2, line_total: 180 }]) });
    expect(state.review).toBeNull();
    expect(state.reviewStep).toBe(1);
    expect(state.reviewNotice).toBe('changed');
  });

  it('asks the second time only for the review that is on the screen', () => {
    let state = orderReducer(INITIAL_ORDER_STATE, { type: 'review-ready', review: review(4) });
    state = orderReducer(state, { type: 'second-step', confirmationId: 'cf_other' });
    expect(state.reviewStep).toBe(1);
    state = orderReducer(state, { type: 'second-step', confirmationId: 'cf_test' });
    expect(state.reviewStep).toBe(2);
  });

  it('shows no order until the server sends one, and then closes the review', () => {
    let state = orderReducer(INITIAL_ORDER_STATE, { type: 'review-ready', review: review(4) });
    state = orderReducer(state, { type: 'placing' });
    expect(state.order).toBeNull();
    state = orderReducer(state, { type: 'action-failed', message: 'Order not placed.' });
    expect(state.order).toBeNull();
    expect(state.review).not.toBeNull();
    state = orderReducer(state, { type: 'order-placed', order: placed });
    expect(state.order?.order_id).toBe('ord_1');
    expect(state.review).toBeNull();
  });

  it('keeps a review of the new draft when news of an earlier order arrives', () => {
    let state = orderReducer(INITIAL_ORDER_STATE, { type: 'order-placed', order: placed });
    state = orderReducer(state, { type: 'cart', cart: cart(8, [line]) });
    state = orderReducer(state, { type: 'review-ready', review: review(8) });
    state = orderReducer(state, { type: 'second-step', confirmationId: 'cf_test' });
    state = orderReducer(state, { type: 'placing' });

    // The five-second status check of the earlier order.
    state = orderReducer(state, { type: 'order-updated', order: { ...placed, status: 'PREPARING' } });
    expect(state.order?.status).toBe('PREPARING');
    expect(state.review?.confirmation_id).toBe('cf_test');
    expect(state.reviewStep).toBe(2);
    expect(state.action).toBe('placing');

    // Looking at another order from the orders list.
    state = orderReducer(state, { type: 'order-shown', order: { ...placed, order_id: 'ord_0' } });
    expect(state.order?.order_id).toBe('ord_0');
    expect(state.review?.confirmation_id).toBe('cf_test');
  });

  it('ignores late news about an order that is not the one on screen, or that is already finished', () => {
    let state = orderReducer(INITIAL_ORDER_STATE, {
      type: 'order-placed',
      order: { ...placed, order_id: 'ord_2' },
    });
    state = orderReducer(state, { type: 'order-updated', order: placed });
    expect(state.order?.order_id).toBe('ord_2');

    state = orderReducer(state, {
      type: 'order-updated',
      order: { ...placed, order_id: 'ord_2', status: 'CANCELLED' },
    });
    state = orderReducer(state, {
      type: 'order-updated',
      order: { ...placed, order_id: 'ord_2', status: 'PLACED' },
    });
    expect(state.order?.status).toBe('CANCELLED');
  });

  it('does not let an older answer replace a newer cart', () => {
    let state = orderReducer(INITIAL_ORDER_STATE, {
      type: 'cart',
      cart: cart(7, [{ ...line, quantity: 2, line_total: 180 }]),
    });
    state = orderReducer(state, { type: 'line-busy', dishId: 'D9001', quantity: 2 });
    state = orderReducer(state, { type: 'cart', cart: cart(6, [line]) });
    expect(state.cart?.cart_version).toBe(7);
    expect(state.cart?.total).toBe(180);
    expect(state.busyLines).toEqual({});
  });

  it('does not offer a review that was made for an older cart than the one on screen', () => {
    let state = orderReducer(INITIAL_ORDER_STATE, {
      type: 'cart',
      cart: cart(6, [{ ...line, quantity: 2, line_total: 180 }]),
    });
    state = orderReducer(state, { type: 'review-ready', review: review(5) });
    expect(state.review).toBeNull();
    expect(state.reviewNotice).toBe('changed');
  });

  it('shows the chosen quantity while the server is asked, and the old one if it refuses', () => {
    let state = orderReducer(INITIAL_ORDER_STATE, { type: 'cart', cart: cart(1, [line]) });
    state = orderReducer(state, { type: 'line-busy', dishId: 'D9001', quantity: 3 });
    expect(quantityOf(state, 'D9001')).toBe(3);
    state = orderReducer(state, { type: 'line-failed', dishId: 'D9001', message: 'Too many.' });
    expect(quantityOf(state, 'D9001')).toBe(1);
    expect(state.lineErrors.D9001).toBe('Too many.');
  });

  it('keeps the code of a refusal with its reason, and drops both when the line is tried again', () => {
    let state = orderReducer(INITIAL_ORDER_STATE, { type: 'cart', cart: cart(1, [line]) });
    state = orderReducer(state, {
      type: 'line-failed',
      dishId: 'D9020',
      message: 'The cart holds dishes from another restaurant.',
      code: 'CART_RESTAURANT_MISMATCH',
    });
    expect(state.lineErrorCodes.D9020).toBe('CART_RESTAURANT_MISMATCH');
    state = orderReducer(state, { type: 'line-busy', dishId: 'D9020', quantity: 1 });
    expect(state.lineErrors.D9020).toBeUndefined();
    expect(state.lineErrorCodes.D9020).toBeUndefined();
  });

  it('words the rules in force as the profile plus what was added for this order', () => {
    const profile: Profile = {
      email: 'person@example.com',
      address: null,
      location: null,
      city: 'Pune',
      diet: 'eggetarian',
      allergens: ['peanut'],
      budget: null,
    };
    expect(rulesInForce(profile, null)).toEqual({ diet: 'eggetarian', avoided: ['peanut'] });
    expect(rulesInForce(profile, cart(2))).toEqual({ diet: 'eggetarian', avoided: ['peanut'] });

    const stricter: Cart = {
      ...cart(3),
      constraints: { diet: 'veg', exclude_allergens: ['dairy', 'peanut'], max_total: 300 },
    };
    expect(rulesInForce(profile, stricter)).toEqual({ diet: 'veg', avoided: ['peanut', 'dairy'] });
  });

  it('treats delivered and cancelled orders as finished', () => {
    expect(isActive(null)).toBe(false);
    expect(isActive(placed)).toBe(true);
    expect(isActive({ ...placed, status: 'OUT_FOR_DELIVERY' })).toBe(true);
    expect(isActive({ ...placed, status: 'DELIVERED' })).toBe(false);
    expect(isActive({ ...placed, status: 'CANCELLED' })).toBe(false);
  });
});

describe('taking back one rule said for this order', () => {
  it('every rule has its own address, so no request removes two', () => {
    expect(orderRulePath({ kind: 'limit' })).toBe('limit');
    expect(orderRulePath({ kind: 'diet' })).toBe('diet');
    expect(orderRulePath({ kind: 'allergen', allergen: 'tree_nut' })).toBe('allergens/tree_nut');
    expect(orderRulePath({ kind: 'allergen', allergen: '../limit' })).toBe('allergens/..%2Flimit');
  });

  it('names what was removed', () => {
    expect(orderRuleName({ kind: 'limit' })).toBe('Spending limit');
    expect(orderRuleName({ kind: 'allergen', allergen: 'tree_nut' })).toBe('Avoiding tree nut');
  });
});

describe('wording the diet as a rule', () => {
  it('never says "only" of a profile that may order anything', () => {
    expect(DIET_RULE.veg).toBe('Vegetarian dishes only');
    expect(DIET_RULE.eggetarian).toBe('Vegetarian and egg dishes only');
    expect(DIET_RULE.jain).toContain('Jain-friendly');
    expect(DIET_RULE.nonveg).not.toMatch(/only/i);
  });
});

describe('turning search results into rows', () => {
  const place = (id: string) => ({ id, name: `Place ${id}`, matching_dishes: [{ id: `D-${id}` }] });

  it('a search that matched is one block of rows, with no note', () => {
    const blocks = withResults([], 'search_restaurants', { restaurants: [place('R1')], total_count: 1 });
    expect(blocks).toMatchObject([{ tool: 'search_restaurants', note: null, totalCount: 1 }]);
    expect(blocks[0]?.restaurants).toHaveLength(1);
  });

  it('a search that matched nothing shows the first two groups of alternatives, each under its label', () => {
    const blocks = withResults([], 'search_restaurants', {
      restaurants: [],
      total_count: 0,
      alternatives: [
        { relaxed: 'query_words', note: 'server note', restaurants: [place('R1')] },
        { relaxed: 'cheapest', note: 'server note', restaurants: [place('R2')] },
        { relaxed: 'cuisine', note: 'server note', restaurants: [place('R3')] },
        'not a group',
      ],
    });
    expect(blocks.map((block) => block.note)).toEqual([
      null,
      'No exact match. These fit some of your words:',
      'No exact match. The lowest-priced dishes that fit your profile:',
    ]);
    expect(blocks[1]?.restaurants).toMatchObject([{ id: 'R1' }]);
  });

  it('alternatives are not drawn when the search itself matched, and an empty group is left out', () => {
    const matched = withResults([], 'search_restaurants', {
      restaurants: [place('R1')],
      alternatives: [{ relaxed: 'cheapest', note: 'n', restaurants: [place('R2')] }],
    });
    expect(matched).toHaveLength(1);
    const empty = withResults([], 'search_restaurants', {
      restaurants: [],
      alternatives: [{ relaxed: 'cheapest', note: 'n', restaurants: [] }],
    });
    expect(empty).toHaveLength(1);
  });

  it('a later search takes the alternatives of an earlier one off the reply', () => {
    const first = withResults([], 'search_restaurants', {
      restaurants: [],
      alternatives: [{ relaxed: 'cheapest', note: 'n', restaurants: [place('R2')] }],
    });
    const second = withResults(first, 'search_restaurants', { restaurants: [place('R5')] });
    expect(second.map((block) => block.note)).toEqual([null, null]);
    expect(second.at(-1)?.restaurants).toMatchObject([{ id: 'R5' }]);
  });

  it('a kind of alternative this app does not know is shown with the note the server gave', () => {
    expect(alternativeLabel('something_new', 'What the server said.')).toBe('What the server said.');
    expect(alternativeLabel('filters', 'x')).toBe('No exact match. Without the limits of this search:');
  });
});

describe('what is shipped to the browser', () => {
  const webSource = path.join(import.meta.dirname, '..', 'web', 'src');
  const files = (readdirSync(webSource, { recursive: true }) as string[])
    .filter((name) => /\.(ts|tsx|css)$/.test(name))
    .map((name) => ({ name, text: readFileSync(path.join(webSource, name), 'utf8') }));

  it('invariant 15: the web source reads no build-time setting, so no key can be built into the bundle', () => {
    expect(files.length).toBeGreaterThan(15);
    for (const { name, text } of files) {
      expect(text, name).not.toMatch(/import\.meta\.env|process\.env|VITE_[A-Z]/);
    }
  });

  it('invariant 15: the web source holds nothing shaped like a key or a database address', () => {
    for (const { name, text } of files) {
      expect(text, name).not.toMatch(
        /sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{16,}|AQ\.[A-Za-z0-9_-]{16,}|postgres(ql)?:\/\//,
      );
    }
  });
});

describe('trying the app as a guest', () => {
  it('makes an address that cannot receive mail and a password nobody has seen, new each time', () => {
    let next = 0;
    const counting = (length: number) =>
      Uint8Array.from({ length }, () => {
        next += 1;
        return next % 256;
      });
    const first = guestCredentials(counting);
    const second = guestCredentials(counting);
    expect(first.email).toMatch(/^guest-[0-9a-f]{16}@example\.com$/);
    expect(first.password).toMatch(/^[0-9a-f]{32}$/);
    expect(second.email).not.toBe(first.email);
    expect(second.password).not.toBe(first.password);
  });
});

describe('speaking a message instead of typing it', () => {
  it('puts what was heard after what was already typed', () => {
    expect(withSpoken('', ' a plain   dosa ')).toBe('a plain dosa');
    expect(withSpoken('one more ', 'plain dosa')).toBe('one more plain dosa');
    expect(withSpoken('keep this', '   ')).toBe('keep this');
  });

  it('sends a recording under its plain type', () => {
    expect(plainType('audio/webm;codecs=opus')).toBe('audio/webm');
    expect(plainType('audio/mp4')).toBe('audio/mp4');
  });

  it('writes sound samples as a 16-bit, one-channel WAV file', async () => {
    const file = wavFile(new Float32Array([0, 1, -1, 2, 0.5]), 16_000);
    expect(file.type).toBe('audio/wav');
    const bytes = new DataView(await file.arrayBuffer());
    const text = (at: number) =>
      String.fromCharCode(...[0, 1, 2, 3].map((index) => bytes.getUint8(at + index)));
    expect([text(0), text(8), text(12), text(36)]).toEqual(['RIFF', 'WAVE', 'fmt ', 'data']);
    expect(bytes.byteLength).toBe(44 + 5 * 2);
    expect(bytes.getUint32(4, true)).toBe(36 + 10); // file length after this field
    expect(bytes.getUint16(22, true)).toBe(1); // channels
    expect(bytes.getUint32(24, true)).toBe(16_000); // samples a second
    expect(bytes.getUint16(34, true)).toBe(16); // bits a sample
    expect(bytes.getUint32(40, true)).toBe(10); // bytes of sound
    // Silence, the loudest values either way, a value past the loudest (held at the top), and a half.
    expect([0, 1, 2, 3, 4].map((index) => bytes.getInt16(44 + index * 2, true))).toEqual([
      0, 32767, -32768, 32767, 16383,
    ]);
  });

  it('where the browser cannot convert a recording, it is sent as it is', async () => {
    // Node has no sound interface, like a browser without one.
    const recording = new Blob([new Uint8Array(900)], { type: 'audio/webm' });
    expect(await asWav(recording)).toBe(recording);
  });

  it('says in words why the microphone could not be used', () => {
    expect(microphoneProblem('NotAllowedError')).toMatch(/microphone is blocked/);
    expect(microphoneProblem('NotFoundError')).toMatch(/No microphone/);
    expect(microphoneProblem('SomethingNew')).toMatch(/type instead/);
  });

  it('offers no microphone where the browser cannot record', () => {
    expect(recordingType()).toBeNull();
  });
});
