import { describe, expect, it } from 'vitest';

import {
  centroid,
  DELIVERY_POINT_MAX_KM,
  deliveryDestination,
  deliveryPointProblem,
  distanceKm,
  ETA_BASIS,
  ETA_BASIS_DELIVERY_POINT,
  etaMinutes,
  roundDeliveryPoint,
} from '../src/policy/eta.ts';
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

describe('deliveryDestination: where the travel part of an estimate ends', () => {
  const restaurant = { city: 'Bengaluru', lat: 12.9716, lng: 77.5946 } as const;
  const centre = { lat: 12.98, lng: 77.6 };
  const home = { lat: 12.935, lng: 77.625 };

  it('is the customer’s own point for a restaurant in the customer’s city', () => {
    const destination = deliveryDestination(restaurant, { city: 'Bengaluru', location: home }, centre);
    expect(destination).toEqual({ point: home, basis: ETA_BASIS_DELIVERY_POINT });
    expect(etaMinutes(15, restaurant, destination.point)).toBe(etaMinutes(15, restaurant, home));
    expect(etaMinutes(15, restaurant, destination.point)).not.toBe(etaMinutes(15, restaurant, centre));
  });

  it('makes the estimate the preparation time alone for a customer at the restaurant’s own coordinates', () => {
    const atTheDoor = { lat: restaurant.lat, lng: restaurant.lng };
    const destination = deliveryDestination(restaurant, { city: 'Bengaluru', location: atTheDoor }, centre);
    expect(etaMinutes(15, restaurant, destination.point)).toBe(15);
  });

  it('falls back to the centre of the restaurant’s city for a customer without a point', () => {
    const destination = deliveryDestination(restaurant, { city: 'Bengaluru', location: null }, centre);
    expect(destination).toEqual({ point: centre, basis: ETA_BASIS });
  });

  it('falls back to the centre for a restaurant in another city, whatever point the customer has', () => {
    // An evaluation token may look at another city; its point is hundreds of kilometres away.
    const mumbai = { city: 'Mumbai', lat: 19.076, lng: 72.8777 } as const;
    const mumbaiCentre = { lat: 19.08, lng: 72.88 };
    const destination = deliveryDestination(mumbai, { city: 'Bengaluru', location: home }, mumbaiCentre);
    expect(destination).toEqual({ point: mumbaiCentre, basis: ETA_BASIS });
  });

  it('never uses a point of a customer who has no city', () => {
    const destination = deliveryDestination(restaurant, { city: null, location: home }, centre);
    expect(destination.point).toEqual(centre);
  });

  it('measures no travel at all when the city has no known centre', () => {
    const destination = deliveryDestination(restaurant, { city: null, location: null }, null);
    expect(etaMinutes(15, restaurant, destination.point)).toBe(15);
    expect(destination.basis).toBe(ETA_BASIS);
  });

  it('says which destination was used in one of two fixed sentences', () => {
    expect(ETA_BASIS).toBe(
      'Estimate: preparation time plus straight-line travel at 25 km/h from the restaurant to the centre of its city.',
    );
    expect(ETA_BASIS_DELIVERY_POINT).toBe(
      'Estimate: preparation time plus straight-line travel at 25 km/h from the restaurant to the delivery point saved in the profile.',
    );
  });
});

describe('roundDeliveryPoint', () => {
  it('keeps three decimal places, which is about 110 m', () => {
    expect(roundDeliveryPoint({ lat: 12.97163, lng: 77.59457 })).toEqual({ lat: 12.972, lng: 77.595 });
    expect(roundDeliveryPoint({ lat: -33.86785, lng: 151.20732 })).toEqual({ lat: -33.868, lng: 151.207 });
    expect(distanceKm({ lat: 0, lng: 0 }, { lat: 0.001, lng: 0 })).toBeCloseTo(0.111, 3);
  });

  it('moves a point by less than the distance a rider covers in a quarter of a minute', () => {
    const exact = { lat: 12.97149, lng: 77.59451 };
    const moved = distanceKm(exact, roundDeliveryPoint(exact));
    expect(moved).toBeLessThan(0.08);
    expect((moved / 25) * 60).toBeLessThan(0.25);
  });
});

describe('deliveryPointProblem', () => {
  const centre = { lat: 12.98, lng: 77.6 };
  // One degree of latitude is 111.19 km.
  const kmNorth = (km: number) => ({ lat: centre.lat + km / 111.19, lng: centre.lng });

  it('accepts a point within 60 km of the centre of the city', () => {
    expect(DELIVERY_POINT_MAX_KM).toBe(60);
    expect(deliveryPointProblem(centre, 'Bengaluru', centre)).toBeNull();
    expect(deliveryPointProblem(kmNorth(59), 'Bengaluru', centre)).toBeNull();
  });

  it('refuses a point farther away than that', () => {
    expect(deliveryPointProblem(kmNorth(61), 'Bengaluru', centre)).toBe('NOT_IN_CITY');
    expect(deliveryPointProblem({ lat: 19.076, lng: 72.8777 }, 'Bengaluru', centre)).toBe('NOT_IN_CITY');
  });

  it('refuses a point when there is no city, or no centre to check it against', () => {
    expect(deliveryPointProblem(centre, null, null)).toBe('NO_CITY');
    expect(deliveryPointProblem(centre, 'Pune', null)).toBe('CITY_NOT_SERVED');
  });
});
