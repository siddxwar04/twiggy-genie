import express, { type Response, Router } from 'express';
import { z } from 'zod';

import { addToCart, removeOrderConstraint, viewCart } from '../cart/cart-service.ts';
import type { Db } from '../db/client.ts';
import { MAX_LINE_QUANTITY } from '../db/schema.ts';
import { successBody } from '../envelope.ts';
import { httpStatusFor } from '../errors.ts';
import type { Logger } from '../logger.ts';
import { searchRestaurantsTool } from '../mcp/tools/search-restaurants.ts';
import { listOrders, previewOrder, trackOrder } from '../orders/order-service.ts';
import type { OrderSettings } from '../policy/lifecycle.ts';
import { NO_CONSTRAINT_REQUEST } from '../policy/requested-constraints.ts';
import { ALLERGENS } from '../policy/vocabulary.ts';
import { getMenu } from '../search/menu-service.ts';
import { currentUser, parse, requireUser, webAccountOnly } from './account-routes.ts';

// REST routes the web app uses to show and adjust the cart and to show orders. They are
// thin: each one calls the same service function as the MCP tool of the same purpose, so
// a rule cannot differ between a tool call and a button. Nothing here places or cancels
// an order: a preview only prepares a confirmation, and using it is a separate request.

const cartItemSchema = z.object({
  dish_id: z.string().max(20),
  // 0 removes the dish. The service enforces the upper limit and every other rule.
  quantity: z.number().int().min(0).max(MAX_LINE_QUANTITY),
  // true starts the order again: the person pressed "Start a new order" on a dish of another
  // restaurant. The service checks the dish first, and keeps the cart for a dish of the same restaurant.
  replace_cart: z.boolean().optional(),
});

export function commerceRoutes(db: Db, settings: OrderSettings, logger: Logger): Router {
  const router = Router();
  const json = express.json({ limit: '4kb' });
  const signedIn = requireUser(db);
  // The same flat shape as a tool result: ok, the fields, warnings, profile.
  const send = (res: Response, payload: object) => res.json(successBody(currentUser(res), payload));

  router.get('/cart', signedIn, async (_req, res) => {
    send(res, await viewCart(db, currentUser(res)));
  });

  // The + / − / remove buttons of the order ticket: set one line to an exact quantity. The
  // same route starts a new order from another restaurant when the person asks for that.
  router.post('/cart/items', signedIn, json, async (req, res) => {
    const item = parse(cartItemSchema, req.body);
    const change = {
      dishId: item.dish_id,
      quantity: item.quantity,
      mode: 'set' as const,
      replaceCart: item.replace_cart ?? false,
    };
    send(res, await addToCart(db, currentUser(res), change, NO_CONSTRAINT_REQUEST));
  });

  // The only way to loosen a cart: a person takes back one thing they said for this order.
  // Each request names exactly one of them, so removing a price limit can never also remove
  // "no dairy"; no tool does this, and an evaluation token is refused.
  router.delete('/cart/constraints/limit', signedIn, webAccountOnly, async (_req, res) => {
    send(res, await removeOrderConstraint(db, currentUser(res), { kind: 'limit' }));
  });

  router.delete('/cart/constraints/diet', signedIn, webAccountOnly, async (_req, res) => {
    send(res, await removeOrderConstraint(db, currentUser(res), { kind: 'diet' }));
  });

  router.delete('/cart/constraints/allergens/:allergen', signedIn, webAccountOnly, async (req, res) => {
    const allergen = parse(z.enum(ALLERGENS), req.params.allergen);
    send(res, await removeOrderConstraint(db, currentUser(res), { kind: 'allergen', allergen }));
  });

  // Search over REST. The query string is handed to the search_restaurants tool as its
  // arguments, so the filters are read, checked and answered by the one piece of code that
  // answers the tool: the same body, the same refusals, and no rule written a second time.
  router.get('/restaurants', signedIn, async (req, res) => {
    const context = { user: currentUser(res), db, logger, settings };
    const outcome = await searchRestaurantsTool.call(req.query, context);
    res.status(outcome.isError ? httpStatusFor(outcome.code) : 200).json(outcome.body);
  });

  // The "View menu" button: every dish of one restaurant, each marked orderable or not.
  router.get('/restaurants/:id/menu', signedIn, async (req, res) => {
    send(res, await getMenu(db, currentUser(res), String(req.params.id), NO_CONSTRAINT_REQUEST));
  });

  // The "Review order" button: the same check and the same confirmation as the preview_order tool.
  router.post('/orders/preview', signedIn, async (_req, res) => {
    send(res, await previewOrder(db, currentUser(res), NO_CONSTRAINT_REQUEST, settings));
  });

  router.get('/orders', signedIn, async (_req, res) => {
    send(res, await listOrders(db, currentUser(res), settings));
  });

  router.get('/orders/:id', signedIn, async (req, res) => {
    send(res, await trackOrder(db, currentUser(res), String(req.params.id), settings));
  });

  return router;
}
