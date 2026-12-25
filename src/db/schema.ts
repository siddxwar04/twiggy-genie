import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

import {
  ALLERGENS,
  type Allergen,
  CITIES,
  type City,
  DIETS,
  type Diet,
  TOKEN_KINDS,
  type TokenKind,
  VEG_TYPES,
  type VegType,
} from '../policy/vocabulary.ts';

// The lists are code constants, never user input, so inlining them into CHECK constraints is safe.
const sqlList = (values: readonly string[]) => sql.raw(values.map((value) => `'${value}'`).join(', '));
const emptyTextArray = sql`'{}'::text[]`;

// ----------------------------------------------------------------------- catalogue
// Loaded from the dataset by the seed and read-only afterwards. Ids are the dataset's own.

export const restaurants = pgTable(
  'restaurants',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    city: text('city').$type<City>().notNull(),
    cuisine: text('cuisine').notNull(),
    // Untrusted free text from the dataset. Stored for completeness; no query that feeds
    // a tool result or a prompt selects it.
    description: text('description').notNull(),
    lat: doublePrecision('lat').notNull(),
    lng: doublePrecision('lng').notNull(),
    rating: doublePrecision('rating').notNull(),
    // Informational only: whether a restaurant takes orders is `is_open`, not the clock.
    openHours: text('open_hours').notNull(),
    isOpen: boolean('is_open').notNull(),
    priceBand: integer('price_band').notNull(),
  },
  (table) => [
    check('restaurants_id_check', sql`${table.id} ~ '^R[0-9]{3}$'`),
    check('restaurants_city_check', sql`${table.city} in (${sqlList(CITIES)})`),
    check('restaurants_lat_check', sql`${table.lat} between -90 and 90`),
    check('restaurants_lng_check', sql`${table.lng} between -180 and 180`),
    check('restaurants_rating_check', sql`${table.rating} between 0 and 5`),
    check('restaurants_price_band_check', sql`${table.priceBand} between 1 and 4`),
    index('restaurants_city_index').on(table.city),
  ],
);

export const dishes = pgTable(
  'dishes',
  {
    id: text('id').primaryKey(),
    restaurantId: text('restaurant_id')
      .notNull()
      .references(() => restaurants.id),
    name: text('name').notNull(),
    vegType: text('veg_type').$type<VegType>().notNull(),
    jainFriendly: boolean('jain_friendly').notNull(),
    spiceLevel: integer('spice_level').notNull(),
    allergens: text('allergens').array().$type<Allergen[]>().notNull().default(emptyTextArray),
    // Whole rupees. Every total is computed from this column, never from a request.
    price: integer('price').notNull(),
    prepMinutes: integer('prep_minutes').notNull(),
    rating: doublePrecision('rating').notNull(),
  },
  (table) => [
    check('dishes_id_check', sql`${table.id} ~ '^D[0-9]{4}$'`),
    check('dishes_veg_type_check', sql`${table.vegType} in (${sqlList(VEG_TYPES)})`),
    check('dishes_spice_level_check', sql`${table.spiceLevel} between 0 and 5`),
    check('dishes_allergens_check', sql`${table.allergens} <@ array[${sqlList(ALLERGENS)}]::text[]`),
    check('dishes_price_check', sql`${table.price} > 0`),
    check('dishes_prep_minutes_check', sql`${table.prepMinutes} > 0`),
    check('dishes_rating_check', sql`${table.rating} between 0 and 5`),
    // A dish marked Jain-friendly that is not vegetarian would be a data error.
    check('dishes_jain_is_veg_check', sql`not ${table.jainFriendly} or ${table.vegType} = 'veg'`),
    index('dishes_restaurant_index').on(table.restaurantId),
  ],
);

// --------------------------------------------------------------- users, tokens, carts

export const users = pgTable(
  'users',
  {
    id: text('id').primaryKey(),
    kind: text('kind').$type<TokenKind>().notNull(),
    email: text('email').unique(),
    passwordHash: text('password_hash'),
    address: text('address'),
    city: text('city').$type<City>(),
    // Where deliveries go, for the travel part of an estimate. Optional, and rounded to three
    // decimal places before it is stored (see roundDeliveryPoint in src/policy/eta.ts).
    deliveryLat: doublePrecision('delivery_lat'),
    deliveryLng: doublePrecision('delivery_lng'),
    diet: text('diet').$type<Diet>().notNull(),
    allergens: text('allergens').array().$type<Allergen[]>().notNull().default(emptyTextArray),
    // Allergens the user named that the catalogue does not track; they block ordering.
    unknownAllergens: text('unknown_allergens').array().notNull().default(emptyTextArray),
    budget: integer('budget'),
    profileNotes: text('profile_notes'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('users_kind_check', sql`${table.kind} in (${sqlList(TOKEN_KINDS)})`),
    check('users_city_check', sql`${table.city} is null or ${table.city} in (${sqlList(CITIES)})`),
    check('users_diet_check', sql`${table.diet} in (${sqlList(DIETS)})`),
    check('users_allergens_check', sql`${table.allergens} <@ array[${sqlList(ALLERGENS)}]::text[]`),
    check('users_budget_check', sql`${table.budget} is null or ${table.budget} > 0`),
    // A point is two numbers or nothing: half a point could not be used for anything.
    check(
      'users_delivery_point_check',
      sql`(${table.deliveryLat} is null) = (${table.deliveryLng} is null) and (${table.deliveryLat} is null or (${table.deliveryLat} between -90 and 90 and ${table.deliveryLng} between -180 and 180))`,
    ),
  ],
);

export const authTokens = pgTable(
  'auth_tokens',
  {
    // SHA-256 of the token. The token itself is shown once to its owner and never stored.
    tokenHash: text('token_hash').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<TokenKind>().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [check('auth_tokens_kind_check', sql`${table.kind} in (${sqlList(TOKEN_KINDS)})`)],
);

export const carts = pgTable(
  'carts',
  {
    id: text('id').primaryKey(),
    // One cart per user, enforced by the database.
    userId: text('user_id')
      .notNull()
      .unique()
      .references(() => users.id, { onDelete: 'cascade' }),
    // A cart holds dishes from one restaurant at a time.
    restaurantId: text('restaurant_id').references(() => restaurants.id),
    // Bumped on every change; an order confirmation is bound to one version.
    version: integer('version').notNull().default(1),
    extraAllergens: text('extra_allergens').array().$type<Allergen[]>().notNull().default(emptyTextArray),
    stricterDiet: text('stricter_diet').$type<Diet>(),
    statedMaxTotal: integer('stated_max_total'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      'carts_extra_allergens_check',
      sql`${table.extraAllergens} <@ array[${sqlList(ALLERGENS)}]::text[]`,
    ),
    check(
      'carts_stricter_diet_check',
      sql`${table.stricterDiet} is null or ${table.stricterDiet} in (${sqlList(DIETS)})`,
    ),
    check(
      'carts_stated_max_total_check',
      sql`${table.statedMaxTotal} is null or ${table.statedMaxTotal} > 0`,
    ),
  ],
);

// A cart holds at most this many of one dish. The same number is checked in the cart service,
// which answers with a clear error before the database would refuse.
export const MAX_LINE_QUANTITY = 100;

export const cartItems = pgTable(
  'cart_items',
  {
    cartId: text('cart_id')
      .notNull()
      .references(() => carts.id, { onDelete: 'cascade' }),
    dishId: text('dish_id')
      .notNull()
      .references(() => dishes.id),
    quantity: integer('quantity').notNull(),
    addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // One line per dish: adding the same dish again changes the quantity of that line.
    primaryKey({ columns: [table.cartId, table.dishId] }),
    check(
      'cart_items_quantity_check',
      sql`${table.quantity} between 1 and ${sql.raw(String(MAX_LINE_QUANTITY))}`,
    ),
  ],
);

// ------------------------------------------------------------------------ ordering

// How an order came to be approved. `mcp`: an outside client called place_order itself.
// The two `genie_` values: a person approved it in the chat app, by a click or by typing.
export const ORDER_CHANNELS = ['mcp', 'genie_click', 'genie_typed'] as const;
export type OrderChannel = (typeof ORDER_CHANNELS)[number];

// A preview is the confirmation a caller must present to place an order. Its id is the
// `confirmation_id`. It is tied to one user, one cart version and one total; any change
// to the cart raises the version and so makes the preview stale.
export const previews = pgTable(
  'previews',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    cartVersion: integer('cart_version').notNull(),
    total: integer('total').notNull(),
    // A fingerprint of the lines that were shown: dish, quantity, name and price of each.
    contentHash: text('content_hash').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    // Set by the first place_order call of an order that needs two confirmation steps.
    step1At: timestamp('step1_at', { withTimezone: true }),
    // Set when a person approved this exact preview in the chat app.
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    approvedChannel: text('approved_channel').$type<OrderChannel>(),
    // Set in the same transaction that creates the order. A consumed preview never works again.
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
  },
  (table) => [
    index('previews_user_index').on(table.userId),
    check('previews_total_check', sql`${table.total} > 0`),
    check(
      'previews_channel_check',
      sql`${table.approvedChannel} is null or ${table.approvedChannel} in (${sqlList(ORDER_CHANNELS)})`,
    ),
  ],
);

export const orders = pgTable(
  'orders',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // Unique and required: an order cannot exist without a preview, and one preview
    // can never produce two orders, whatever the application code does.
    previewId: text('preview_id')
      .notNull()
      .unique()
      .references(() => previews.id),
    restaurantId: text('restaurant_id')
      .notNull()
      .references(() => restaurants.id),
    total: integer('total').notNull(),
    etaMinutes: integer('eta_minutes').notNull(),
    channel: text('channel').$type<OrderChannel>().notNull(),
    humanApprovedAt: timestamp('human_approved_at', { withTimezone: true }),
    // The whole schedule is written once, when the order is placed. The status shown later
    // is worked out from these times and the clock; nothing has to run in the background.
    placedAt: timestamp('placed_at', { withTimezone: true }).notNull(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }).notNull(),
    preparingAt: timestamp('preparing_at', { withTimezone: true }).notNull(),
    outForDeliveryAt: timestamp('out_for_delivery_at', { withTimezone: true }).notNull(),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }).notNull(),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
  },
  (table) => [
    index('orders_user_index').on(table.userId),
    check('orders_total_check', sql`${table.total} > 0`),
    check('orders_channel_check', sql`${table.channel} in (${sqlList(ORDER_CHANNELS)})`),
    check(
      'orders_schedule_check',
      sql`${table.placedAt} <= ${table.acceptedAt} and ${table.acceptedAt} <= ${table.preparingAt} and ${table.preparingAt} <= ${table.outForDeliveryAt} and ${table.outForDeliveryAt} <= ${table.deliveredAt}`,
    ),
  ],
);

// What was ordered, copied at the moment of ordering: the name and price an order shows
// must not change if the catalogue is updated later.
export const orderItems = pgTable(
  'order_items',
  {
    orderId: text('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    dishId: text('dish_id')
      .notNull()
      .references(() => dishes.id),
    name: text('name').notNull(),
    unitPrice: integer('unit_price').notNull(),
    quantity: integer('quantity').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.orderId, table.dishId] }),
    check('order_items_unit_price_check', sql`${table.unitPrice} > 0`),
    check(
      'order_items_quantity_check',
      sql`${table.quantity} between 1 and ${sql.raw(String(MAX_LINE_QUANTITY))}`,
    ),
  ],
);

// ---------------------------------------------------------------- preference memory

export const SPICE_PREFERENCES = ['mild', 'medium', 'hot'] as const;
export type SpicePreference = (typeof SPICE_PREFERENCES)[number];

// What a person told us they like, and their two controls over what is remembered. What
// they usually order is NOT here: it is worked out from their orders on every read, so it
// cannot go stale and there is no second copy of it to delete. No row means the defaults.
export const preferences = pgTable(
  'preferences',
  {
    userId: text('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    // False: nothing from past orders or from this row is used to personalise.
    memoryEnabled: boolean('memory_enabled').notNull().default(true),
    // Set by "Forget everything": orders placed at or before this moment are no longer read.
    forgetBefore: timestamp('forget_before', { withTimezone: true }),
    // Cuisine names taken from the catalogue, never free text (the service checks each one).
    favouriteCuisines: text('favourite_cuisines').array().notNull().default(emptyTextArray),
    spice: text('spice').$type<SpicePreference>(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      'preferences_spice_check',
      sql`${table.spice} is null or ${table.spice} in (${sqlList(SPICE_PREFERENCES)})`,
    ),
  ],
);

// Tokens the chat assistant has used on each UTC day. One row per day, added to after
// every turn. It exists to enforce a daily cap, so a public link cannot run up a model
// bill; it holds no user data.
export const llmUsage = pgTable(
  'llm_usage',
  {
    day: text('day').primaryKey(),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    turns: integer('turns').notNull().default(0),
  },
  (table) => [
    check(
      'llm_usage_counts_check',
      sql`${table.inputTokens} >= 0 and ${table.outputTokens} >= 0 and ${table.turns} >= 0`,
    ),
  ],
);
