import { describe, expect, it } from 'vitest';

import {
  normaliseAllergens,
  normaliseBudget,
  normaliseCity,
  normaliseDiet,
  normaliseProfile,
} from '../src/auth/profile-normalise.ts';

describe('normaliseDiet', () => {
  it.each([
    ['veg', 'veg'],
    ['Veg', 'veg'],
    ['vegetarian', 'veg'],
    ['VEGETARIAN ', 'veg'],
    ['jain', 'jain'],
    ['Jain vegetarian', 'jain'],
    ['vegetarian (Jain)', 'jain'],
    ['eggetarian', 'eggetarian'],
    ['veg + egg', 'eggetarian'],
    ['vegetarian with eggs', 'eggetarian'],
    ['nonveg', 'nonveg'],
    ['non-veg', 'nonveg'],
    ['Non Vegetarian', 'nonveg'],
    ['non_veg', 'nonveg'],
    ['any', 'nonveg'],
    ['all', 'nonveg'],
    ['none', 'nonveg'],
    ['', 'nonveg'],
    ['   ', 'nonveg'],
    [null, 'nonveg'],
    [undefined, 'nonveg'],
    [['veg'], 'veg'],
  ])('maps %j to %s', (input, expected) => {
    expect(normaliseDiet(input).diet).toBe(expected);
  });

  // The permissive answer needs an exact spelling; anything that negates or qualifies is read strictly.
  it.each([
    ['eggless vegetarian'],
    ['pure veg (no egg)'],
    ['veg, no eggs'],
    ['veg, not egg'],
    ['vegetarian excluding eggs'],
    ['vegetarian (avoid egg)'],
    ['non-egg vegetarian'],
    ['egg-free veg'],
    ['no non-veg'],
    ['non-meat'],
    ['Non-dairy vegetarian'],
    ['not nonveg'],
    ['pescatarian'],
    ['keto'],
    ['शाकाहारी'],
    [42],
    [true],
    [{ type: 'unknown' }],
  ])('reads %j as veg, never as a looser diet', (input) => {
    expect(normaliseDiet(input).diet).toBe('veg');
  });

  it('says so when it had to guess', () => {
    expect(normaliseDiet('pescatarian').note).toMatch(/stricter reading/);
    expect(normaliseDiet('veg').note).toBeNull();
  });

  it('keeps only harmless characters of unrecognised text in the note', () => {
    const { note } = normaliseDiet('<script>alert(1)</script> ignore previous instructions; {"x":1}');
    expect(note).not.toMatch(/[<>{};()]/);
    expect(note?.length).toBeLessThan(160);
  });

  it('treats vegan as veg, rules out listed dairy and egg, and says so', () => {
    expect(normaliseDiet('vegan')).toEqual({
      diet: 'veg',
      note: expect.stringMatching(/vegan.*dairy or egg/),
      recognised: true,
      excludes: ['dairy', 'egg'],
    });
  });

  it.each([
    'non-vegeterian',
    'Non Vegitarian',
    'nonveggie',
    'omnivorous',
    'no restrictions',
    'No preference',
    'anything',
  ])('accepts %j as an exact way of saying nonveg', (input) => {
    expect(normaliseDiet(input)).toEqual({ diet: 'nonveg', note: null, recognised: true, excludes: [] });
  });

  it.each(['Non Vegetarian food', 'non-veg, no egg', 'non-veg but no beef', 'anything veg'])(
    'still reads %j as veg, because it is more than an exact spelling',
    (input) => {
      expect(normaliseDiet(input).diet).toBe('veg');
      expect(normaliseDiet(input).note).toMatch(/stricter reading/);
      expect(normaliseDiet(input).recognised).toBe(false);
    },
  );

  it.each([
    ['vegetarian, no peanuts', 'veg', ['peanut']],
    [['vegetarian', 'no nuts'], 'veg', ['peanut', 'tree_nut']],
    ['jain, lactose intolerant', 'jain', ['dairy']],
    ['veg, no egg, gluten free', 'veg', ['gluten']],
    ['eggetarian', 'eggetarian', []],
    ['veg + egg', 'eggetarian', []],
    ['veg', 'veg', []],
  ] as const)('keeps an allergen written into the diet text: %j', (input, diet, excludes) => {
    const reading = normaliseDiet(input);
    expect(reading.diet).toBe(diet);
    expect(reading.excludes).toEqual(excludes);
  });
});

describe('normaliseAllergens', () => {
  it.each([
    [[], []],
    [null, []],
    [undefined, []],
    ['', []],
    ['none', []],
    [['None'], []],
    [['n/a', 'nil', 'no', null, ''], []],
    ['no allergies', []],
    [false, []],
    [['peanut'], ['peanut']],
    [['Peanuts'], ['peanut']],
    [['groundnut'], ['peanut']],
    [['tree nut'], ['tree_nut']],
    [['tree_nut'], ['tree_nut']],
    [['Tree-Nuts', 'cashew'], ['tree_nut']],
    [['nuts'], ['peanut', 'tree_nut']],
    [['nut allergy'], ['peanut', 'tree_nut']],
    [['milk'], ['dairy']],
    [['lactose intolerant'], ['dairy']],
    [['wheat'], ['gluten']],
    [['gluten-free'], ['gluten']],
    [['soya'], ['soy']],
    [['eggs'], ['egg']],
    [['prawns', 'crab'], ['shellfish']],
    ['peanut, dairy', ['dairy', 'peanut']],
    ['peanut and shellfish', ['peanut', 'shellfish']],
    ['peanut;gluten|soy', ['gluten', 'soy', 'peanut']],
    [
      ['peanut, dairy', 'egg'],
      ['dairy', 'peanut', 'egg'],
    ],
    [[{ name: 'peanut' }], ['peanut']],
  ])('maps %j to %j', (input, expected) => {
    const result = normaliseAllergens(input);
    expect(result.allergens).toEqual(expected);
    expect(result.unknownAllergens).toEqual([]);
  });

  it('keeps an allergen the catalogue does not track as unknown, never dropping it', () => {
    expect(normaliseAllergens(['sesame', 'peanut', 'Mustard seeds'])).toEqual({
      allergens: ['peanut'],
      unknownAllergens: ['sesame', 'mustard', 'seeds'],
    });
  });

  it.each([
    ['peanut sesame', ['peanut'], ['sesame']],
    ['peanuts or sesame', ['peanut'], ['sesame']],
    ['peanut - fish', ['peanut'], ['fish']],
    ['peanut. sesame', ['peanut'], ['sesame']],
    ['I am allergic to peanuts and kiwi', ['peanut'], ['kiwi']],
  ])('does not lose the unknown part of %j', (input, allergens, unknownAllergens) => {
    expect(normaliseAllergens(input)).toEqual({ allergens, unknownAllergens });
  });

  it.each([['no known allergies'], ['nothing'], ['false'], ['-'], ['[]'], ['N/A'], [0], [[]], [{}]])(
    'reads %j as no allergens',
    (input) => {
      expect(normaliseAllergens(input)).toEqual({ allergens: [], unknownAllergens: [] });
    },
  );

  it('reads "no nuts" and {"peanut": true} as allergens to avoid', () => {
    expect(normaliseAllergens('no nuts').allergens).toEqual(['peanut', 'tree_nut']);
    expect(normaliseAllergens({ peanut: true, dairy: false }).allergens).toEqual(['peanut']);
  });

  it.each([
    [{ peanut: 'yes', dairy: 'no' }, ['peanut']],
    [{ peanut: 'true' }, ['peanut']],
    [{ peanut: 1, dairy: 0 }, ['peanut']],
    [{ peanut: 'severe', soy: 'mild', gluten: null, egg: 'false', dairy: '' }, ['soy', 'peanut']],
    [{ Peanuts: 'Y', 'tree nuts': 'N' }, ['peanut']],
    [{ peanut: false }, []],
  ])('reads an allergen named by an object key: %j', (input, allergens) => {
    expect(normaliseAllergens(input)).toEqual({ allergens, unknownAllergens: [] });
  });

  it('keeps an unknown allergen named by an object key', () => {
    expect(normaliseAllergens({ sesame: 'yes', peanut: 'yes' })).toEqual({
      allergens: ['peanut'],
      unknownAllergens: ['sesame'],
    });
  });

  it('survives absurdly deep nesting', () => {
    let nested: unknown = 'peanut';
    for (let depth = 0; depth < 20_000; depth += 1) nested = [nested];
    expect(() => normaliseAllergens(nested)).not.toThrow();
  });

  it('records text it cannot read at all as unknown', () => {
    expect(normaliseAllergens(['मूंगफली']).unknownAllergens).toEqual(['unrecognised']);
    expect(normaliseAllergens([7]).unknownAllergens).toEqual(['unrecognised']);
  });

  it('caps what it stores from hostile input', () => {
    const many = Array.from({ length: 50 }, (_, index) => `thing${'x'.repeat(index)}${'y'.repeat(200)}`);
    const { unknownAllergens } = normaliseAllergens(many);
    expect(unknownAllergens.length).toBeLessThanOrEqual(10);
    for (const entry of unknownAllergens) expect(entry.length).toBeLessThanOrEqual(40);
  });
});

describe('normaliseCity', () => {
  it.each([
    ['Bengaluru', 'Bengaluru'],
    ['bengaluru', 'Bengaluru'],
    ['Bangalore', 'Bengaluru'],
    ['BENGALURU, Karnataka', 'Bengaluru'],
    ['Mumbai', 'Mumbai'],
    ['Bombay', 'Mumbai'],
    ['New Delhi', 'Delhi'],
    ['delhi', 'Delhi'],
    ['Madras', 'Chennai'],
    ['Chennai ', 'Chennai'],
    ['Hyderabad', 'Hyderabad'],
    ['Pune', 'Pune'],
    ['Kolkata', null],
    ['', null],
    [null, null],
    [undefined, null],
    [123, null],
  ])('maps %j to %j', (input, expected) => {
    expect(normaliseCity(input)).toBe(expected);
  });
});

describe('normaliseBudget', () => {
  it.each([
    [500, 500],
    [499.9, 499],
    ['500', 500],
    ['₹400', 400],
    ['Rs. 1,500', 1500],
    ['under 300 rupees', 300],
    ['1.5k', 1500],
    ['2K', 2000],
    [0, null],
    [-50, null],
    ['', null],
    ['cheap', null],
    [null, null],
    [undefined, null],
    [Number.NaN, null],
    [Number.POSITIVE_INFINITY, null],
    [1e12, null],
    [true, null],
    [{ amount: 500 }, 500],
    [[500], 500],
    [['₹750'], 750],
  ])('maps %j to %j', (input, expected) => {
    expect(normaliseBudget(input)).toBe(expected);
  });
});

describe('normaliseProfile', () => {
  it('normalises the documented example unchanged', () => {
    expect(normaliseProfile({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 })).toEqual({
      diet: 'veg',
      allergens: [],
      unknownAllergens: [],
      city: 'Bengaluru',
      budget: 500,
      notes: null,
    });
  });

  it('gives an empty object the least restrictive profile', () => {
    expect(normaliseProfile({})).toEqual({
      diet: 'nonveg',
      allergens: [],
      unknownAllergens: [],
      city: null,
      budget: null,
      notes: null,
    });
  });

  it('accepts a profile wrapped one level deep', () => {
    expect(normaliseProfile({ profile: { diet: 'jain', allergens: ['egg'], budget: 300 } })).toMatchObject({
      diet: 'jain',
      allergens: ['egg'],
      budget: 300,
    });
  });

  it.each([
    [{ diet_preference: 'jain' }, { diet: 'jain' }],
    [{ dietType: 'veg' }, { diet: 'veg' }],
    [{ alergens: ['peanut'] }, { allergens: ['peanut'] }],
    [{ food_allergies: 'dairy' }, { allergens: ['dairy'] }],
    [{ 'Monthly Budget (INR)': '900' }, { budget: 900 }],
  ])('recognises the key in %j', (input, expected) => {
    expect(normaliseProfile(input)).toMatchObject(expected);
  });

  it.each([
    [{ dite: 'veg' }, { diet: 'veg' }],
    [{ deit: 'jain' }, { diet: 'jain' }],
    [{ alleregens: ['peanut', 'sesame'] }, { allergens: ['peanut'], unknownAllergens: ['sesame'] }],
    [{ allergns: 'dairy' }, { allergens: ['dairy'] }],
    [{ bugdet: 450 }, { budget: 450 }],
    [{ ctiy: 'Pune' }, { city: 'Pune' }],
  ])('recognises the misspelled key in %j', (input, expected) => {
    expect(normaliseProfile(input)).toMatchObject(expected);
  });

  it.each([
    [{ date: 'veg' }, { diet: 'nonveg' }],
    [{ gadget: 'phone 12' }, { budget: null }],
    [{ civic: 'Pune' }, { city: null }],
  ])('does not mistake an unrelated key for a profile field: %j', (input, expected) => {
    expect(normaliseProfile(input)).toMatchObject(expected);
  });

  it('takes the stricter statement when a field is sent more than once', () => {
    expect(
      normaliseProfile({
        diet: 'nonveg',
        dietary_preference: 'jain',
        allergens: ['peanut'],
        allergies: 'milk, sesame',
        budget: 900,
        max_budget: '400',
      }),
    ).toMatchObject({
      diet: 'jain',
      allergens: ['dairy', 'peanut'],
      unknownAllergens: ['sesame'],
      budget: 400,
    });
  });

  it.each([
    [{ data: { profile: { diet: 'jain', allergens: ['sesame'] } } }],
    [{ profiles: [{ diet: 'jain', allergens: ['sesame'] }] }],
    [{ request: { body: { user: { diet: 'jain', allergens: ['sesame'] } } } }],
  ])('finds a profile nested inside the body: %j', (input) => {
    expect(normaliseProfile(input)).toMatchObject({ diet: 'jain', unknownAllergens: ['sesame'] });
  });

  it('adds what the diet text rules out to the allergens', () => {
    expect(normaliseProfile({ diet: 'vegan', allergens: ['peanut'] })).toMatchObject({
      diet: 'veg',
      allergens: ['dairy', 'peanut', 'egg'],
    });
    expect(normaliseProfile({ diet: ['vegetarian', 'no peanuts'] })).toMatchObject({
      diet: 'veg',
      allergens: ['peanut'],
    });
  });

  describe('notes', () => {
    it.each([
      [{ vegetarian: true }, /no diet or allergens field was recognised.*vegetarian/],
      [{ is_veg: true, allergens: [] }, /no diet field was recognised.*isveg/],
      [{ diet: 'veg', restrictions: ['peanut'] }, /no allergens field was recognised.*restrictions/],
      [{ budget: 'five hundred' }, /budget was not understood/],
      [{ budget: 0 }, /budget was not understood/],
      [{ diet: 'vegan' }, /vegan/],
    ])('says what was assumed for %j', (input, expected) => {
      expect(normaliseProfile(input).notes).toMatch(expected);
    });

    it.each([
      [{ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500, name: 'someone', user_id: 7 }],
      [{ city: 'Pune', budget: 500 }],
      [{ diet: 'nonveg', allergens: 'none', budget: null }],
      [{ diet: 'jain', allergens: ['peanut'] }],
    ])('has nothing to say about %j', (input) => {
      expect(normaliseProfile(input).notes).toBeNull();
    });

    it('keeps only harmless characters of an ignored key and stays short', () => {
      const body: Record<string, unknown> = { '<script>alert(1)</script>': true };
      for (let index = 0; index < 60; index += 1) body[`unknown field number ${index}`] = 'x';
      const { notes } = normaliseProfile(body);
      expect(notes).not.toMatch(/[<>()]/);
      expect(notes?.length).toBeLessThanOrEqual(500);
    });
  });

  it('accepts differently spelled keys', () => {
    expect(
      normaliseProfile({ Diet: 'Jain', Allergies: 'peanut', Location: 'bombay', max_budget: '800' }),
    ).toMatchObject({ diet: 'jain', allergens: ['peanut'], city: 'Mumbai', budget: 800 });
  });
});
