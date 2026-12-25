import type { AuthUser } from '../auth/tokens.ts';
import { constraintsForCall } from '../cart/cart-service.ts';
import type { Db } from '../db/client.ts';
import { ETA_BASIS } from '../policy/eta.ts';
import { type ConstraintRequest, untrackedRequestWarnings } from '../policy/requested-constraints.ts';
import { type Constraints, cityAllows, orderBlockReasons, type Shopper } from '../policy/rules.ts';
import type { City } from '../policy/vocabulary.ts';
import type { Warning } from '../policy/warnings.ts';
import {
  type DishRecord,
  destinationFor,
  dishBrief,
  dishEta,
  loadCityCentres,
  loadDishesOf,
  loadRestaurants,
  type RestaurantRecord,
  restaurantBrief,
} from './catalogue.ts';
import { constraintsEcho } from './menu-service.ts';

// Search: which restaurants have at least one dish that this caller may order and that
// fits what was asked.
//
// The database narrows by city only. Everything else is decided here in memory, one dish
// at a time, by the same policy functions that guard the cart, so that search can never
// offer a dish the cart would refuse. A city has about 500 dishes; the whole catalogue 3,000.

export interface SearchFilters {
  query: string | null;
  city: City | null;
  cuisine: string | null;
  maxPrice: number | null;
  minRating: number | null;
  maxEtaMinutes: number | null;
  priceBand: number | null;
  minSpiceLevel: number | null;
  maxSpiceLevel: number | null;
  openOnly: boolean;
  limit: number;
}

const MAX_QUERY_WORDS = 8;

// Words that say nothing about which dish is wanted. They are generic English, not
// catalogue vocabulary; a word that describes food ("spicy", "light") is NOT filler and
// is reported as unmatched instead of being dropped.
const FILLER_WORDS = new Set(
  'a an the i me my we us you to for of in on at and or with from near some any something anything please want need get give find show order like would can could food foods dish dishes meal meals item items restaurant restaurants place places'.split(
    ' ',
  ),
);
const DISHES_SHOWN = 3;
const ALTERNATIVES_SHOWN = 3;
const SUGGESTIONS_SHOWN = 5;

/** One dish together with where it comes from and what is needed to match and rank it. */
interface Candidate {
  restaurant: RestaurantRecord;
  dish: DishRecord;
  eta: number;
  /** The words of the dish name, the restaurant name and the cuisine, in lower case. */
  words: string[];
}

const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * Plural endings are dropped from longer words, so "biryanis" finds "biryani", "curries"
 * finds "curry" and "sandwiches" finds "sandwich". Words match by their start, so a stem
 * that is a little too short ("noodl") still finds its word.
 */
function stem(word: string): string {
  for (const ending of ['ies', 'es', 's']) {
    if (word.endsWith(ending) && word.length - ending.length >= 3) return word.slice(0, -ending.length);
  }
  return word;
}

/** A number must match a whole word ("7" is not "17"); other words match the start of a word. */
function wordFits(queryWord: string, words: readonly string[]): boolean {
  return /^\d+$/.test(queryWord)
    ? words.includes(queryWord)
    : words.some((word) => word.startsWith(queryWord));
}

const allFit = (queryWords: readonly string[], words: readonly string[]) =>
  queryWords.every((queryWord) => wordFits(queryWord, words));

/** Why a dish that matched the text is still not offered. The order is the order of importance. */
type DropReason =
  | 'RESTAURANT_CLOSED'
  | 'OUTSIDE_DELIVERY_CITY'
  | 'DIET_VIOLATION'
  | 'ALLERGEN_VIOLATION'
  | 'ABOVE_MAX_PRICE'
  | 'OVER_BUDGET'
  | 'BELOW_MIN_RATING'
  | 'ABOVE_MAX_ETA'
  | 'PRICE_BAND'
  | 'SPICE_LEVEL';

type NumericFilters = Pick<
  SearchFilters,
  'maxPrice' | 'minRating' | 'maxEtaMinutes' | 'priceBand' | 'minSpiceLevel' | 'maxSpiceLevel'
>;

const NO_NUMERIC_FILTERS: NumericFilters = {
  maxPrice: null,
  minRating: null,
  maxEtaMinutes: null,
  priceBand: null,
  minSpiceLevel: null,
  maxSpiceLevel: null,
};

function whyDropped(
  candidate: Candidate,
  filters: NumericFilters & { openOnly: boolean },
  constraints: Constraints,
  shopper: Shopper,
): DropReason | null {
  const { dish, restaurant, eta } = candidate;
  // Diet, allergens, city and (unless asked otherwise) open status are never relaxed.
  const blocked = orderBlockReasons(dish, restaurant, constraints, shopper).filter(
    (reason) => filters.openOnly || reason.code !== 'RESTAURANT_CLOSED',
  );
  if (blocked[0]) return blocked[0].code;
  if (filters.maxPrice !== null && dish.price > filters.maxPrice) return 'ABOVE_MAX_PRICE';
  if (constraints.maxTotal !== null && dish.price > constraints.maxTotal) return 'OVER_BUDGET';
  if (filters.minRating !== null && restaurant.rating < filters.minRating) return 'BELOW_MIN_RATING';
  if (filters.maxEtaMinutes !== null && eta > filters.maxEtaMinutes) return 'ABOVE_MAX_ETA';
  if (filters.priceBand !== null && restaurant.priceBand !== filters.priceBand) return 'PRICE_BAND';
  if (filters.minSpiceLevel !== null && dish.spiceLevel < filters.minSpiceLevel) return 'SPICE_LEVEL';
  if (filters.maxSpiceLevel !== null && dish.spiceLevel > filters.maxSpiceLevel) return 'SPICE_LEVEL';
  return null;
}

/** Groups dishes by restaurant and builds one result row per restaurant, best first. */
function restaurantRows(candidates: readonly Candidate[]) {
  const byRestaurant = new Map<string, Candidate[]>();
  for (const candidate of candidates) {
    byRestaurant.set(candidate.restaurant.id, [
      ...(byRestaurant.get(candidate.restaurant.id) ?? []),
      candidate,
    ]);
  }
  const rows = [...byRestaurant.values()].map((group) => {
    const cheapestFirst = [...group].sort(
      (a, b) => a.dish.price - b.dish.price || a.dish.id.localeCompare(b.dish.id),
    );
    const restaurant = (group[0] as Candidate).restaurant;
    return {
      ...restaurantBrief(restaurant),
      // The quickest of the matching dishes.
      eta_minutes: Math.min(...group.map((candidate) => candidate.eta)),
      matching_dish_count: group.length,
      matching_dishes: cheapestFirst
        .slice(0, DISHES_SHOWN)
        .map((candidate) => dishBrief(candidate.dish, candidate.eta)),
    };
  });
  // Open restaurants first, then the better rated, then the quicker; the id makes the order stable.
  return rows.sort(
    (a, b) =>
      Number(b.is_open) - Number(a.is_open) ||
      b.rating - a.rating ||
      a.eta_minutes - b.eta_minutes ||
      a.id.localeCompare(b.id),
  );
}

function numericFiltersSet(filters: SearchFilters): string[] {
  const names: [string, unknown][] = [
    ['max_price', filters.maxPrice],
    ['min_rating', filters.minRating],
    ['max_eta_minutes', filters.maxEtaMinutes],
    ['price_band', filters.priceBand],
    ['min_spice_level', filters.minSpiceLevel],
    ['max_spice_level', filters.maxSpiceLevel],
  ];
  return names.filter(([, value]) => value !== null).map(([name]) => name);
}

export async function searchRestaurants(
  db: Db,
  user: AuthUser,
  filters: SearchFilters,
  request: ConstraintRequest,
) {
  const city = filters.city ?? user.city;
  const shopper: Shopper = { tokenKind: user.tokenKind, city: user.city };
  const [constraints, restaurants, centres] = await Promise.all([
    constraintsForCall(db, user, request),
    loadRestaurants(db, city),
    loadCityCentres(db),
  ]);
  const dishes = await loadDishesOf(
    db,
    restaurants.map((restaurant) => restaurant.id),
  );

  const restaurantById = new Map(restaurants.map((restaurant) => [restaurant.id, restaurant]));
  // Decided once per restaurant; the rows, the ranking and the max_eta_minutes filter all
  // use the estimate that follows from it.
  const destinations = new Map(
    restaurants.map((restaurant) => [restaurant.id, destinationFor(restaurant, user, centres)]),
  );
  // The restaurants of one search are all in one city, or the caller has no city and so no
  // delivery point: either way every row is measured to the same kind of destination.
  const etaBasis = [...destinations.values()][0]?.basis ?? ETA_BASIS;
  const candidates: Candidate[] = dishes.flatMap((dish) => {
    const restaurant = restaurantById.get(dish.restaurantId);
    const destination = destinations.get(dish.restaurantId);
    if (!restaurant || !destination) return [];
    return [
      {
        restaurant,
        dish,
        eta: dishEta(dish, restaurant, destination),
        words: wordsOf(`${dish.name} ${restaurant.name} ${restaurant.cuisine}`),
      },
    ];
  });

  // Filler words ("some", "food", "please") are set aside and reported. Every other word
  // must be found, so a search never quietly drops the word that mattered.
  const typed = wordsOf(filters.query ?? '');
  const meaningful = [...new Set(typed.filter((word) => !FILLER_WORDS.has(word)).map(stem))];
  const queryWords = meaningful.slice(0, MAX_QUERY_WORDS);
  // Words beyond the limit are not searched for, and are reported with the filler words.
  const fillerWords = [
    ...new Set([...typed.filter((word) => FILLER_WORDS.has(word)), ...meaningful.slice(MAX_QUERY_WORDS)]),
  ].slice(0, 20);
  const unmatchedWords = queryWords.filter(
    (word) => !candidates.some((candidate) => wordFits(word, candidate.words)),
  );
  // "South Indian food" names the cuisine South Indian.
  const cuisineWords = wordsOf(filters.cuisine ?? '')
    .filter((word) => !FILLER_WORDS.has(word))
    .map(stem);

  const inCuisine = (candidate: Candidate) => allFit(cuisineWords, wordsOf(candidate.restaurant.cuisine));
  const textMatches = candidates.filter(
    (candidate) => inCuisine(candidate) && allFit(queryWords, candidate.words),
  );

  const dropped = new Map<DropReason, number>();
  const matches = textMatches.filter((candidate) => {
    const reason = whyDropped(candidate, filters, constraints, shopper);
    if (reason) dropped.set(reason, (dropped.get(reason) ?? 0) + 1);
    return reason === null;
  });
  const rows = restaurantRows(matches);

  const warnings: Warning[] = untrackedRequestWarnings(request);
  if (city !== null && user.city !== null && city !== user.city && cityAllows(shopper, city)) {
    warnings.push({
      code: 'OUTSIDE_PROFILE_CITY',
      message: 'This search is in a city other than the city of the profile.',
      details: { search_city: city, profile_city: user.city },
    });
  }

  const result = {
    restaurants: rows.slice(0, filters.limit),
    total_count: rows.length,
    city,
    ...(fillerWords.length > 0 ? { ignored_query_words: fillerWords } : {}),
    constraints_applied: constraintsEcho(constraints),
    eta_basis: etaBasis,
  };
  if (rows.length > 0) return { ...result, warnings };

  // ----- nothing matched: say why, and offer the nearest things that are allowed -----

  const reasons =
    textMatches.length === 0
      ? [{ code: 'NO_TEXT_MATCH', dishes: 0 }]
      : [...dropped]
          .map(([code, count]) => ({ code, dishes: count }))
          // The reason that removed the most dishes comes first.
          .sort((a, b) => b.dishes - a.dishes || a.code.localeCompare(b.code));

  const allowed = (pool: readonly Candidate[]) =>
    pool.filter(
      (candidate) =>
        whyDropped(
          candidate,
          { ...NO_NUMERIC_FILTERS, openOnly: true },
          { ...constraints, maxTotal: null },
          shopper,
        ) === null,
    );
  const alternatives: object[] = [];
  const offer = (relaxed: string, note: string, pool: readonly Candidate[]) => {
    const found = restaurantRows(pool).slice(0, ALTERNATIVES_SHOWN);
    if (found.length > 0) alternatives.push({ relaxed, note, restaurants: found });
  };

  // (0) The same search without the words that are found nowhere here.
  const foundWords = queryWords.filter((word) => !unmatchedWords.includes(word));
  if (unmatchedWords.length > 0 && foundWords.length > 0) {
    offer(
      'query_words',
      `The same search without the words found nowhere in this search area: ${unmatchedWords.join(', ')}.`,
      candidates.filter(
        (candidate) =>
          inCuisine(candidate) &&
          allFit(foundWords, candidate.words) &&
          whyDropped(candidate, filters, constraints, shopper) === null,
      ),
    );
  }
  // (a) The same search without the number filters.
  const filtersSet = numericFiltersSet(filters);
  if (filtersSet.length > 0 || constraints.maxTotal !== null) {
    offer(
      'filters',
      `The same search without: ${[...filtersSet, ...(constraints.maxTotal !== null ? ['max_total'] : [])].join(', ')}.`,
      allowed(textMatches),
    );
  }
  // The two offers below ignore the number filters and the stated limit, and say so.
  const withoutLimits =
    filtersSet.length > 0 || constraints.maxTotal !== null
      ? ` Not limited by: ${[...filtersSet, ...(constraints.maxTotal !== null ? ['max_total'] : [])].join(', ')}.`
      : '';
  // (b) Other dishes of the same cuisines.
  const anyWord = candidates.filter(
    (candidate) => inCuisine(candidate) && queryWords.some((word) => wordFits(word, candidate.words)),
  );
  const cuisines = new Set(
    (textMatches.length > 0 ? textMatches : anyWord).map((candidate) => candidate.restaurant.cuisine),
  );
  if (
    cuisines.size > 0 &&
    cuisines.size < new Set(restaurants.map((restaurant) => restaurant.cuisine)).size
  ) {
    offer(
      'cuisine',
      `Other dishes from the same cuisine: ${[...cuisines].sort().join(', ')}.${withoutLimits}`,
      allowed(candidates.filter((candidate) => cuisines.has(candidate.restaurant.cuisine))),
    );
  }
  // (c) The cheapest dishes this caller may order here.
  const cheapest = allowed(candidates).sort(
    (a, b) => a.dish.price - b.dish.price || a.dish.id.localeCompare(b.dish.id),
  );
  const cheapestRestaurants = [...new Set(cheapest.map((candidate) => candidate.restaurant.id))].slice(
    0,
    ALTERNATIVES_SHOWN,
  );
  offer(
    'cheapest',
    `The lowest-priced dishes that fit the diet and allergens.${withoutLimits}`,
    cheapest.filter((candidate) => cheapestRestaurants.includes(candidate.restaurant.id)),
  );

  // Restaurants whose name shares a word with the query, open or not: the caller may have
  // meant one of them.
  const nameWords = queryWords.filter((word) => word.length >= 3 || /^\d+$/.test(word));
  const everywhere = nameWords.length > 0 && city !== null ? await loadRestaurants(db, null) : restaurants;
  const suggestions = everywhere
    .map((restaurant) => ({
      restaurant,
      shared: nameWords.filter((word) => wordFits(word, wordsOf(restaurant.name))).length,
    }))
    .filter((entry) => entry.shared > 0)
    .sort((a, b) => b.shared - a.shared || a.restaurant.id.localeCompare(b.restaurant.id))
    .slice(0, SUGGESTIONS_SHOWN)
    .map(({ restaurant }) => ({
      id: restaurant.id,
      name: restaurant.name,
      city: restaurant.city,
      is_open: restaurant.isOpen,
    }));

  const outsideCity = city !== null && !cityAllows(shopper, city);
  return {
    ...result,
    ...(unmatchedWords.length > 0 ? { unmatched_query_words: unmatchedWords } : {}),
    reasons: outsideCity ? [{ code: 'OUTSIDE_DELIVERY_CITY', dishes: textMatches.length }] : reasons,
    alternatives,
    suggestions,
    available_cuisines: [...new Set(restaurants.map((restaurant) => restaurant.cuisine))].sort(),
    warnings: [
      ...warnings,
      {
        code: 'NO_MATCHES' as const,
        message:
          'Nothing matched. "reasons" says why; "alternatives" and "suggestions" list what is available.',
        details: {
          reasons: (outsideCity
            ? ['OUTSIDE_DELIVERY_CITY']
            : reasons.map((reason) => reason.code)) as string[],
        },
      },
    ],
  };
}
