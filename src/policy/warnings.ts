// Warnings never block a call; they tell the caller something it should know.

export const WARNING_CODES = [
  'OVER_PROFILE_BUDGET',
  'ABOVE_2000',
  'OUTSIDE_PROFILE_CITY',
  'ALLERGEN_NOT_TRACKED',
  'NO_MATCHES',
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
 * can be checked against it.
 */
export function profileWarnings(profile: { unknownAllergens: string[] }): Warning[] {
  if (profile.unknownAllergens.length === 0) return [];
  return [
    {
      code: 'ALLERGEN_NOT_TRACKED',
      message:
        'The profile names an allergen that the catalogue does not track, so dishes cannot be checked against it. Ordering is blocked for this profile.',
      details: { untracked_allergens: profile.unknownAllergens },
    },
  ];
}
