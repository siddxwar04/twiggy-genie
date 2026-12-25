import * as z from 'zod';

import { getMenu } from '../../search/menu-service.ts';
import { constraintAliases, constraintRequestFrom, constraintShape } from '../constraint-arguments.ts';
import { defineTool } from '../define-tool.ts';
import { menuOutput } from '../output-shapes.ts';

export const getMenuTool = defineTool({
  name: 'get_menu',
  title: 'Get a restaurant menu',
  description:
    'Returns every dish of one restaurant with its price in INR, veg type, spice level, listed allergens and ' +
    'estimated delivery time. Each dish has "orderable" and, when it is false, "blocked_reasons" saying why ' +
    "(the caller's diet, a listed allergen, a closed restaurant, another city, or a stated limit). " +
    'Only add dishes whose "orderable" is true. "listed_allergens" (also given as "allergens") is what the catalogue lists, not a guarantee. ' +
    'Next: add_to_cart with a dish id.',
  input: z.object({
    restaurant_id: z
      .string()
      .max(40)
      .optional()
      .describe('The restaurant id from search_restaurants, for example R001.'),
    ...constraintShape,
  }),
  required: ['restaurant_id'],
  aliases: { id: 'restaurant_id', restaurant: 'restaurant_id', rid: 'restaurant_id', ...constraintAliases },
  output: menuOutput.describe(
    'One restaurant and every dish of it, each marked orderable or not for this caller.',
  ),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  run: (args, { db, user }) => getMenu(db, user, args.restaurant_id ?? '', constraintRequestFrom(args)),
});
