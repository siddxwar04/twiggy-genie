import { normaliseAllergens, normaliseBudget, normaliseDiet } from '../auth/profile-normalise.ts';
import { AppError } from '../errors.ts';
import type { RequestedConstraints } from './rules.ts';
import { ALLERGENS } from './vocabulary.ts';
import type { Warning } from './warnings.ts';

// Reads the constraint arguments of a tool call (`diet`, `exclude_allergens`, `max_total`)
// with the same strict-leaning reader that reads a profile: an unclear diet becomes the
// stricter one, and an allergen name that cannot be matched is never silently dropped.

export interface ConstraintRequest {
  requested: RequestedConstraints;
  /** Allergen names the caller gave that the catalogue does not track. */
  untrackedAllergens: string[];
}

export const NO_CONSTRAINT_REQUEST: ConstraintRequest = { requested: {}, untrackedAllergens: [] };

export function readConstraintRequest(input: {
  diet?: unknown;
  excludeAllergens?: unknown;
  maxTotal?: unknown;
}): ConstraintRequest {
  const stated = (value: unknown) => value !== undefined && value !== null && value !== '';
  const diet = stated(input.diet) ? normaliseDiet(input.diet) : null;
  const allergens = normaliseAllergens(stated(input.excludeAllergens) ? input.excludeAllergens : []);
  // A diet text can itself rule something out ("vegan" excludes dairy and egg).
  const exclude = ALLERGENS.filter(
    (allergen) => allergens.allergens.includes(allergen) || diet?.excludes.includes(allergen),
  );

  const maxTotal = stated(input.maxTotal) ? normaliseBudget(input.maxTotal) : null;
  if (stated(input.maxTotal) && maxTotal === null) {
    // A spending limit that cannot be read must stop the call, not quietly vanish.
    throw new AppError('VALIDATION_ERROR', 'max_total must be a whole number of rupees, 1 or more.', {
      details: { argument: 'max_total' },
      nextStep: 'Send max_total as a number, for example 300.',
    });
  }

  return {
    requested: { diet: diet?.diet ?? null, excludeAllergens: exclude, maxTotal },
    untrackedAllergens: allergens.unknownAllergens,
  };
}

/** Said on a search or menu result when the call named an allergen that cannot be checked. */
export function untrackedRequestWarnings(request: ConstraintRequest): Warning[] {
  if (request.untrackedAllergens.length === 0) return [];
  return [
    {
      code: 'ALLERGEN_NOT_TRACKED',
      message:
        'This call named an allergen that the catalogue does not track. The results were NOT checked against it.',
      details: { untracked_allergens: request.untrackedAllergens, tracked_allergens: [...ALLERGENS] },
    },
  ];
}
