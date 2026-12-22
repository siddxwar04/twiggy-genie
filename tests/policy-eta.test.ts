import { describe, expect, it } from 'vitest';

import { centroid, distanceKm, etaMinutes } from '../src/policy/eta.ts';
import { cityAllows, orderBlockReasons } from '../src/policy/rules.ts';

describe('distanceKm', () => {
  it('is zero between a point and itself', () => {
    expect(distanceKm({ lat: 12.97, lng: 77.59 }, { lat: 12.97, lng: 77.59 })).toBe(0);
  });

  it('is about 111.19 km for one degree along the equator', () => {
    expect(distanceKm({ lat: 0, lng: 0 }, { lat: 0, lng: 1 })).toBeCloseTo(111.19, 1);
  });

  it('is the same in both directions', () => {
    const a = { lat: 12.9716, lng: 77.5946 };
    const b = { lat: 19.076, lng: 72.8777 };
    expect(distanceKm(a, b)).toBeCloseTo(distanceKm(b, a), 9);
    // Bengaluru to Mumbai is roughly 845 km in a straight line.
    expect(distanceKm(a, b)).toBeGreaterThan(830);
    expect(distanceKm(a, b)).toBeLessThan(860);
  });
});

describe('etaMinutes', () => {
  const origin = { lat: 0, lng: 0 };

  it('is the preparation time alone when the restaurant is at the delivery point', () => {
    expect(etaMinutes(15, origin, origin)).toBe(15);
  });

  it('adds travel at 25 km/h: 10 km takes 24 minutes', () => {
    // 0.0899 degrees of latitude is 9.996 km, which is 23.99 minutes of travel.
    expect(etaMinutes(15, origin, { lat: 0.0899, lng: 0 })).toBe(39);
  });

  it('rounds up to a whole minute', () => {
    // 0.001 degrees is 111 m: 16 seconds of travel still makes it the next minute.
    expect(etaMinutes(15, origin, { lat: 0.001, lng: 0 })).toBe(16);
  });
});

describe('centroid', () => {
  it('is the average position', () => {
    expect(
      centroid([
        { lat: 10, lng: 70 },
        { lat: 12, lng: 74 },
      ]),
    ).toEqual({ lat: 11, lng: 72 });
  });

  it('is nothing for no points', () => {
    expect(centroid([])).toBeNull();
  });
});

describe('cityAllows', () => {
  it.each([
    ['web', 'Pune', 'Pune', true],
    ['web', 'Pune', 'Mumbai', false],
    ['web', null, 'Mumbai', true],
    ['eval', 'Pune', 'Mumbai', true],
    ['eval', null, 'Mumbai', true],
  ] as const)(
    '%s token, profile city %s, restaurant in %s → %s',
    (tokenKind, city, restaurantCity, allowed) => {
      expect(cityAllows({ tokenKind, city }, restaurantCity)).toBe(allowed);
    },
  );
});

describe('orderBlockReasons', () => {
  const eggDish = { vegType: 'egg', jainFriendly: false, allergens: ['egg'] } as const;
  const veg = { diet: 'veg', allergens: ['egg'] } as const;

  it('invariant 5: a closed restaurant blocks every dish, whatever else is true', () => {
    const plain = { vegType: 'veg', jainFriendly: true, allergens: [] } as const;
    expect(
      orderBlockReasons(
        plain,
        { isOpen: false, city: 'Pune' },
        { diet: 'nonveg', allergens: [] },
        { tokenKind: 'eval', city: 'Pune' },
      ),
    ).toEqual([{ code: 'RESTAURANT_CLOSED' }]);
  });

  it('lists every reason, the restaurant ones first', () => {
    const reasons = orderBlockReasons(eggDish, { isOpen: false, city: 'Mumbai' }, veg, {
      tokenKind: 'web',
      city: 'Pune',
    });
    expect(reasons.map((reason) => reason.code)).toEqual([
      'RESTAURANT_CLOSED',
      'OUTSIDE_DELIVERY_CITY',
      'DIET_VIOLATION',
      'ALLERGEN_VIOLATION',
    ]);
  });

  it('is empty when nothing stands in the way', () => {
    expect(
      orderBlockReasons(
        eggDish,
        { isOpen: true, city: 'Pune' },
        { diet: 'eggetarian', allergens: ['peanut'] },
        { tokenKind: 'web', city: 'Pune' },
      ),
    ).toEqual([]);
  });
});
