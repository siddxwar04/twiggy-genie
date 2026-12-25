import * as z from 'zod';

import { cancelOrder } from '../../orders/order-service.ts';
import { defineTool } from '../define-tool.ts';
import { orderOutput } from '../output-shapes.ts';

export const cancelOrderTool = defineTool({
  name: 'cancel_order',
  title: 'Cancel an order',
  description:
    'Cancels one of the caller’s orders. Possible while the order is PLACED, ACCEPTED or PREPARING; once it is ' +
    'OUT_FOR_DELIVERY, DELIVERED or already CANCELLED the call is refused with INVALID_STATE and the current ' +
    'status. Call it only when the user asked to cancel this order, or the task you were given clearly asks for it.',
  input: z.object({
    order_id: z.string().max(80).optional().describe('The order_id returned by place_order.'),
  }),
  required: ['order_id'],
  aliases: { id: 'order_id', order: 'order_id', order_number: 'order_id', order_no: 'order_id' },
  output: orderOutput.describe(
    'The order after it was cancelled. The refusal INVALID_STATE carries "order_id" and the "status" that prevented it.',
  ),
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  run: (args, { db, user, settings }) => cancelOrder(db, user, args.order_id ?? '', settings),
});
