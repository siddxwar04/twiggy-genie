import * as z from 'zod';

import { placeOrder } from '../../orders/order-service.ts';
import { defineTool } from '../define-tool.ts';
import { asBoolean } from '../loose-values.ts';
import { orderOutput } from '../output-shapes.ts';

export const placeOrderTool = defineTool({
  name: 'place_order',
  title: 'Place the order',
  description:
    'Places the order for a "confirmation_id" from preview_order. Call it only after the user has confirmed ' +
    'the previewed items and total, or when the task you were given clearly asks for this order. It works once: ' +
    'calling it again with the same id creates no second order and returns the existing "order_id". It is ' +
    'refused if the cart changed after the preview, if the confirmation expired, or if no confirmation is sent. ' +
    'An order above the profile budget or above 2000 rupees answers SECOND_CONFIRMATION_REQUIRED the first ' +
    'time; after the user confirms again, call it once more with the same id and "second_confirmation" true. ' +
    'Next: track_order.',
  input: z.object({
    confirmation_id: z
      .string()
      .max(200)
      .optional()
      .describe('The confirmation_id returned by preview_order.'),
    second_confirmation: z
      .preprocess(asBoolean, z.boolean())
      .optional()
      .describe(
        'true only on the second call of an order that answered SECOND_CONFIRMATION_REQUIRED, after the user confirmed again.',
      ),
  }),
  aliases: {
    confirmation_token: 'confirmation_id',
    confirmation_code: 'confirmation_id',
    confirmation: 'confirmation_id',
    confirm_id: 'confirmation_id',
    preview_id: 'confirmation_id',
    token: 'confirmation_id',
    id: 'confirmation_id',
    // Every name here is a caller saying "the user confirmed again". None of them places an
    // order by itself: the service still wants the first step recorded before it.
    confirm: 'second_confirmation',
    confirmed: 'second_confirmation',
    second_confirm: 'second_confirmation',
    double_confirm: 'second_confirmation',
    double_confirmation: 'second_confirmation',
    confirm_again: 'second_confirmation',
    user_confirmed: 'second_confirmation',
    final_confirmation: 'second_confirmation',
  },
  output: orderOutput
    .extend({
      second_confirmation_reasons: z
        .array(z.string())
        .optional()
        .describe(
          'Only on the refusal SECOND_CONFIRMATION_REQUIRED: why two steps are needed, for example OVER_PROFILE_BUDGET or ABOVE_2000. "total" is then the total awaiting the second confirmation; no order exists yet.',
        ),
    })
    .describe(
      'The order that was placed. The refusal CONFIRMATION_ALREADY_USED carries "order_id", "status" and "total" of the order that already exists.',
    ),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  // A missing confirmation_id is answered by the service with CONFIRMATION_REQUIRED, which
  // tells the caller what to do; that is why it is not listed as a required argument here.
  run: (args, { db, user, settings }) =>
    placeOrder(
      db,
      user,
      { confirmationId: args.confirmation_id ?? null, secondConfirmation: args.second_confirmation ?? false },
      settings,
    ),
});
