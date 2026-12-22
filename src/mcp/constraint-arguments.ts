import * as z from 'zod';

import { type ConstraintRequest, readConstraintRequest } from '../policy/requested-constraints.ts';
import { ALLERGENS, DIETS } from '../policy/vocabulary.ts';

// The three constraint arguments that several tools share. They are declared once so
// that every tool describes and reads them the same way. Reading is loose (a single
// string is accepted where a list is expected); deciding what they mean is the policy
// module's job, not this file's.

const asList = (value: unknown) => (typeof value === 'string' ? value.split(',') : value);
const asText = (value: unknown) => (typeof value === 'number' ? String(value) : value);

export const constraintShape = {
  diet: z
    .preprocess(asText, z.string().max(80))
    .optional()
    .describe(
      `A diet for this call, on top of the profile: ${DIETS.join(', ')}. It can only make the profile's diet stricter, never looser.`,
    ),
  exclude_allergens: z
    .preprocess(asList, z.array(z.string().max(60)).max(20))
    .optional()
    .describe(
      `Allergens to avoid, added to the profile's: ${ALLERGENS.join(', ')}. Dishes that list one are blocked. Other names cannot be checked and are reported back.`,
    ),
  max_total: z
    .union([z.number(), z.string().max(40)])
    .optional()
    .describe(
      'A spending limit in whole rupees stated for this order. It can be lowered later, never raised by a tool.',
    ),
};

export const constraintAliases = {
  allergens: 'exclude_allergens',
  exclude: 'exclude_allergens',
  budget: 'max_total',
  max_budget: 'max_total',
} as const;

export function constraintRequestFrom(args: {
  diet?: string;
  exclude_allergens?: string[];
  max_total?: number | string;
}): ConstraintRequest {
  return readConstraintRequest({
    diet: args.diet,
    excludeAllergens: args.exclude_allergens,
    maxTotal: args.max_total,
  });
}
