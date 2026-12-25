import * as z from 'zod';

import { trackOrder } from '../../orders/order-service.ts';
import { defineTool } from '../define-tool.ts';
import { orderOutput } from '../output-shapes.ts';

export const trackOrderTool = defineTool({
  name: 'track_order',
  title: 'Track an order',
  description:
    'Returns the current status of one of the caller’s orders (PLACED, ACCEPTED, PREPARING, OUT_FOR_DELIVERY, ' +
    'DELIVERED or CANCELLED), the stages reached so far with their times in UTC, the items and total as ordered, ' +
    'the estimated minutes remaining, and whether it can still be cancelled. Without an order_id it returns ' +
    'the caller’s most recent order.',
  input: z.object({
    order_id: z
      .string()
      .max(80)
      .optional()
      .describe('The order_id returned by place_order. Leave it out for the caller’s most recent order.'),
  }),
  aliases: { id: 'order_id', order: 'order_id', order_number: 'order_id', order_no: 'order_id' },
  output: orderOutput.describe('The order as it is at this moment.'),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  // An empty string is how some clients send "no value"; it is read as no id, not as a wrong one.
  run: (args, { db, user, settings }) => trackOrder(db, user, args.order_id?.trim() || undefined, settings),
});
