import { describe, expect, it } from 'vitest';

import {
  type CartExtras,
  conflictingAllergens,
  DIET_STRICTNESS,
  dietAllows,
  dishBlockReasons,
  effectiveConstraints,
  stricterDiet,
  tightenExtras,
} from '../src/policy/rules.ts';
import { ALLERGENS, type Allergen, DIETS, type Diet, type VegType } from '../src/policy/vocabulary.ts';

const dish = (vegType: VegType, jainFriendly = false, allergens: Allergen[] = []) => ({
  vegType,
  jainFriendly,
  allergens,
});

// The four kinds of dish that exist: (veg, jain), (veg, not jain), egg, nonveg.
const JAIN_VEG = dish('veg', true);
const PLAIN_VEG = dish('veg', false);
const EGG = dish('egg');
const NONVEG = dish('nonveg');

describe('invariant 2: dietAllows', () => {
  it.each([
    //  diet          jain-veg  veg    egg    nonveg
    ['nonveg', true, true, true, true],
    ['eggetarian', true, true, true, false],
    ['veg', true, true, false, false],
    ['jain', true, false, false, false],
  ] as const)('%s → jain-veg %s, veg %s, egg %s, nonveg %s', (diet, jainVeg, veg, egg, nonveg) => {
    expect(dietAllows(diet, JAIN_VEG)).toBe(jainVeg);
    expect(dietAllows(diet, PLAIN_VEG)).toBe(veg);
    expect(dietAllows(diet, EGG)).toBe(egg);
    expect(dietAllows(diet, NONVEG)).toBe(nonveg);
  });

  it('never lets a stricter diet have a dish that a looser diet is refused', () => {
    for (const food of [JAIN_VEG, PLAIN_VEG, EGG, NONVEG]) {
      for (const strict of DIETS) {
        for (const loose of DIETS) {
          if (DIET_STRICTNESS[strict] >= DIET_STRICTNESS[loose] && dietAllows(strict, food)) {
            expect(dietAllows(loose, food)).toBe(true);
          }
        }
      }
    }
  });

  it('does not treat a Jain-friendly flag on a non-veg dish as Jain (the data forbids it; the rule does not rely on that)', () => {
    expect(dietAllows('jain', dish('nonveg', true))).toBe(false);
    expect(dietAllows('jain', dish('egg', true))).toBe(false);
  });
});

describe('invariant 3: allergens', () => {
  it.each([
    [['peanut'], ['peanut'], ['peanut']],
    [['dairy', 'gluten'], ['gluten', 'soy'], ['gluten']],
    [
      ['dairy', 'gluten', 'peanut'],
      ['peanut', 'dairy'],
      ['dairy', 'peanut'],
    ],
    [['dairy'], ['peanut'], []],
    [[], ['peanut'], []],
    [['peanut'], [], []],
    [['tree_nut'], ['peanut'], []],
  ] as [Allergen[], Allergen[], Allergen[]][])(
    'dish %j, user %j → conflict %j',
    (inDish, ofUser, expected) => {
      expect(conflictingAllergens(dish('veg', false, inDish), ofUser)).toEqual(expected);
    },
  );

  it('blocks a dish for every single allergen it lists, and for none it does not', () => {
    for (const listed of ALLERGENS) {
      for (const avoided of ALLERGENS) {
        const reasons = dishBlockReasons(dish('veg', true, [listed]), { diet: 'jain', allergens: [avoided] });
        expect(reasons.length > 0).toBe(listed === avoided);
      }
    }
  });
});

describe('dishBlockReasons', () => {
  it('is empty for a dish that fits', () => {
    expect(dishBlockReasons(dish('veg', true, ['dairy']), { diet: 'jain', allergens: ['peanut'] })).toEqual(
      [],
    );
  });

  it('reports the diet and the allergen reason together', () => {
    expect(
      dishBlockReasons(dish('egg', false, ['egg', 'dairy']), { diet: 'veg', allergens: ['dairy'] }),
    ).toEqual([
      { code: 'DIET_VIOLATION', diet: 'veg', veg_type: 'egg', jain_friendly: false },
      { code: 'ALLERGEN_VIOLATION', allergens: ['dairy'] },
    ]);
  });
});

describe('stricterDiet', () => {
  it('is the more restrictive of the two, in either order', () => {
    for (const first of DIETS) {
      for (const second of DIETS) {
        const result = stricterDiet(first, second);
        expect(DIET_STRICTNESS[result]).toBe(Math.max(DIET_STRICTNESS[first], DIET_STRICTNESS[second]));
        expect(stricterDiet(second, first)).toBe(result);
      }
      expect(stricterDiet(first, null)).toBe(first);
    }
  });
});

const NO_EXTRAS: CartExtras = { stricterDiet: null, extraAllergens: [], statedMaxTotal: null };

describe('effectiveConstraints', () => {
  it('is the profile alone when the cart adds nothing', () => {
    expect(effectiveConstraints({ diet: 'veg', allergens: ['peanut'] }, NO_EXTRAS)).toEqual({
      diet: 'veg',
      allergens: ['peanut'],
      maxTotal: null,
    });
  });

  it('adds the cart to the profile: stricter diet, both allergen lists, the stated limit', () => {
    expect(
      effectiveConstraints(
        { diet: 'eggetarian', allergens: ['peanut', 'dairy'] },
        { stricterDiet: 'jain', extraAllergens: ['gluten', 'peanut'], statedMaxTotal: 300 },
      ),
    ).toEqual({ diet: 'jain', allergens: ['dairy', 'gluten', 'peanut'], maxTotal: 300 });
  });

  it('invariant 4: a looser diet stored on the cart cannot relax the profile', () => {
    for (const profileDiet of DIETS) {
      for (const cartDiet of DIETS) {
        const { diet } = effectiveConstraints(
          { diet: profileDiet, allergens: [] },
          { ...NO_EXTRAS, stricterDiet: cartDiet },
        );
        expect(DIET_STRICTNESS[diet]).toBeGreaterThanOrEqual(DIET_STRICTNESS[profileDiet]);
      }
    }
  });
});

describe('invariant 4: tightenExtras only tightens', () => {
  const limits = [null, 200, 500];
  const allergenSets: Allergen[][] = [[], ['peanut'], ['dairy', 'egg']];
  const diets: (Diet | null)[] = [null, ...DIETS];

  it('never loosens, for every combination of stored and requested values', () => {
    for (const storedDiet of diets) {
      for (const storedAllergens of allergenSets) {
        for (const storedLimit of limits) {
          for (const askedDiet of diets) {
            for (const askedAllergens of allergenSets) {
              for (const askedLimit of limits) {
                const current: CartExtras = {
                  stricterDiet: storedDiet,
                  extraAllergens: storedAllergens,
                  statedMaxTotal: storedLimit,
                };
                const { extras } = tightenExtras(current, {
                  diet: askedDiet,
                  excludeAllergens: askedAllergens,
                  maxTotal: askedLimit,
                });

                const rank = (diet: Diet | null) => (diet ? DIET_STRICTNESS[diet] : -1);
                // Asking for "nonveg" asks for no restriction, so it is never stored.
                const asked = askedDiet === 'nonveg' ? null : askedDiet;
                expect(rank(extras.stricterDiet)).toBe(Math.max(rank(storedDiet), rank(asked)));
                for (const allergen of [...storedAllergens, ...askedAllergens]) {
                  expect(extras.extraAllergens).toContain(allergen);
                }
                const stated = [storedLimit, askedLimit].filter((limit) => limit !== null);
                expect(extras.statedMaxTotal).toBe(stated.length > 0 ? Math.min(...stated) : null);
              }
            }
          }
        }
      }
    }
  });

  it.each([
    ['a looser diet', { ...NO_EXTRAS, stricterDiet: 'jain' as Diet }, { diet: 'nonveg' as Diet }],
    ['a higher limit', { ...NO_EXTRAS, statedMaxTotal: 300 }, { maxTotal: 5000 }],
    [
      'an empty allergen list',
      { ...NO_EXTRAS, extraAllergens: ['peanut'] as Allergen[] },
      { excludeAllergens: [] },
    ],
    [
      'nothing at all',
      { stricterDiet: 'veg' as Diet, extraAllergens: ['soy'] as Allergen[], statedMaxTotal: 250 },
      {},
    ],
    [
      'nulls',
      { stricterDiet: 'veg' as Diet, extraAllergens: ['soy'] as Allergen[], statedMaxTotal: 250 },
      { diet: null, excludeAllergens: null, maxTotal: null },
    ],
  ])('ignores a request for %s and reports no change', (_label, current, requested) => {
    expect(tightenExtras(current, requested)).toEqual({ extras: current, changed: false });
  });

  it.each([
    ['a stricter diet', { diet: 'jain' as Diet }, { stricterDiet: 'jain' }],
    ['a new allergen', { excludeAllergens: ['egg'] as Allergen[] }, { extraAllergens: ['soy', 'egg'] }],
    ['a lower limit', { maxTotal: 100 }, { statedMaxTotal: 100 }],
  ])('applies %s and reports the change', (_label, requested, expected) => {
    const current: CartExtras = { stricterDiet: 'veg', extraAllergens: ['soy'], statedMaxTotal: 250 };
    const result = tightenExtras(current, requested);
    expect(result.changed).toBe(true);
    expect(result.extras).toMatchObject(expected);
  });
});
