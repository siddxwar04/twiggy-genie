import { plural } from './format.ts';
import type { Memory, SpicePreference, UsualDish } from './types.ts';

// The words of the "What Genie remembers" page and of the "Your usual" row. Plain functions,
// so each sentence can be checked without a browser. Everything they word came from the server.

const DATE = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'Asia/Kolkata',
});

/** `23 Dec 2026`: the day in Indian time, whatever the device is set to. */
export function dayInIndia(iso: string): string {
  return DATE.format(new Date(iso));
}

/** The server accepts at most this many favourite cuisines; the page says so before sending. */
export const MAX_FAVOURITE_CUISINES = 5;

export const SPICE_CHOICES: { value: SpicePreference | null; label: string }[] = [
  { value: null, label: 'No preference' },
  { value: 'mild', label: 'Mild' },
  { value: 'medium', label: 'Medium' },
  { value: 'hot', label: 'Hot' },
];

/** Exactly what "Forget everything" does, said before the person confirms it. */
export const FORGET_EXPLANATION =
  'Clears your saved preferences and stops using orders placed before now. Your order history itself is kept.';

/** `ordered 3 times, last on 23 Dec 2026` */
export function orderedLine(dish: Pick<UsualDish, 'times_ordered' | 'last_ordered_at'>): string {
  return `ordered ${plural(dish.times_ordered, 'time')}, last on ${dayInIndia(dish.last_ordered_at)}`;
}

/** The one line on the welcome screen. */
export function usualRowText(dish: UsualDish): string {
  return `Your usual: ${dish.name} from ${dish.restaurant_name} · ordered ${plural(dish.times_ordered, 'time')}`;
}

/**
 * The dish the welcome screen may offer: the most ordered one the server marks as orderable
 * now. None while the memory is loading, switched off or empty, or when nothing remembered
 * can be ordered: a dish that does not fit is never given a button.
 */
export function welcomeUsual(memory: Memory | null): UsualDish | null {
  if (!memory?.memory_enabled) return null;
  return memory.inferred.usual_dishes.find((dish) => dish.orderable) ?? null;
}

/** `2 × Plain Dosa, 1 × Idli from Test Kitchen on 23 Dec 2026` */
export function lastOrderLine(last: NonNullable<Memory['inferred']['last_order']>): string {
  const items = last.items.map((item) => `${item.quantity} × ${item.name}`).join(', ');
  const from = last.restaurant.name ? ` from ${last.restaurant.name}` : '';
  return `${items}${from} on ${dayInIndia(last.placed_at)}`;
}

/** What the "From your orders" part is based on, or why it is empty. */
export function inferredNote(memory: Memory): string {
  const { based_on_orders: count, since } = memory.inferred;
  if (!memory.memory_enabled) return 'Switched off. Genie is not using your past orders.';
  if (count === 0) {
    return since
      ? `Nothing since you chose "Forget everything" on ${dayInIndia(since)}: this fills in after your next order.`
      : 'Nothing yet: this fills in after your first order.';
  }
  const scope = since ? ` placed after ${dayInIndia(since)}` : '';
  return `Worked out from ${plural(count, 'order')}${scope}. Cancelled orders are not counted.`;
}

/** The list with one value put in or taken out, in the order the server lists them. */
export function withChoice(chosen: string[], value: string, on: boolean, available: string[]): string[] {
  return available.filter((item) => (item === value ? on : chosen.includes(item)));
}
