import * as z from 'zod';

import { viewCart } from '../../cart/cart-service.ts';
import { defineTool } from '../define-tool.ts';

export const viewCartTool = defineTool({
  name: 'view_cart',
  title: 'View cart',
  description:
    "Returns the caller's current cart: restaurant, items, the total in INR computed by the server, " +
    'the cart version, and any extra constraints stored for this order. Takes no arguments. ' +
    'The cart belongs to the bearer token; one user cannot see another user’s cart.',
  input: z.object({}),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  run: (_args, { db, user }) => viewCart(db, user),
});
