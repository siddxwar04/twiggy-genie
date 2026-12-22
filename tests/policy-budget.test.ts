import { describe, expect, it } from 'vitest';

import { secondConfirmationReasons, totalOf, withinStatedLimit } from '../src/policy/budget.ts';

describe('invariant 6: totalOf', () => {
  it('is the sum of price × quantity', () => {
    expect(
      totalOf([
        { unitPrice: 90, quantity: 2 },
        { unitPrice: 150, quantity: 1 },
        { unitPrice: 80, quantity: 3 },
      ]),
    ).toBe(570);
  });

  it('is zero for an empty cart', () => {
    expect(totalOf([])).toBe(0);
  });
});

describe('invariant 11: withinStatedLimit', () => {
  it.each([
    [299, 300, true],
    [300, 300, true],
    [301, 300, false],
    [5000, null, true],
    [0, 1, true],
  ])('total %i against limit %s → %s', (total, limit, expected) => {
    expect(withinStatedLimit(total, limit)).toBe(expected);
  });
});

describe('invariant 10: secondConfirmationReasons', () => {
  it.each([
    [1999, null, []],
    [2000, null, []],
    [2001, null, ['ABOVE_2000']],
    [500, 500, []],
    [501, 500, ['OVER_PROFILE_BUDGET']],
    [2001, 500, ['OVER_PROFILE_BUDGET', 'ABOVE_2000']],
    [2001, 5000, ['ABOVE_2000']],
    [4000, 5000, ['ABOVE_2000']],
    [0, 500, []],
  ] as const)('total %i with profile budget %s → %j', (total, budget, expected) => {
    expect(secondConfirmationReasons(total, budget)).toEqual(expected);
  });

  it('depends on the total, not on how many items make it', () => {
    expect(secondConfirmationReasons(2001, null)).toEqual(secondConfirmationReasons(1 * 2001, null));
  });
});
