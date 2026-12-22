import * as z from 'zod';

import { addToCart } from '../../cart/cart-service.ts';
import { constraintAliases, constraintRequestFrom, constraintShape } from '../constraint-arguments.ts';
import { defineTool } from '../define-tool.ts';

// Loose reading of simple values: "2" is 2, "true" is true. Anything else is left for
// the schema to refuse with a clear message.
const asNumber = (value: unknown) =>
  typeof value === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(value) ? Number(value) : value;
const asBoolean = (value: unknown) => {
  if (typeof value !== 'string') return value;
  const text = value.trim().toLowerCase();
  if (text === 'true' || text === 'yes') return true;
  if (text === 'false' || text === 'no') return false;
  return value;
};
const asLowerCase = (value: unknown) => (typeof value === 'string' ? value.trim().toLowerCase() : value);

export const addToCartTool = defineTool({
  name: 'add_to_cart',
  title: 'Add a dish to the cart',
  description:
    'Adds a dish to the caller’s cart, changes its quantity, or removes it, and returns the cart with the total ' +
    'in INR computed by the server. A cart holds dishes from one restaurant. The dish must be orderable for the ' +
    'caller: a dish that conflicts with the diet, lists an avoided allergen, or belongs to a closed restaurant is ' +
    'refused with a reason. Constraints passed here (diet, exclude_allergens, max_total) are stored for the whole ' +
    'order and can only be tightened; a dish already in the cart that no longer fits is removed and reported in ' +
    '"removed_items". Next: preview_order.',
  input: z.object({
    dish_id: z
      .string()
      .max(40)
      .optional()
      .describe('The dish id from get_menu or search_restaurants, for example D0001.'),
    quantity: z
      .preprocess(asNumber, z.number().int().min(0).max(100000))
      .optional()
      .describe('How many. Default 1. At most 100 of one dish.'),
    mode: z
      .preprocess(asLowerCase, z.enum(['add', 'set']))
      .optional()
      .describe(
        '"add" (default) adds to the quantity already in the cart. "set" replaces it; "set" with quantity 0 removes the dish.',
      ),
    replace_cart: z
      .preprocess(asBoolean, z.boolean())
      .optional()
      .describe(
        'true empties the cart first. Needed to switch to another restaurant. Stored constraints are kept.',
      ),
    ...constraintShape,
  }),
  required: ['dish_id'],
  aliases: {
    id: 'dish_id',
    item_id: 'dish_id',
    dish: 'dish_id',
    qty: 'quantity',
    count: 'quantity',
    ...constraintAliases,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  run: (args, { db, user }) =>
    addToCart(
      db,
      user,
      {
        dishId: args.dish_id ?? '',
        quantity: args.quantity ?? 1,
        mode: args.mode ?? 'add',
        replaceCart: args.replace_cart ?? false,
      },
      constraintRequestFrom(args),
    ),
});
