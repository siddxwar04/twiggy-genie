import type { Menu, RestaurantResult, ResultBlock } from './types.ts';

// Turns the `results` events of one reply into the blocks of rows the conversation draws.
// A search that matched nothing comes with the server's labelled alternatives; those are
// drawn too, under a line that says what they are, so there is always something to add.

/** How many groups of alternatives are drawn for one search. */
const ALTERNATIVE_GROUPS_SHOWN = 2;

/**
 * What the line above a group of alternatives says. The server names how the search was
 * widened (`relaxed`); a kind this app does not know is shown with the server's own note.
 */
export function alternativeLabel(relaxed: string, note: string): string {
  if (relaxed === 'query_words') return 'No exact match. These fit some of your words:';
  if (relaxed === 'filters') return 'No exact match. Without the limits of this search:';
  if (relaxed === 'cuisine') return 'No exact match. Other dishes from the same cuisine:';
  if (relaxed === 'cheapest') return 'No exact match. The lowest-priced dishes that fit your profile:';
  return note;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function blocksOf(tool: string, data: Record<string, unknown>): ResultBlock[] {
  const restaurants = Array.isArray(data.restaurants) ? (data.restaurants as RestaurantResult[]) : [];
  const menu =
    tool === 'get_menu' && data.restaurant && Array.isArray(data.dishes) ? (data as unknown as Menu) : null;
  const totalCount = typeof data.total_count === 'number' ? data.total_count : null;
  const found: ResultBlock = { tool, restaurants, menu, totalCount, note: null };
  if (menu || restaurants.length > 0 || !Array.isArray(data.alternatives)) return [found];

  const groups = data.alternatives
    .filter(isRecord)
    .filter((group) => Array.isArray(group.restaurants) && group.restaurants.length > 0)
    .slice(0, ALTERNATIVE_GROUPS_SHOWN)
    .map(
      (group): ResultBlock => ({
        tool,
        restaurants: group.restaurants as RestaurantResult[],
        menu: null,
        totalCount: null,
        note: alternativeLabel(String(group.relaxed ?? ''), String(group.note ?? '')),
      }),
    );
  return [found, ...groups];
}

/**
 * The blocks of a reply after one more `results` event. Alternatives belong to the search
 * they came with: when a later search or menu arrives, the earlier alternatives are taken
 * off, so a reply never shows "no exact match" above rows that a later search did match.
 */
export function withResults(
  earlier: readonly ResultBlock[],
  tool: string,
  data: Record<string, unknown>,
): ResultBlock[] {
  return [...earlier.filter((block) => block.note === null), ...blocksOf(tool, data)];
}
