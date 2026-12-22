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
