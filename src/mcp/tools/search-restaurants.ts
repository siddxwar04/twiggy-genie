import * as z from 'zod';

import { normaliseCity } from '../../auth/profile-normalise.ts';
import { CITIES } from '../../policy/vocabulary.ts';
import { searchRestaurants } from '../../search/search-service.ts';
import { constraintAliases, constraintRequestFrom, constraintShape } from '../constraint-arguments.ts';
import { defineTool } from '../define-tool.ts';
import { asBoolean, asNumber } from '../loose-values.ts';
import { searchOutput } from '../output-shapes.ts';

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;

const number = (schema: z.ZodNumber) => z.preprocess(asNumber, schema).optional();
// "bangalore" and "Bengaluru, India" are read as Bengaluru; a city we do not serve is refused.
const asCity = (value: unknown) => normaliseCity(value) ?? value;

export const searchRestaurantsTool = defineTool({
  name: 'search_restaurants',
  title: 'Search restaurants',
  description:
    'Finds restaurants that have at least one dish the caller may order (diet, allergens and open status are ' +
    'always applied) and that fits the filters. Each restaurant comes with up to 3 matching dishes, cheapest ' +
    'first, with prices in INR and an estimated delivery time. Searches the profile city unless "city" is given. ' +
    '"query" is keywords that must all be found in a dish name, restaurant name or cuisine (for example ' +
    '"paneer dosa"), not a sentence; use the other arguments for price, spice, rating and delivery time. When ' +
    'nothing matches, "reasons" says why, "unmatched_query_words" lists words found nowhere, and "alternatives" ' +
    'lists allowed options with a note on what was relaxed; nothing is chosen for you. Next: get_menu with a restaurant id.',
  input: z.object({
    query: z.string().max(200).optional().describe('Keywords: a dish, a restaurant name or a cuisine.'),
    city: z.preprocess(asCity, z.enum(CITIES)).optional().describe('Default: the city of the profile.'),
    cuisine: z.string().max(60).optional().describe('For example Chinese, South Indian, Biryani, Desserts.'),
    max_price: number(z.number().positive()).describe('Highest price of one dish, in rupees.'),
    min_rating: number(z.number().min(0).max(5)).describe('Lowest restaurant rating, 0 to 5.'),
    max_eta_minutes: number(z.number().positive()).describe('Longest estimated delivery time, in minutes.'),
    price_band: number(z.number().int().min(1).max(4)).describe('Restaurant price band, 1 (cheapest) to 4.'),
    min_spice_level: number(z.number().int().min(0).max(5)).describe('Least spicy dish to include, 0 to 5.'),
    max_spice_level: number(z.number().int().min(0).max(5)).describe('Most spicy dish to include, 0 to 5.'),
    open_only: z
      .preprocess(asBoolean, z.boolean())
      .optional()
      .describe('Default true. false also lists closed restaurants, which cannot take orders.'),
    limit: number(z.number().int().min(1)).describe(
      `How many restaurants to return. Default ${DEFAULT_LIMIT}, at most ${MAX_LIMIT}.`,
    ),
    ...constraintShape,
  }),
  aliases: {
    q: 'query',
    search: 'query',
    keyword: 'query',
    keywords: 'query',
    text: 'query',
    term: 'query',
    name: 'query',
    dish: 'query',
    dish_name: 'query',
    restaurant_name: 'query',
    location: 'city',
    cuisine_type: 'cuisine',
    category: 'cuisine',
    price: 'max_price',
    price_max: 'max_price',
    max_dish_price: 'max_price',
    rating: 'min_rating',
    open_now: 'open_only',
    is_open: 'open_only',
    max_eta: 'max_eta_minutes',
    eta: 'max_eta_minutes',
    max_delivery_minutes: 'max_eta_minutes',
    spice_level: 'min_spice_level',
    ...constraintAliases,
  },
  output: searchOutput.describe(
    'The restaurants found, each with its matching dishes; or, when nothing matched, why and what else is available.',
  ),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  run: (args, { db, user }) =>
    searchRestaurants(
      db,
      user,
      {
        query: args.query ?? null,
        city: args.city ?? null,
        cuisine: args.cuisine ?? null,
        maxPrice: args.max_price ?? null,
        minRating: args.min_rating ?? null,
        maxEtaMinutes: args.max_eta_minutes ?? null,
        priceBand: args.price_band ?? null,
        minSpiceLevel: args.min_spice_level ?? null,
        maxSpiceLevel: args.max_spice_level ?? null,
        openOnly: args.open_only ?? true,
        limit: Math.min(args.limit ?? DEFAULT_LIMIT, MAX_LIMIT),
      },
      constraintRequestFrom(args),
    ),
});
