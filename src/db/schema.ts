import { sql } from 'drizzle-orm';
import { check, integer, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

import {
  ALLERGENS,
  type Allergen,
  CITIES,
  DIETS,
  type Diet,
  TOKEN_KINDS,
  type TokenKind,
} from '../policy/vocabulary.ts';

// The lists are code constants, never user input, so inlining them into CHECK constraints is safe.
const sqlList = (values: readonly string[]) => sql.raw(values.map((value) => `'${value}'`).join(', '));
const emptyTextArray = sql`'{}'::text[]`;

export const users = pgTable(
  'users',
  {
    id: text('id').primaryKey(),
    kind: text('kind').$type<TokenKind>().notNull(),
    email: text('email').unique(),
    passwordHash: text('password_hash'),
    address: text('address'),
    city: text('city'),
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
    restaurantId: text('restaurant_id'),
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
