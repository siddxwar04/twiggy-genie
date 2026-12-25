import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  orderRulePath,
  orderRuleRemoved,
  replyAnnouncement,
  replyText,
  rupees,
  stepText,
} from '../web/src/lib/format.ts';
import { guestCredentials } from '../web/src/lib/guest.ts';
import {
  createNewsFilter,
  followOrder,
  OPEN_LIMIT_MS,
  orderUpdateText,
  retryDelayMs,
  stagesSince,
  takeOrderEvents,
} from '../web/src/lib/order-stream.ts';
import { alternativeLabel, withResults } from '../web/src/lib/results.ts';
import { takeEvents } from '../web/src/lib/sse.ts';
import type { Cart, Order, Profile, Review } from '../web/src/lib/types.ts';
import {
  INITIAL_ORDER_STATE,
  isActive,
  isOlderNews,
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

  it('does not let an answer that was asked for before a cancel show the order as active again', () => {
    // "Track" asked for the order, the person cancelled, and then the older answer arrived.
    let state = orderReducer(INITIAL_ORDER_STATE, {
      type: 'order-placed',
      order: { ...placed, status: 'PREPARING' },
    });
    state = orderReducer(state, {
      type: 'order-updated',
      order: { ...placed, status: 'CANCELLED', can_cancel: false },
    });
    state = orderReducer(state, {
      type: 'order-shown',
      order: { ...placed, status: 'PREPARING', can_cancel: true },
    });
    expect(state.order?.status).toBe('CANCELLED');
    expect(state.order?.can_cancel).toBe(false);
  });

  it('does not take an order back a stage when an older answer arrives after a newer one', () => {
    let state = orderReducer(INITIAL_ORDER_STATE, { type: 'order-placed', order: placed });
    state = orderReducer(state, { type: 'order-updated', order: { ...placed, status: 'OUT_FOR_DELIVERY' } });
    state = orderReducer(state, { type: 'order-updated', order: { ...placed, status: 'PREPARING' } });
    expect(state.order?.status).toBe('OUT_FOR_DELIVERY');
    state = orderReducer(state, { type: 'order-shown', order: { ...placed, status: 'ACCEPTED' } });
    expect(state.order?.status).toBe('OUT_FOR_DELIVERY');
    // Forward still works, and so does looking at a different order.
    state = orderReducer(state, { type: 'order-updated', order: { ...placed, status: 'DELIVERED' } });
    expect(state.order?.status).toBe('DELIVERED');
    state = orderReducer(state, {
      type: 'order-shown',
      order: { ...placed, order_id: 'ord_9', status: 'PLACED' },
    });
    expect(state.order?.order_id).toBe('ord_9');
    expect(isOlderNews(null, placed)).toBe(false);
  });

  it('keeps "another restaurant" on a row while the cart is unchanged, and drops it once the cart changes', () => {
    let state = orderReducer(INITIAL_ORDER_STATE, { type: 'cart', cart: cart(4, [line]) });
    state = orderReducer(state, {
      type: 'line-failed',
      dishId: 'D0200',
      message: 'Your order has dishes from another restaurant.',
      code: 'CART_RESTAURANT_MISMATCH',
    });
    state = orderReducer(state, {
      type: 'line-failed',
      dishId: 'D0300',
      message: 'Could not reach the server.',
    });
    // The next message's first event is the same cart again.
    state = orderReducer(state, { type: 'cart', cart: cart(4, [line]) });
    expect(state.lineErrorCodes).toEqual({ D0200: 'CART_RESTAURANT_MISMATCH' });
    expect(Object.keys(state.lineErrors)).toEqual(['D0200']);

    state = orderReducer(state, { type: 'cart', cart: cart(5, [{ ...line, quantity: 2, line_total: 180 }]) });
    expect(state.lineErrors).toEqual({});
    expect(state.lineErrorCodes).toEqual({});
  });

  it('does not mark a row as "another restaurant" when the order is empty', () => {
    let state = orderReducer(INITIAL_ORDER_STATE, { type: 'cart', cart: cart(6, []) });
    state = orderReducer(state, {
      type: 'line-failed',
      dishId: 'D0200',
      message: 'Your order has dishes from another restaurant.',
      code: 'CART_RESTAURANT_MISMATCH',
    });
    expect(state.lineErrors).toEqual({});
    expect(state.lineErrorCodes).toEqual({});
  });

  it('takes an old error away once a later action has worked', () => {
    let state = orderReducer(INITIAL_ORDER_STATE, {
      type: 'action-failed',
      message: 'Something went wrong on the server.',
    });
    expect(state.actionError).toBe('Something went wrong on the server.');
    state = orderReducer(state, { type: 'action-cleared' });
    expect(state.actionError).toBeNull();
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
    expect(orderRuleRemoved({ kind: 'limit' })).toBe('Spending limit removed for this order.');
    expect(orderRuleRemoved({ kind: 'diet' })).toBe(
      "Diet for this order removed. Your profile's diet applies.",
    );
    expect(orderRuleRemoved({ kind: 'allergen', allergen: 'tree_nut' })).toBe(
      'No longer avoiding tree nut for this order.',
    );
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

describe('following an order on the live stream', () => {
  const view = (status: Order['status'], reached: Order['status'][]): Order => ({
    order_id: 'ord_1',
    status,
    total: 90,
    // One minute apart from 1:00 pm Indian time, so each stage has its own time.
    timeline: reached.map((stage, index) => ({
      status: stage,
      at: new Date(Date.UTC(2026, 11, 25, 7, 30 + index)).toISOString(),
    })),
  });
  const statusEvent = (id: string, order: Order) =>
    `id: ${id}\nevent: status\ndata: ${JSON.stringify({ id, order })}\n\n`;

  it('reads a status event into its id and the order, across pieces of any size', () => {
    const placed = view('PLACED', ['PLACED']);
    const text = `: waiting\n\n${statusEvent('PLACED:27', placed)}`;
    const first = takeOrderEvents(text.slice(0, 40));
    expect(first.events).toEqual([]);
    const second = takeOrderEvents(first.rest + text.slice(40));
    expect(second.events).toEqual([{ type: 'status', id: 'PLACED:27', order: placed }]);
    expect(second.rest).toBe('');
  });

  it('reads the server’s reason when it ends the stream, and leaves out what it does not know', () => {
    const { events } = takeOrderEvents(
      'event: error\ndata: {"code":"UNAUTHENTICATED","message":"A valid bearer token is required."}\n\n' +
        'event: status\ndata: {"order":{"order_id":"ord_1","status":"PLACED"}}\n\n' +
        'event: status\ndata: {"id":"x","order":{"status":"PLACED"}}\n\n' +
        'event: surprise\ndata: {"id":"y"}\n\n',
    );
    // A status without an id, an order without its own id, and an unknown kind are not applied.
    expect(events).toEqual([{ type: 'error', code: 'UNAUTHENTICATED' }]);
  });

  it('applies each id once: the first event after a reconnect is usually a repeat', () => {
    const isNews = createNewsFilter();
    expect(['PLACED:27', 'ACCEPTED:27', 'ACCEPTED:27', 'ACCEPTED:26', 'PLACED:27'].map(isNews)).toEqual([
      true,
      true,
      false,
      true,
      false,
    ]);
    // Another order starts with nothing applied.
    expect(createNewsFilter()('PLACED:27')).toBe(true);
  });

  it('tries again after 1 s, 2 s and 5 s, then every 10 s', () => {
    expect([0, 1, 2, 3, 4, 50].map(retryDelayMs)).toEqual([1000, 2000, 5000, 10_000, 10_000, 10_000]);
  });

  it('finds the stages reached since the last view, oldest first', () => {
    const placed = view('PLACED', ['PLACED']);
    const accepted = view('ACCEPTED', ['PLACED', 'ACCEPTED']);
    const onTheWay = view('OUT_FOR_DELIVERY', ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY']);
    expect(stagesSince(placed, accepted).map((stage) => stage.status)).toEqual(['ACCEPTED']);
    // Two stages passed while the connection was down: both are told, in order.
    expect(stagesSince(accepted, onTheWay).map((stage) => stage.status)).toEqual([
      'PREPARING',
      'OUT_FOR_DELIVERY',
    ]);
    expect(stagesSince(accepted, view('CANCELLED', ['PLACED', 'ACCEPTED', 'CANCELLED']))).toHaveLength(1);
  });

  it('has no news for the first sight of an order, an unchanged one, or a different one', () => {
    const accepted = view('ACCEPTED', ['PLACED', 'ACCEPTED']);
    // On page load the order arrives with stages already reached: none of them is announced.
    expect(stagesSince(null, accepted)).toEqual([]);
    expect(stagesSince(accepted, accepted)).toEqual([]);
    expect(stagesSince(accepted, null)).toEqual([]);
    expect(
      stagesSince(accepted, { ...view('PREPARING', ['PLACED', 'PREPARING']), order_id: 'ord_2' }),
    ).toEqual([]);
    // An older answer that arrives late brings nothing new.
    expect(stagesSince(accepted, view('PLACED', ['PLACED']))).toEqual([]);
  });

  it('words the conversation line from the server’s status and time, in Indian time', () => {
    const accepted = view('ACCEPTED', ['PLACED', 'ACCEPTED']);
    const [stage] = stagesSince(view('PLACED', ['PLACED']), accepted);
    if (!stage) throw new Error('expected one new stage');
    expect(orderUpdateText(stage)).toBe('Order update · Accepted by the restaurant · 1:01 pm');
    expect(orderUpdateText({ status: 'CANCELLED', at: '2026-12-25T07:35:00.000Z' })).toBe(
      'Order update · Cancelled · 1:05 pm',
    );
  });
});

describe('keeping the live order stream up', () => {
  // Only the timers are replaced, so ten seconds of waiting pass at once; promises run as usual.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const order = (status: Order['status']): Order => ({ order_id: 'ord_1', status, total: 90 });
  const statusEvent = (id: string, status: Order['status']) =>
    `id: ${id}\nevent: status\ndata: ${JSON.stringify({ id, order: order(status) })}\n\n`;

  /**
   * A stand-in for the server, followed from the moment it is made. Every call to `open` is
   * recorded with its time; `answer` decides what a call gets: a stream the test writes to,
   * a status code, or no answer at all.
   */
  function standIn(answer: 'stream' | 'unreachable' | number = 'stream') {
    const started = Date.now();
    const openedAt: number[] = [];
    let write: (text: string) => void = () => undefined;
    let end: () => void = () => undefined;

    const open = async (signal: AbortSignal): Promise<Response> => {
      openedAt.push(Date.now() - started);
      if (answer === 'unreachable') throw new TypeError('fetch failed');
      if (answer !== 'stream') return new Response('{}', { status: answer });
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          write = (text) => controller.enqueue(encoder.encode(text));
          end = () => controller.close();
          // Like a real request: giving it up breaks the read that is waiting.
          signal.addEventListener('abort', () => controller.error(new Error('given up')));
        },
      });
      return new Response(body, { status: 200 });
    };

    const applied: string[] = [];
    const behind: boolean[] = [];
    const asked: number[] = [];
    const follower = followOrder({
      open,
      onOrder: (news) => applied.push(news.status),
      onBehind: (isBehind) => behind.push(isBehind),
      ask: () => asked.push(Date.now() - started),
    });
    return {
      follower,
      openedAt,
      applied,
      behind,
      asked,
      answerWith: (next: typeof answer) => {
        answer = next;
      },
      write: (text: string) => write(text),
      end: () => end(),
      /** Lets `ms` pass, running every timer and promise that comes due. */
      wait: (ms: number) => vi.advanceTimersByTimeAsync(ms),
    };
  }

  it('applies what the stream sends, and after a reconnect only what is new', async () => {
    const server = standIn();
    await server.wait(0);
    server.write(`: waiting\n\n${statusEvent('PLACED:27', 'PLACED')}`);
    await server.wait(0);
    expect(server.applied).toEqual(['PLACED']);

    // The server ends the stream although the order is still on its way.
    server.end();
    await server.wait(999);
    expect(server.openedAt).toEqual([0]);
    await server.wait(1);
    expect(server.openedAt).toEqual([0, 1000]);

    server.write(statusEvent('PLACED:27', 'PLACED') + statusEvent('ACCEPTED:27', 'ACCEPTED'));
    await server.wait(0);
    expect(server.applied).toEqual(['PLACED', 'ACCEPTED']);
    // It was back within ten seconds: the ticket never had to say it was behind.
    expect(server.behind).not.toContain(true);
    expect(server.asked).toEqual([]);
    server.follower.stop();
  });

  it('tries again after 1 s, 2 s, 5 s and then every 10 s; after 10 s down it asks the ordinary way', async () => {
    const server = standIn('unreachable');
    await server.wait(40_000);
    expect(server.openedAt).toEqual([0, 1000, 3000, 8000, 18_000, 28_000, 38_000]);
    // Behind from ten seconds after the first failure, and one ordinary request every ten seconds.
    expect(server.behind).toEqual([true]);
    expect(server.asked).toEqual([10_000, 20_000, 30_000, 40_000]);

    // The stream comes back: the note goes, the ordinary requests stop, the count starts again.
    server.answerWith('stream');
    await server.wait(8000);
    expect(server.openedAt.at(-1)).toBe(48_000);
    server.write(statusEvent('PREPARING:12', 'PREPARING'));
    await server.wait(0);
    expect(server.behind).toEqual([true, false]);
    expect(server.applied).toEqual(['PREPARING']);
    await server.wait(30_000);
    expect(server.asked).toHaveLength(4);

    server.end();
    await server.wait(1000);
    expect(server.openedAt.at(-1)).toBe(48_000 + 30_000 + 1000);
    server.follower.stop();
  });

  it('a stream that ends straight after each first event is reopened with growing waits, not every second', async () => {
    const server = standIn();
    await server.wait(0);
    for (const wait of [1000, 2000, 5000, 10_000]) {
      server.write(statusEvent('PLACED:27', 'PLACED'));
      await server.wait(0);
      server.end();
      const opened = server.openedAt.length;
      await server.wait(wait - 1);
      expect(server.openedAt).toHaveLength(opened);
      await server.wait(1);
      expect(server.openedAt).toHaveLength(opened + 1);
    }
    server.follower.stop();
  });

  it('gives up a request for the stream that gets no answer, and tries again', async () => {
    const started = Date.now();
    const openedAt: number[] = [];
    const follower = followOrder({
      // Never answers; ends only when it is given up.
      open: (signal) => {
        openedAt.push(Date.now() - started);
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('given up')));
        });
      },
      onOrder: () => undefined,
      onBehind: () => undefined,
      ask: () => undefined,
    });
    await vi.advanceTimersByTimeAsync(OPEN_LIMIT_MS - 1);
    expect(openedAt).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1 + 1000);
    expect(openedAt).toEqual([0, OPEN_LIMIT_MS + 1000]);

    // The network is back: the request still waiting is given up and made again at once.
    follower.retryNow();
    await vi.advanceTimersByTimeAsync(1000);
    expect(openedAt).toHaveLength(3);
    follower.stop();
  });

  it('takes the "reconnecting" note down when it stops for good', async () => {
    const server = standIn('unreachable');
    await server.wait(12_000);
    expect(server.behind).toEqual([true]);
    // The order turns out not to be there any more: nothing is being reconnected.
    server.answerWith(404);
    await server.wait(10_000);
    expect(server.behind).toEqual([true, false]);
    const opened = server.openedAt.length;
    await server.wait(60_000);
    expect(server.openedAt).toHaveLength(opened);
  });

  it('a refusal that is not about the person, such as too many open streams, is tried again too', async () => {
    const server = standIn(429);
    await server.wait(3000);
    expect(server.openedAt).toEqual([0, 1000, 3000]);
    server.follower.stop();
  });

  it('connects at once when the browser is back online, and leaves an open connection alone', async () => {
    const server = standIn('unreachable');
    await server.wait(20_000);
    expect(server.openedAt).toEqual([0, 1000, 3000, 8000, 18_000]);

    server.answerWith('stream');
    server.follower.retryNow();
    await server.wait(0);
    expect(server.openedAt.at(-1)).toBe(20_000);
    // The try that was waiting for 28 s is dropped; a second "online" opens nothing more.
    server.follower.retryNow();
    await server.wait(30_000);
    expect(server.openedAt).toHaveLength(6);
    server.follower.stop();
  });

  it('gives up a connection that has gone silent, and opens a new one', async () => {
    const server = standIn();
    await server.wait(0);
    server.write(statusEvent('PLACED:27', 'PLACED'));
    await server.wait(30_000);
    // A keep-alive comment is enough to show the connection is alive.
    server.write(': waiting\n\n');
    await server.wait(39_999);
    expect(server.openedAt).toEqual([0]);
    await server.wait(1 + 1000);
    expect(server.openedAt).toEqual([0, 71_000]);
    server.follower.stop();
  });

  it('stops for good when the order is finished', async () => {
    const server = standIn();
    await server.wait(0);
    server.write(
      statusEvent('OUT_FOR_DELIVERY:1', 'OUT_FOR_DELIVERY') + statusEvent('DELIVERED:0', 'DELIVERED'),
    );
    server.end();
    await server.wait(60_000);
    expect(server.applied).toEqual(['OUT_FOR_DELIVERY', 'DELIVERED']);
    expect(server.openedAt).toEqual([0]);
    server.follower.retryNow();
    await server.wait(60_000);
    expect(server.openedAt).toEqual([0]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops when the token is refused, and makes the one ordinary request that signs the person out', async () => {
    const refusedAtOnce = standIn(401);
    await refusedAtOnce.wait(60_000);
    expect(refusedAtOnce.openedAt).toEqual([0]);
    expect(refusedAtOnce.asked).toEqual([0]);

    // The same when the server says so in the middle of a stream.
    const refusedLater = standIn();
    await refusedLater.wait(0);
    refusedLater.write(statusEvent('PLACED:27', 'PLACED'));
    await refusedLater.wait(5000);
    refusedLater.write('event: error\ndata: {"code":"UNAUTHENTICATED","message":"x","retryable":false}\n\n');
    refusedLater.end();
    await refusedLater.wait(60_000);
    expect(refusedLater.openedAt).toEqual([0]);
    expect(refusedLater.asked).toEqual([5000]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops without asking again when the server has no such order for this person', async () => {
    const server = standIn(404);
    await server.wait(60_000);
    expect(server.openedAt).toEqual([0]);
    expect(server.asked).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves nothing running after stop', async () => {
    const server = standIn('unreachable');
    await server.wait(12_000);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    server.follower.stop();
    expect(vi.getTimerCount()).toBe(0);
    await server.wait(60_000);
    expect(server.openedAt).toEqual([0, 1000, 3000, 8000]);
    expect(server.asked).toEqual([10_000]);
  });
});

describe('what a screen reader is told when a reply ends', () => {
  it('reads the reply, or says that Genie stopped', () => {
    expect(replyAnnouncement('Two dishes fit.', null)).toBe('Genie said: Two dishes fit.');
    expect(replyAnnouncement('', null)).toBe('Genie has stopped.');
  });

  it('says that a reply failed, with the reason, instead of reading half a sentence as the answer', () => {
    expect(replyAnnouncement('I found three dishes that', 'The assistant could not be reached.')).toBe(
      'Genie said: I found three dishes that The reply stopped there. The assistant could not be reached.',
    );
    expect(replyAnnouncement('', 'The assistant could not be reached.')).toBe(
      'Genie could not answer. The assistant could not be reached.',
    );
  });
});

describe('a reply shown while it is written', () => {
  it('is the finished parts, then the part being written, with an empty line between', () => {
    expect(replyText('', '')).toBe('');
    expect(replyText('', 'Two do')).toBe('Two do');
    expect(replyText('Looking.', '')).toBe('Looking.');
    expect(replyText('Looking.', 'Two dosas')).toBe('Looking.\n\nTwo dosas');
  });
});

describe('what Genie remembers, in words', async () => {
  const {
    dayInIndia,
    FORGET_EXPLANATION,
    inferredNote,
    lastOrderLine,
    MAX_FAVOURITE_CUISINES,
    orderedLine,
    SPICE_CHOICES,
    usualRowText,
    welcomeUsual,
    withChoice,
  } = await import('../web/src/lib/memory.ts');
  type Memory = import('../web/src/lib/types.ts').Memory;
  type UsualDish = import('../web/src/lib/types.ts').UsualDish;

  const dosa: UsualDish = {
    dish_id: 'D9001',
    name: 'Test Dosa',
    restaurant_id: 'R900',
    restaurant_name: 'Test Kitchen',
    times_ordered: 3,
    last_ordered_at: '2026-12-23T06:00:00.000Z',
    orderable: true,
    blocked_reasons: [],
  };
  const curry: UsualDish = {
    ...dosa,
    dish_id: 'D9002',
    name: 'Test Curry',
    times_ordered: 5,
    orderable: false,
    blocked_reasons: [{ code: 'DIET_VIOLATION' }],
  };
  const nothing: Memory = {
    memory_enabled: true,
    explicit: { favourite_cuisines: [], spice: null },
    inferred: { based_on_orders: 0, since: null, usual_dishes: [], last_order: null, usual_cuisine: null },
    available_cuisines: ['Chinese', 'North Indian', 'South Indian'],
  };
  const withOrders = (usual: UsualDish[], count = 4): Memory => ({
    ...nothing,
    inferred: { ...nothing.inferred, based_on_orders: count, usual_dishes: usual },
  });

  it('shows the day in Indian time whatever the device is set to', () => {
    expect(dayInIndia('2026-12-23T06:00:00.000Z')).toBe('23 Dec 2026');
    // Half past midnight in India is still the evening before in UTC.
    expect(dayInIndia('2026-12-23T19:00:00.000Z')).toBe('24 Dec 2026');
  });

  it('words a usual dish with how often and when it was ordered', () => {
    expect(orderedLine(dosa)).toBe('ordered 3 times, last on 23 Dec 2026');
    expect(orderedLine({ ...dosa, times_ordered: 1 })).toBe('ordered 1 time, last on 23 Dec 2026');
    expect(usualRowText(dosa)).toBe('Your usual: Test Dosa from Test Kitchen · ordered 3 times');
  });

  it('offers on the welcome screen only a dish the server marks as orderable', () => {
    // The curry was ordered more often, but the profile no longer allows it: it gets no button.
    expect(welcomeUsual(withOrders([curry, dosa]))).toBe(dosa);
    expect(welcomeUsual(withOrders([curry]))).toBeNull();
  });

  it('offers nothing while the memory is loading, empty or switched off', () => {
    expect(welcomeUsual(null)).toBeNull();
    expect(welcomeUsual(nothing)).toBeNull();
    expect(welcomeUsual({ ...withOrders([dosa]), memory_enabled: false })).toBeNull();
  });

  it('words the last order with its quantities, restaurant and day', () => {
    const last = {
      order_id: 'ord_1',
      placed_at: '2026-12-23T06:00:00.000Z',
      restaurant: { id: 'R900', name: 'Test Kitchen' as string | null },
      items: [
        { dish_id: 'D9001', name: 'Test Dosa', quantity: 2 },
        { dish_id: 'D9002', name: 'Test Curry', quantity: 1 },
      ],
    };
    expect(lastOrderLine(last)).toBe('2 × Test Dosa, 1 × Test Curry from Test Kitchen on 23 Dec 2026');
    expect(lastOrderLine({ ...last, restaurant: { id: 'R900', name: null } })).toBe(
      '2 × Test Dosa, 1 × Test Curry on 23 Dec 2026',
    );
  });

  it('says honestly what the part read from orders is based on, or why it is empty', () => {
    expect(inferredNote(nothing)).toBe('Nothing yet: this fills in after your first order.');
    expect(inferredNote(withOrders([dosa]))).toBe(
      'Worked out from 4 orders. Cancelled orders are not counted.',
    );
    expect(inferredNote(withOrders([dosa], 1))).toBe(
      'Worked out from 1 order. Cancelled orders are not counted.',
    );
    const since = '2026-12-20T06:00:00.000Z';
    expect(inferredNote({ ...nothing, inferred: { ...nothing.inferred, since } })).toBe(
      'Nothing since you chose "Forget everything" on 20 Dec 2026: this fills in after your next order.',
    );
    expect(
      inferredNote({ ...withOrders([dosa], 2), inferred: { ...withOrders([dosa], 2).inferred, since } }),
    ).toBe('Worked out from 2 orders placed after 20 Dec 2026. Cancelled orders are not counted.');
    expect(inferredNote({ ...withOrders([dosa]), memory_enabled: false })).toBe(
      'Switched off. Genie is not using your past orders.',
    );
  });

  it('says exactly what forgetting does before the person confirms it', () => {
    expect(FORGET_EXPLANATION).toBe(
      'Clears your saved preferences and stops using orders placed before now. Your order history itself is kept.',
    );
  });

  it('keeps chosen cuisines in the order the server lists them, each once', () => {
    const available = nothing.available_cuisines;
    expect(withChoice([], 'South Indian', true, available)).toEqual(['South Indian']);
    expect(withChoice(['South Indian'], 'Chinese', true, available)).toEqual(['Chinese', 'South Indian']);
    expect(withChoice(['Chinese', 'South Indian'], 'Chinese', false, available)).toEqual(['South Indian']);
    expect(withChoice(['Chinese'], 'Chinese', true, available)).toEqual(['Chinese']);
    expect(MAX_FAVOURITE_CUISINES).toBe(5);
  });

  it('offers the three spice levels the server accepts, and a way to have none', () => {
    expect(SPICE_CHOICES.map((choice) => choice.value)).toEqual([null, 'mild', 'medium', 'hot']);
  });

  it('never promises that a remembered dish is free of an allergen or safe', () => {
    const lines = [
      usualRowText(dosa),
      orderedLine(dosa),
      inferredNote(nothing),
      inferredNote(withOrders([dosa])),
      FORGET_EXPLANATION,
    ];
    for (const line of lines) expect(line).not.toMatch(/-free|\bsafe\b|allergy-safe|healthy/i);
    const page = readFileSync(
      path.join(import.meta.dirname, '..', 'web', 'src', 'components', 'memory-panel.tsx'),
      'utf8',
    );
    expect(page).not.toMatch(/-free\b|\bsafe\b|allergy-safe|healthy/i);
  });
});
