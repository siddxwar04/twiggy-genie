// What the empty conversation offers to begin with. The offers follow the time of day in
// India, where every restaurant in the catalogue is, and not the clock of the device: a
// person looking from another time zone is still ordering for an Indian evening.
//
// Each starter is sent as an ordinary message. It asks only for things the search can act
// on (a price limit, a delivery time, spice, vegetarian, a cuisine) and names no restaurant
// and no dish, so nothing here promises what the catalogue of a city may not have.

export type DayPart = 'breakfast' | 'lunch' | 'snack' | 'dinner' | 'late';

const IST_OFFSET_MINUTES = 330;
const MINUTES_IN_DAY = 1440;

/** The hour in India (0 to 23) at that moment. India keeps one time all year, so a fixed offset is exact. */
export function hourInIndia(now: Date): number {
  const minutes = Math.floor(now.getTime() / 60_000) + IST_OFFSET_MINUTES;
  // The second remainder keeps a moment before 1970 in the same range.
  const minuteOfDay = ((minutes % MINUTES_IN_DAY) + MINUTES_IN_DAY) % MINUTES_IN_DAY;
  return Math.floor(minuteOfDay / 60);
}

/** Breakfast from 5 am, lunch from 11 am, a snack from 4 pm, dinner from 7 pm, late night from 11 pm. */
export function dayPart(now: Date): DayPart {
  const hour = hourInIndia(now);
  if (hour >= 5 && hour < 11) return 'breakfast';
  if (hour >= 11 && hour < 16) return 'lunch';
  if (hour >= 16 && hour < 19) return 'snack';
  if (hour >= 19 && hour < 23) return 'dinner';
  return 'late';
}

export interface Welcome {
  heading: string;
  starters: string[];
}

const WELCOMES: Record<DayPart, Welcome> = {
  breakfast: {
    heading: 'Breakfast time. Some places to start:',
    starters: ['Something under ₹250', 'Vegetarian in 30 minutes', 'Not spicy, under ₹300'],
  },
  lunch: {
    heading: 'Lunch time. Some places to start:',
    starters: ['Something spicy under ₹300', 'Vegetarian under ₹300', 'Something in 30 minutes'],
  },
  snack: {
    heading: 'Time for a snack. Some places to start:',
    starters: ['Street food under ₹200', 'Dessert under ₹150', 'Something spicy in 30 minutes'],
  },
  dinner: {
    heading: 'Dinner time. Some places to start:',
    starters: [
      'South Indian for dinner',
      'Something spicy under ₹300',
      'Vegetarian, not too spicy',
      'Something under ₹350 in 40 minutes',
    ],
  },
  late: {
    heading: 'Late night. Some places to start:',
    starters: ['Something in 30 minutes', 'Dessert under ₹150', 'Vegetarian under ₹250'],
  },
};

/** The line above the starters and the starters themselves, for that moment. */
export function startersFor(now: Date): Welcome {
  return WELCOMES[dayPart(now)];
}
