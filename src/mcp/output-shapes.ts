import * as z from 'zod';

import { ORDER_STATUSES } from '../policy/lifecycle.ts';
import { ALLERGENS, DIETS, VEG_TYPES } from '../policy/vocabulary.ts';

// What the tools return, written once. Each tool publishes one of these in `tools/list` as
// its `outputSchema`, so a client can read the fields of a result without calling the tool.
//
// The shapes describe; they do not restrict. Client SDKs check every successful result
// against the published schema and throw when it does not fit, so one field too strict here
// would turn a real order into a client-side error. Therefore every object is open (unknown
// fields are allowed), nothing but `ok` is required, and codes that grow over time (errors,
// warnings, reasons) are plain strings. That the shapes match what the services really
// return is proved by tests/mcp-output-schemas.test.ts, not enforced at run time.

/** An object whose listed fields are typed when present; other fields are allowed. */
const open = <Shape extends z.ZodRawShape>(shape: Shape) => z.looseObject(shape).partial();

const rupees = (meaning: string) => z.number().int().describe(`${meaning}, in whole rupees (INR).`);
const utcTime = (meaning: string) => z.string().describe(`${meaning}. ISO 8601, UTC.`);
const etaMinutes = (meaning: string) => z.number().int().describe(`${meaning}, in minutes. An estimate.`);

const dietText = `One of: ${DIETS.join(', ')}.`;
const allergenText = `Names from: ${ALLERGENS.join(', ')}.`;
const freeFields = z.looseObject({});

// ----- the envelope every result has -----

const warning = open({
  code: z.string().describe('A stable code, for example OVER_PROFILE_BUDGET or NO_MATCHES.'),
  message: z.string(),
  details: freeFields,
});

const profile = open({
  diet: z.string().describe(dietText),
  allergens: z.array(z.string()).describe(`Allergens the profile avoids. ${allergenText}`),
  city: z.string().nullable(),
  budget: z
    .number()
    .int()
    .nullable()
    .describe('In whole rupees (INR). An order above it needs a second confirmation. null: no budget.'),
});

const error = open({
  code: z.string().describe('A stable code, for example NOT_FOUND, DIET_VIOLATION or CONFIRMATION_STALE.'),
  message: z.string(),
  retryable: z.boolean().describe('true when the same call may succeed later.'),
  details: freeFields.describe('Facts about the refusal: ids, limits, the arguments at fault.'),
  next_step: z.string().nullable().describe('What the caller should do next.'),
});

const envelope = {
  warnings: z.array(warning).describe('Things the caller should know. A warning never blocks a call.'),
  profile: profile.describe('The profile of the bearer token; its diet and allergens are always enforced.'),
  ignored_arguments: z
    .array(z.string())
    .describe('Names of arguments that were sent but not read. Absent when every argument was read.'),
  error: error.describe('Present only when "ok" is false; the result then has isError true.'),
};

/**
 * The result of one tool: the envelope plus the fields that tool returns on success. A
 * result is a success or a refusal, so only `ok` is promised; it says which of the two it is.
 */
function toolOutput<Shape extends z.ZodRawShape>(fields: Shape) {
  return z.looseObject({
    ok: z.boolean().describe('true: the fields of a success are present. false: "error" says why.'),
    ...open({ ...fields, ...envelope }).shape,
  });
}

// ----- pieces shared by several tools -----

const constraintsApplied = open({
  diet: z.string().describe(dietText),
  exclude_allergens: z.array(z.string()).describe(allergenText),
  max_total: rupees('The limit stated for this order').nullable(),
}).describe('The limits this call was answered under: the profile, the cart and the arguments together.');

const dishFields = {
  id: z.string().describe('The dish id, for example D0001.'),
  restaurant_id: z.string(),
  name: z.string(),
  price: rupees('The price of one'),
  veg_type: z.string().describe(`One of: ${VEG_TYPES.join(', ')}.`),
  jain_friendly: z.boolean(),
  spice_level: z.number().int().describe('0 (mild) to 5 (hottest).'),
  listed_allergens: z
    .array(z.string())
    .describe(`What the catalogue lists, not a guarantee of absence. ${allergenText}`),
  allergens: z.array(z.string()).describe('The same list as "listed_allergens".'),
  eta_minutes: etaMinutes('Estimated delivery time of this dish'),
};

const restaurantFields = {
  id: z.string().describe('The restaurant id, for example R001.'),
  name: z.string(),
  city: z.string(),
  cuisine: z.string(),
  rating: z.number().describe('0 to 5.'),
  price_band: z.number().int().describe('1 (cheapest) to 4.'),
  is_open: z.boolean().describe('false: the restaurant takes no orders.'),
};

const lineItem = open({
  dish_id: z.string(),
  name: z.string(),
  unit_price: rupees('The price of one'),
  quantity: z.number().int(),
  line_total: rupees('unit_price times quantity'),
  listed_allergens: z
    .array(z.string())
    .describe(
      'Cart lines only: the allergens the dish declares. An empty list means none is listed, not that none is present.',
    ),
});

const removedItems = z
  .array(
    open({
      dish_id: z.string(),
      name: z.string(),
      quantity: z.number().int(),
      reasons: z.array(z.string()).describe('Codes, for example DIET_VIOLATION or ALLERGEN_VIOLATION.'),
    }),
  )
  .describe(
    'Dishes taken out of the cart because a constraint was tightened in this call. Absent when there are none.',
  );

const orderStatus = z.enum(ORDER_STATUSES);

// ----- search_restaurants -----

const restaurantRow = open({
  ...restaurantFields,
  eta_minutes: etaMinutes('The quickest of the matching dishes'),
  matching_dish_count: z.number().int(),
  matching_dishes: z.array(open(dishFields)).describe('Up to 3 matching dishes, cheapest first.'),
});

export const searchOutput = toolOutput({
  restaurants: z
    .array(restaurantRow)
    .describe('Restaurants with at least one dish the caller may order that fits the filters. Best first.'),
  total_count: z.number().int().describe('How many restaurants matched, before "limit" was applied.'),
  city: z.string().nullable().describe('The city that was searched.'),
  constraints_applied: constraintsApplied,
  eta_basis: z.string().describe('How the delivery estimates were worked out.'),
  ignored_query_words: z
    .array(z.string())
    .describe('Words of "query" that were not searched for. Absent when all were.'),
  unmatched_query_words: z
    .array(z.string())
    .describe('Only when nothing matched: words of "query" found nowhere in the searched city.'),
  reasons: z
    .array(open({ code: z.string(), dishes: z.number().int().describe('How many dishes it removed.') }))
    .describe('Only when nothing matched: why, the reason that removed the most dishes first.'),
  alternatives: z
    .array(
      open({
        relaxed: z.string().describe('What was set aside to find these, for example filters or cuisine.'),
        note: z.string(),
        restaurants: z.array(restaurantRow),
      }),
    )
    .describe(
      'Only when nothing matched: options the caller may order, each labelled. Nothing is chosen for you.',
    ),
  suggestions: z
    .array(open({ id: z.string(), name: z.string(), city: z.string(), is_open: z.boolean() }))
    .describe('Only when nothing matched: restaurants whose name shares a word with "query".'),
  available_cuisines: z
    .array(z.string())
    .describe('Only when nothing matched: the cuisines of the searched city.'),
});

// ----- get_menu -----

const menuDish = open({
  ...dishFields,
  rating: z.number().describe('0 to 5.'),
  prep_minutes: z.number().int(),
  orderable: z.boolean().describe('true: this caller may add the dish to the cart.'),
  blocked_reasons: z
    .array(open({ code: z.string().describe('For example DIET_VIOLATION or RESTAURANT_CLOSED.') }))
    .describe('Why the dish is not orderable. Empty when it is.'),
});

export const menuOutput = toolOutput({
  restaurant: open({
    ...restaurantFields,
    open_hours: z.string(),
    accepting_orders: z.boolean().describe('true: this caller can order from this restaurant now.'),
  }),
  dishes: z.array(menuDish).describe('Every dish of the restaurant, orderable or not.'),
  dish_count: z.number().int(),
  orderable_count: z.number().int(),
  constraints_applied: constraintsApplied,
  eta_basis: z.string().describe('How the delivery estimates were worked out.'),
});

// ----- add_to_cart, view_cart -----

export const cartOutput = toolOutput({
  restaurant: open({ id: z.string(), name: z.string(), city: z.string(), is_open: z.boolean() })
    .nullable()
    .describe('The one restaurant of the cart. null while the cart is empty.'),
  items: z.array(lineItem),
  total: rupees('The sum of the lines, computed by the server'),
  currency: z.string().describe('Always INR.'),
  cart_version: z
    .number()
    .int()
    .describe('Rises on every change. A confirmation is valid for one version only.'),
  constraints: open({
    diet: z.string().nullable().describe(`A stricter diet stated for this order. ${dietText}`),
    exclude_allergens: z.array(z.string()).describe(`Stated for this order. ${allergenText}`),
    max_total: rupees('The limit stated for this order').nullable(),
  }).describe('What was stated for this order on top of the profile. Tools can only tighten it.'),
  within_profile_budget: z.boolean(),
  within_stated_limit: z.boolean(),
  removed_items: removedItems,
});

// ----- preview_order -----

export const previewOutput = toolOutput({
  confirmation_id: z.string().describe('Pass it to place_order. Valid only for this exact cart.'),
  expires_at: utcTime('When the confirmation stops working'),
  restaurant: open({ id: z.string(), name: z.string(), city: z.string() }),
  items: z.array(lineItem),
  total: rupees('What the order will cost, computed by the server'),
  currency: z.string().describe('Always INR.'),
  eta_minutes: etaMinutes('Estimated delivery time of the whole order'),
  eta_basis: z.string().describe('How the delivery estimate was worked out.'),
  cart_version: z.number().int().describe('The cart version this confirmation is tied to.'),
  checks: open({
    diet: z.string().describe(dietText),
    diet_ok: z.boolean(),
    avoided_allergens: z.array(z.string()).describe(allergenText),
    no_listed_allergen_conflict: z
      .boolean()
      .describe('No dish lists an avoided allergen. Not a guarantee about how the food is prepared.'),
    restaurant_open: z.boolean(),
    stated_limit: rupees('The limit stated for this order').nullable(),
    within_stated_limit: z.boolean(),
    profile_budget: rupees('The budget of the profile').nullable(),
    within_profile_budget: z.boolean(),
  }).describe('What was checked for this cart, and against which limits.'),
  requires_second_confirmation: z
    .boolean()
    .describe('true: place_order will answer SECOND_CONFIRMATION_REQUIRED the first time.'),
  second_confirmation_reasons: z
    .array(z.string())
    .describe('Codes, for example OVER_PROFILE_BUDGET or ABOVE_2000. Empty when one confirmation is enough.'),
  removed_items: removedItems,
});

// ----- place_order, track_order, cancel_order -----

export const orderOutput = toolOutput({
  order_id: z.string(),
  status: orderStatus,
  total: rupees('What the order cost, as placed'),
  currency: z.string().describe('Always INR.'),
  restaurant: open({ id: z.string(), name: z.string().nullable() }),
  items: z.array(lineItem).describe('Names and prices as they were when the order was placed.'),
  placed_at: utcTime('When the order was placed'),
  estimated_delivery_at: utcTime('When the order is expected to arrive'),
  eta_minutes: etaMinutes('Time still to go; 0 once the order is delivered or cancelled'),
  timeline: z
    .array(open({ status: orderStatus, at: utcTime('When the stage was reached') }))
    .describe('The stages reached so far, oldest first.'),
  can_cancel: z.boolean().describe('true while the order has not left the restaurant.'),
  cancelled_at: utcTime('When the order was cancelled; absent unless it was'),
  channel: z.string().describe('How the order was placed, for example mcp.'),
});
