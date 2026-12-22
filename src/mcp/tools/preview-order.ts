import * as z from 'zod';

import { previewOrder } from '../../orders/order-service.ts';
import { constraintAliases, constraintRequestFrom, constraintShape } from '../constraint-arguments.ts';
import { defineTool } from '../define-tool.ts';

export const previewOrderTool = defineTool({
  name: 'preview_order',
  title: 'Preview the order',
  description:
    'Checks the whole cart again (diet, listed allergens, open restaurant, stated limit) and returns the items, ' +
    'the total in INR computed by the server, an estimated delivery time and a "confirmation_id" that is valid ' +
    'for 10 minutes and only for this exact cart. Nothing is ordered. Show the items and the total to the user, ' +
    'or check them against the task you were given, before calling place_order. If ' +
    '"requires_second_confirmation" is true, placing the order will take two confirmation steps. ' +
    'Any change to the cart makes the confirmation stale. Next: place_order.',
  input: z.object({ ...constraintShape }),
  aliases: { ...constraintAliases },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  run: (args, { db, user, settings }) => previewOrder(db, user, constraintRequestFrom(args), settings),
});
