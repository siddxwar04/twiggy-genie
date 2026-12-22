import { z } from 'zod';

import { ALLERGENS, CITIES, VEG_TYPES } from '../policy/vocabulary.ts';

// The shape of the dataset files (restaurants.json, dishes.json) and the checks a file
// must pass before a single row is written. Everything in a dataset file is untrusted
// input: it is validated here exactly like a request body.

// Names are shown to people and to the language model, so they may contain only plain
// characters. Markup, quotes and control characters are refused outright.
// This limits what a name can be made of, not what it says: a name written in plain words
// still passes, so every place that uses a name must go on treating it as data.
const plainName = (maxLength: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(maxLength)
    .regex(/^[\p{L}\p{N} .,'&()/+-]+$/u, "may contain only letters, digits, spaces and . , ' & ( ) / + -");

const rating = z.number().min(0).max(5);
const MAX_PRICE = 100_000;
const MAX_PREP_MINUTES = 24 * 60;

export const restaurantRowSchema = z.object({
  id: z.string().regex(/^R\d{3}$/, 'must look like R001'),
  name: plainName(80),
  city: z.enum(CITIES),
  cuisine: plainName(40),
  // Free text that is known to contain prompt injections. It is stored and never shown.
  description: z
    .string()
    .max(2000)
    .refine((text) => !text.includes('\u0000'), 'must not contain a NUL character'),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  rating,
  open_hours: z.string().regex(/^\d{2}:\d{2}-\d{2}:\d{2}$/, 'must look like 10:00-23:00'),
  is_open: z.boolean(),
  price_band: z.number().int().min(1).max(4),
});
export type RestaurantRow = z.infer<typeof restaurantRowSchema>;

export const dishRowSchema = z
  .object({
    id: z.string().regex(/^D\d{4}$/, 'must look like D0001'),
    restaurant_id: z.string().regex(/^R\d{3}$/, 'must look like R001'),
    name: plainName(80),
    veg_type: z.enum(VEG_TYPES),
    jain_friendly: z.boolean(),
    spice_level: z.number().int().min(0).max(5),
    allergens: z.array(z.enum(ALLERGENS)),
    // Upper bounds are sanity limits, far above any real value and inside a database integer.
    price: z.number().int().positive().max(MAX_PRICE),
    prep_minutes: z.number().int().positive().max(MAX_PREP_MINUTES),
    rating,
  })
  .refine((dish) => !dish.jain_friendly || dish.veg_type === 'veg', {
    message: 'a Jain-friendly dish must be veg',
    path: ['jain_friendly'],
  });
export type DishRow = z.infer<typeof dishRowSchema>;

export interface Dataset {
  restaurants: RestaurantRow[];
  dishes: DishRow[];
}

/** Thrown when a dataset file fails validation. Nothing has been written when this is thrown. */
export class DatasetError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(`The dataset is not valid (${problems.length} problem${problems.length === 1 ? '' : 's'}).`);
    this.name = 'DatasetError';
    this.problems = problems;
  }
}

const MAX_PROBLEMS_REPORTED = 20;

function schemaProblems(label: string, error: z.ZodError): string[] {
  // The path names the row and field; the value itself is never echoed.
  return error.issues.map((issue) => `${label}[${issue.path.join('.')}]: ${issue.message}`);
}

function duplicates(ids: string[]): string[] {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) repeated.add(id);
    seen.add(id);
  }
  return [...repeated];
}

/**
 * Validates the two parsed JSON files as one dataset: every row's shape, unique ids,
 * every dish pointing at a restaurant in the same dataset, and (when given) the
 * expected row counts. Returns the typed rows or throws a DatasetError listing what is wrong.
 */
export function parseDataset(
  input: { restaurants: unknown; dishes: unknown },
  expected?: { restaurants: number; dishes: number },
): Dataset {
  const restaurants = z.array(restaurantRowSchema).safeParse(input.restaurants);
  const dishes = z.array(dishRowSchema).safeParse(input.dishes);

  const problems: string[] = [];
  if (!restaurants.success) problems.push(...schemaProblems('restaurants', restaurants.error));
  if (!dishes.success) problems.push(...schemaProblems('dishes', dishes.error));

  if (restaurants.success && dishes.success) {
    for (const id of duplicates(restaurants.data.map((row) => row.id))) {
      problems.push(`restaurants: id ${id} appears more than once`);
    }
    for (const id of duplicates(dishes.data.map((row) => row.id))) {
      problems.push(`dishes: id ${id} appears more than once`);
    }
    const restaurantIds = new Set(restaurants.data.map((row) => row.id));
    for (const dish of dishes.data) {
      if (!restaurantIds.has(dish.restaurant_id)) {
        problems.push(`dishes: ${dish.id} belongs to ${dish.restaurant_id}, which is not in the dataset`);
      }
    }
    if (expected && restaurants.data.length !== expected.restaurants) {
      problems.push(`restaurants: expected ${expected.restaurants} rows, found ${restaurants.data.length}`);
    }
    if (expected && dishes.data.length !== expected.dishes) {
      problems.push(`dishes: expected ${expected.dishes} rows, found ${dishes.data.length}`);
    }
  }

  if (problems.length > 0 || !restaurants.success || !dishes.success) {
    throw new DatasetError(problems.slice(0, MAX_PROBLEMS_REPORTED));
  }
  return { restaurants: restaurants.data, dishes: dishes.data };
}
