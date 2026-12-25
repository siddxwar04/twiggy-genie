// Warnings never block a call; they tell the caller something it should know.

export const WARNING_CODES = [
  'OVER_PROFILE_BUDGET',
  'ABOVE_2000',
  'OUTSIDE_PROFILE_CITY',
  'ALLERGEN_NOT_TRACKED',
  'PROFILE_ADJUSTED',
  'NO_MATCHES',
  'REPLACE_CART_NOT_APPLIED',
] as const;
export type WarningCode = (typeof WARNING_CODES)[number];

export interface Warning {
  code: WarningCode;
  message: string;
  details: Record<string, unknown>;
}

/**
 * Warnings that follow from the profile alone and therefore appear on every result.
 * A user who named an allergen the catalogue does not track must be told that no dish
 * can be checked against it; a caller whose profile was partly guessed must be told what
 * was assumed, because the token response has no room to say so.
 */
export function profileWarnings(profile: {
  unknownAllergens: string[];
  profileNotes: string | null;
}): Warning[] {
  const warnings: Warning[] = [];
  if (profile.unknownAllergens.length > 0) {
    warnings.push({
      code: 'ALLERGEN_NOT_TRACKED',
      message:
        'The profile names an allergen that the catalogue does not track. Search, menu and cart results are checked against the tracked allergens only, NOT against this one, and preview_order and place_order refuse until the profile lists only tracked allergens.',
      details: { untracked_allergens: profile.unknownAllergens },
    });
  }
  if (profile.profileNotes) {
    warnings.push({
      code: 'PROFILE_ADJUSTED',
      message:
        'Part of the profile sent for this token was not understood exactly. Check the profile in this result; what was assumed is listed in details.notes.',
      details: { notes: profile.profileNotes.split('\n') },
    });
  }
  return warnings;
}
