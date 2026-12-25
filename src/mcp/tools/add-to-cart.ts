import * as z from 'zod';

import { addToCart } from '../../cart/cart-service.ts';
import { constraintAliases, constraintRequestFrom, constraintShape } from '../constraint-arguments.ts';
import { defineTool } from '../define-tool.ts';
import { asBoolean, asLowerCase, asNumber } from '../loose-values.ts';
import { cartOutput } from '../output-shapes.ts';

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
      .preprocess(asLowerCase, z.enum(['add', 'set', 'remove']))
      .optional()
      .describe(
        '"add" (default) adds to the quantity already in the cart. "set" replaces it; "set" with quantity 0, or "remove", takes the dish out.',
      ),
    replace_cart: z
      .preprocess(asBoolean, z.boolean())
      .optional()
      .describe(
        "true starts the order again at this dish's restaurant, dropping the dishes of the other restaurant in the cart. Send it only after CART_RESTAURANT_MISMATCH and only when the user agreed. It never applies to a dish of the restaurant already in the cart, or to a removal: the other dishes are kept. Stored constraints are kept.",
      ),
    ...constraintShape,
  }),
  required: ['dish_id'],
  aliases: {
    id: 'dish_id',
    item_id: 'dish_id',
    menu_item_id: 'dish_id',
    product_id: 'dish_id',
    dish: 'dish_id',
    item: 'dish_id',
    qty: 'quantity',
    count: 'quantity',
    amount: 'quantity',
    units: 'quantity',
    action: 'mode',
    operation: 'mode',
    ...constraintAliases,
  },
  output: cartOutput.describe('The cart after the change, with the total computed by the server.'),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  run: (args, { db, user }) =>
    addToCart(
      db,
      user,
      {
        dishId: args.dish_id ?? '',
        // "remove" is another way to write "set to 0".
        quantity: args.mode === 'remove' ? 0 : (args.quantity ?? 1),
        mode: args.mode === 'remove' ? 'set' : (args.mode ?? 'add'),
        replaceCart: args.replace_cart ?? false,
      },
      constraintRequestFrom(args),
    ),
});
