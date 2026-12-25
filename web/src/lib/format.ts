import type { BlockedReason, Diet, OrderStatus, Step } from './types.ts';

// Wording and number formats used on every screen. Allergen wording is fixed here so that
// no screen can say more than the data does: "no listed peanut", never "peanut-free".

const RUPEES = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });
const TIME = new Intl.DateTimeFormat('en-IN', {
  hour: 'numeric',
  minute: '2-digit',
  hour12: true,
  timeZone: 'Asia/Kolkata',
});
const DAY = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });

/** `₹2,118`: the sign, Indian grouping, no decimals. */
export function rupees(amount: number): string {
  return `₹${RUPEES.format(amount)}`;
}

/** `7:42 pm`, always Indian time, whatever the device is set to. */
export function clockTime(iso: string): string {
  return TIME.format(new Date(iso)).toLowerCase();
}

export function dayAndTime(iso: string): string {
  return `${DAY.format(new Date(iso))}, ${clockTime(iso)}`;
}

const ALLERGEN_NAMES: Record<string, string> = { tree_nut: 'tree nut' };

export function allergenName(allergen: string): string {
  return ALLERGEN_NAMES[allergen] ?? allergen.replaceAll('_', ' ');
}

const list = (allergens: string[]) => allergens.map(allergenName).join(', ');

/** One thing said for this order in chat that the person can take back, by name. */
export type OrderRule = { kind: 'limit' } | { kind: 'diet' } | { kind: 'allergen'; allergen: string };

/** Where the server takes that one rule back. Each rule has its own address: none removes two. */
export function orderRulePath(rule: OrderRule): string {
  return rule.kind === 'allergen' ? `allergens/${encodeURIComponent(rule.allergen)}` : rule.kind;
}

/**
 * What a screen reader is told when a reply ends. A reply that failed says so: the notice on
 * screen is not read out by itself, and half a sentence alone would sound like the answer.
 */
export function replyAnnouncement(said: string, problem: string | null): string {
  if (problem === null) return said === '' ? 'Genie has stopped.' : `Genie said: ${said}`;
  return said === ''
    ? `Genie could not answer. ${problem}`
    : `Genie said: ${said} The reply stopped there. ${problem}`;
}

/** What is announced once the server has taken that rule back. */
export function orderRuleRemoved(rule: OrderRule): string {
  if (rule.kind === 'limit') return 'Spending limit removed for this order.';
  if (rule.kind === 'diet') return "Diet for this order removed. Your profile's diet applies.";
  return `No longer avoiding ${allergenName(rule.allergen)} for this order.`;
}

/**
 * The allergen line of a dish. `avoided` is what the person avoids. The line states what the
 * restaurant lists and nothing more.
 */
export function allergenLine(listed: string[], avoided: string[]): { text: string; conflict: boolean } {
  const conflicts = listed.filter((allergen) => avoided.includes(allergen));
  if (conflicts.length > 0) {
    return { text: `Lists ${list(conflicts)} — on your allergen list`, conflict: true };
  }
  if (avoided.length === 0) {
    return { text: listed.length === 0 ? 'No listed allergens' : `Lists ${list(listed)}`, conflict: false };
  }
  const clear = avoided.map((allergen) => `No listed ${allergenName(allergen)}`).join(' · ');
  return { text: listed.length === 0 ? clear : `${clear} · lists ${list(listed)}`, conflict: false };
}

export const ALLERGEN_NOTE =
  'Allergen information is what the restaurant lists, for seven allergens only. It cannot rule out cross-contact.';

export const DIET_LABEL: Record<Diet, string> = {
  veg: 'Vegetarian',
  jain: 'Jain',
  eggetarian: 'Eggetarian',
  nonveg: 'Non-vegetarian',
};

/**
 * The diet as a rule for an order. A non-vegetarian profile limits nothing, and saying
 * "non-vegetarian dishes only" of it would be wrong: it may order any dish.
 */
export const DIET_RULE: Record<Diet, string> = {
  veg: 'Vegetarian dishes only',
  jain: 'Jain-friendly vegetarian dishes only',
  eggetarian: 'Vegetarian and egg dishes only',
  nonveg: 'No diet limit: any dish',
};

export const DIET_SHORT: Record<Diet, string> = {
  veg: 'Veg',
  jain: 'Jain',
  eggetarian: 'Egg + veg',
  nonveg: 'Non-veg',
};

/** The dataset's price band, 1 (cheapest) to 4, in words. */
export function priceBand(band: number): string {
  return `price band ${band} of 4`;
}

export function spiceText(level: number): string {
  return level <= 0 ? 'Not spicy' : `Spice ${level}/5`;
}

/** Why a dish has no Add button, in the person's terms. */
export function blockedText(reason: BlockedReason, diet: Diet): string {
  switch (reason.code) {
    case 'DIET_VIOLATION':
      return `Not ${DIET_LABEL[diet].toLowerCase()} — outside your profile`;
    case 'ALLERGEN_VIOLATION':
      return `Lists ${list(reason.allergens ?? [])} — on your allergen list`;
    case 'RESTAURANT_CLOSED':
      return 'Restaurant closed — not taking orders';
    case 'OUTSIDE_DELIVERY_CITY':
      return 'Not in your city';
    case 'OVER_BUDGET':
      return 'Above the limit set for this order';
    default:
      return 'Not available for this order';
  }
}

export const STATUS_LABEL: Record<OrderStatus, string> = {
  PLACED: 'Order placed',
  ACCEPTED: 'Accepted by the restaurant',
  PREPARING: 'Being prepared',
  OUT_FOR_DELIVERY: 'Out for delivery',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
};

/** The one line a phone shows for an order behind the bar: where it stands, and what opening it is for. */
export function orderBarLine(status: OrderStatus): { text: string; hint: string } {
  // A finished order is not "placed" any more and there is nothing left to track.
  if (status === 'CANCELLED') return { text: 'Order cancelled', hint: 'View' };
  if (status === 'DELIVERED') return { text: 'Order delivered', hint: 'View' };
  if (status === 'PLACED') return { text: STATUS_LABEL.PLACED, hint: 'Track' };
  return { text: `Order placed · ${STATUS_LABEL[status]}`, hint: 'Track' };
}

const RUNNING: Record<string, string> = {
  search_restaurants: 'Searching restaurants…',
  get_menu: 'Reading the menu…',
  add_to_cart: 'Updating your order…',
  view_cart: 'Checking your order…',
  preview_order: 'Preparing your order for review…',
  place_order: 'Placing your order…',
  track_order: 'Checking on your order…',
};

const FINISHED: Record<string, string> = {
  search_restaurants: 'Searched restaurants',
  get_menu: 'Read the menu',
  add_to_cart: 'Updated your order',
  view_cart: 'Checked your order',
  preview_order: 'Prepared the review',
  place_order: 'Placed the order',
  track_order: 'Checked order status',
};

const REFUSED: Record<string, string> = {
  search_restaurants: 'Search refused',
  get_menu: 'Menu not read',
  add_to_cart: 'Order not changed',
  view_cart: 'Order not checked',
  preview_order: 'Review not prepared',
  place_order: 'Order not placed',
  track_order: 'Status not checked',
};

/** What the activity line says for one step: while it runs, when it worked, and when the server refused it. */
export function stepText(step: Step): string {
  if (step.state === 'running') return RUNNING[step.name] ?? 'Working…';
  if (step.state === 'refused') return REFUSED[step.name] ?? 'Step refused';
  return FINISHED[step.name] ?? 'Finished a step';
}

/** The inputs of a step as `key=value` pairs for the details view. */
export function stepInputs(step: Step): string {
  return Object.entries(step.arguments)
    .map(([key, value]) => `${key}=${Array.isArray(value) ? value.join(',') : String(value)}`)
    .join(' ');
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * The words of a reply on screen: the parts that are finished, then the part still being
 * written. Parts are separated by an empty line.
 */
export function replyText(finished: string, writing: string): string {
  if (finished === '') return writing;
  return writing === '' ? finished : `${finished}\n\n${writing}`;
}
