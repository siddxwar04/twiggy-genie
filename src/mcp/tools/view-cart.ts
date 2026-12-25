import * as z from 'zod';

import { viewCart } from '../../cart/cart-service.ts';
import { defineTool } from '../define-tool.ts';
import { cartOutput } from '../output-shapes.ts';

export const viewCartTool = defineTool({
  name: 'view_cart',
  title: 'View cart',
  description:
    "Returns the caller's current cart: restaurant, items, the total in INR computed by the server, " +
    'the cart version, and any extra constraints stored for this order. Takes no arguments. ' +
    'The cart belongs to the bearer token; one user cannot see another user’s cart.',
  input: z.object({}),
  output: cartOutput.describe('The cart of the caller as it is now, with the total computed by the server.'),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  run: (_args, { db, user }) => viewCart(db, user),
});
