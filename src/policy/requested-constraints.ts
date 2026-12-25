import { normaliseAllergens, normaliseDiet } from '../auth/profile-normalise.ts';
import { AppError } from '../errors.ts';
import { type RequestedConstraints, stricterDiet } from './rules.ts';
import { ALLERGENS, DIETS } from './vocabulary.ts';
import type { Warning } from './warnings.ts';

// Reads the constraint arguments of a tool call (`diet`, `exclude_allergens`, `max_total`).
//
// A profile is read forgivingly, because a token must always be issued. A tool argument is
// read strictly: on add_to_cart and preview_order it is stored on the cart and no tool can
// loosen it afterwards, so a value that cannot be read with certainty stops the call
// instead of being guessed. An allergen name that cannot be matched is never dropped.

export interface ConstraintRequest {
  requested: RequestedConstraints;
  /** Allergen names the caller gave that the catalogue does not track. */
  untrackedAllergens: string[];
}

export const NO_CONSTRAINT_REQUEST: ConstraintRequest = { requested: {}, untrackedAllergens: [] };

const MAX_LIMIT = 10_000_000;
// "300", "1,500", "₹300", "Rs. 300", "300 rupees", "1.5k" — an amount and nothing else.
const AMOUNT = /^(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?)\s*(k)?\s*(?:₹|rs\.?|inr|rupees?|\/-)?$/;

/** A whole number of rupees, or null when the value is not plainly an amount. */
function readLimit(value: unknown): number | null {
  let amount: number | null = null;
  if (typeof value === 'number') {
    amount = value;
  } else if (typeof value === 'string') {
    const match = AMOUNT.exec(value.trim().toLowerCase().replace(/,/g, ''));
    if (match?.[1]) amount = Number(match[1]) * (match[2] ? 1000 : 1);
  }
  if (amount === null || !Number.isFinite(amount)) return null;
  const rupees = Math.floor(amount);
  return rupees >= 1 && rupees <= MAX_LIMIT ? rupees : null;
}

/** "all" in the list of allergens to avoid means every tracked allergen. */
const MEANS_ALL = /^(all|everything|all allergens|every allergen)$/;

export function readConstraintRequest(input: {
  diet?: unknown;
  /** "Vegetarian only" and "Jain only" as flags; true is one more statement of a diet. */
  vegOnly?: boolean;
  jainOnly?: boolean;
  excludeAllergens?: unknown;
  maxTotal?: unknown;
}): ConstraintRequest {
  const stated = (value: unknown) => value !== undefined && value !== null && value !== '';

  const diet = stated(input.diet) ? normaliseDiet(input.diet) : null;
  if (diet && !diet.recognised) {
    throw new AppError('VALIDATION_ERROR', `diet must be one of: ${DIETS.join(', ')}.`, {
      details: { argument: 'diet', allowed: [...DIETS] },
      nextStep: `Send diet as one of ${DIETS.join(', ')}, and allergens to avoid in exclude_allergens.`,
    });
  }

  const listed = stated(input.excludeAllergens) ? input.excludeAllergens : [];
  const allergens = normaliseAllergens(listed);
  const everything =
    Array.isArray(listed) &&
    listed.some((item) => typeof item === 'string' && MEANS_ALL.test(item.trim().toLowerCase()));
  // A diet text can itself rule something out ("vegan" excludes dairy and egg).
  const exclude = ALLERGENS.filter(
    (allergen) => everything || allergens.allergens.includes(allergen) || diet?.excludes.includes(allergen),
  );

  const maxTotal = stated(input.maxTotal) ? readLimit(input.maxTotal) : null;
  if (stated(input.maxTotal) && maxTotal === null) {
    // A spending limit that cannot be read must stop the call, not quietly vanish or be guessed.
    throw new AppError('VALIDATION_ERROR', 'max_total must be a whole number of rupees, 1 or more.', {
      details: { argument: 'max_total' },
      nextStep: 'Send max_total as a number, for example 300.',
    });
  }

  // A flag and a diet may both be sent; the stricter of the two statements is the request.
  const flagged = input.jainOnly === true ? 'jain' : input.vegOnly === true ? 'veg' : null;
  const statedDiet = diet?.diet ?? null;
  const requestedDiet = flagged && statedDiet ? stricterDiet(statedDiet, flagged) : (flagged ?? statedDiet);

  return {
    requested: { diet: requestedDiet, excludeAllergens: exclude, maxTotal },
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
