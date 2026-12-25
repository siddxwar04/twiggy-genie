import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';

import { ApiError, api, openOrderEvents } from '../lib/api.ts';
import {
  type OrderRule,
  orderRulePath,
  orderRuleRemoved,
  plural,
  rupees,
  STATUS_LABEL,
} from '../lib/format.ts';
import { followOrder } from '../lib/order-stream.ts';
import type { Cart, Order, Review } from '../lib/types.ts';
import { INITIAL_ORDER_STATE, isActive, orderReducer, quantityOf } from './order-state.ts';

// The order ticket's connection to the server. Buttons call the functions here; the chat
// hands over what its events carry. Both end in the same reducer, so the ticket looks the
// same whichever way a change was made.

const UNDO_MS = 6000;
const SECOND_LOOK_MS = 2500;

const reasonOf = (error: unknown) =>
  error instanceof ApiError ? error.message : 'Something went wrong. Please try again.';

/** True when a request may have been carried out although no usable answer came back. */
const outcomeUnknown = (error: unknown) =>
  !(error instanceof ApiError) || error.code === 'NETWORK' || error.status >= 500;

const orderPath = (orderId: string) => `/orders/${encodeURIComponent(orderId)}`;

function cartSummary(cart: Cart): string {
  const count = cart.items.reduce((sum, item) => sum + item.quantity, 0);
  return count === 0
    ? 'Your order is empty.'
    : `Order total ${rupees(cart.total)}, ${plural(count, 'item')}.`;
}

/**
 * How an order fetched from the server is taken in:
 * - `placed`: it was just created, so the review that led to it is over;
 * - `shown`: the person asked to see it; a review of the current draft stays;
 * - `updated`: fresh news about the order already on screen, and nothing else.
 */
type Arrival = 'placed' | 'shown' | 'updated';
const ARRIVAL = { placed: 'order-placed', shown: 'order-shown', updated: 'order-updated' } as const;

type Timer = ReturnType<typeof setTimeout> | undefined;

export function useOrder(announce: (text: string) => void, alert: (text: string) => void) {
  const [state, dispatch] = useReducer(orderReducer, INITIAL_ORDER_STATE);
  // The newest state, for functions that run after an await.
  const latest = useRef(state);
  latest.current = state;

  const refreshCart = useCallback(async () => {
    try {
      dispatch({ type: 'cart', cart: await api<Cart>('GET', '/cart') });
    } catch (error) {
      dispatch({ type: 'load-failed', message: reasonOf(error) });
    }
  }, []);

  /** Fetches one order in full. The ticket never shows an order from a partial answer. */
  const trackOrder = useCallback(async (orderId: string, arrival: Arrival = 'shown') => {
    try {
      dispatch({ type: ARRIVAL[arrival], order: await api<Order>('GET', orderPath(orderId)) });
    } catch (error) {
      if (arrival !== 'updated') dispatch({ type: 'action-failed', message: reasonOf(error) });
    }
  }, []);

  // Orders this page has already shown, so one the person put away is not brought back.
  const shown = useRef(new Set<string>());
  if (state.order) shown.current.add(state.order.order_id);

  /**
   * Asks the server where things stand: the cart, and an order on its way that this page
   * has not shown yet. Used on arrival and whenever an answer may have been lost.
   */
  const resync = useCallback(async () => {
    await refreshCart();
    try {
      const { orders } = await api<{ orders: Order[] }>('GET', '/orders');
      const newest = orders[0];
      if (newest && isActive(newest) && !shown.current.has(newest.order_id)) {
        await trackOrder(newest.order_id, 'placed');
      }
    } catch {
      // The cart call above already reports a server that cannot be reached.
    }
  }, [refreshCart, trackOrder]);

  /** The same, and once more a little later: the server may still be finishing the request. */
  const secondLook = useRef<Timer>(undefined);
  const resyncSoon = useCallback(() => {
    void resync();
    clearTimeout(secondLook.current);
    secondLook.current = setTimeout(() => void resync(), SECOND_LOOK_MS);
  }, [resync]);
  // A second look still waiting when the person signs out or leaves is dropped.
  useEffect(() => () => clearTimeout(secondLook.current), []);

  // On arrival, and whenever the connection comes back.
  useEffect(() => {
    void resync();
    const onOnline = () => void resync();
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [resync]);

  // An order on its way is followed on the server's event stream: the server sends each
  // change of status as it happens, and the ticket shows what it sent.
  const orderId = state.order?.order_id;
  const following = isActive(state.order);
  const lastStatus = useRef<string | null>(null);
  /** True while the stream has been down for a while and the status may be a little old. */
  const [trackingBehind, setTrackingBehind] = useState(false);
  useEffect(() => {
    if (!orderId || !following) return;
    const follower = followOrder({
      open: (signal) => openOrderEvents(orderId, signal),
      onOrder: (order) => dispatch({ type: 'order-updated', order }),
      onBehind: setTrackingBehind,
      ask: () => void trackOrder(orderId, 'updated'),
    });
    window.addEventListener('online', follower.retryNow);
    return () => {
      window.removeEventListener('online', follower.retryNow);
      follower.stop();
      setTrackingBehind(false);
    };
  }, [orderId, following, trackOrder]);
  useEffect(() => {
    const status = state.order?.status ?? null;
    if (status && lastStatus.current && status !== lastStatus.current) {
      announce(`Order status: ${STATUS_LABEL[status].toLowerCase()}.`);
    }
    lastStatus.current = status;
  }, [state.order?.status, announce]);

  // A review is good for ten minutes. When its time is up it leaves the screen.
  const expiresAt = state.review?.expires_at;
  useEffect(() => {
    if (!expiresAt) return;
    const wait = new Date(expiresAt).getTime() - Date.now();
    // A review that looks expired on arrival means this device's clock is off. The server
    // keeps the time; it will refuse the confirmation if it really is too old.
    if (wait <= 0) return;
    const timer = setTimeout(() => dispatch({ type: 'review-dropped', notice: 'expired' }), wait);
    return () => clearTimeout(timer);
  }, [expiresAt]);

  // "Removed X. Undo" stays for a few seconds.
  const removedDish = state.removed?.dishId;
  useEffect(() => {
    if (!removedDish) return;
    const timer = setTimeout(() => dispatch({ type: 'line-removed', removed: null }), UNDO_MS);
    return () => clearTimeout(timer);
  }, [removedDish]);

  /**
   * Sets one line to an exact quantity (0 removes it). The number changes at once; the total
   * waits for the server. With `startAgain` the order is emptied first: the person chose to
   * switch to this dish's restaurant.
   */
  const setQuantity = useCallback(
    async (dish: { id: string; name: string }, quantity: number, startAgain = false) => {
      const now = latest.current;
      if (now.busyLines[dish.id] !== undefined) return;
      const before = quantityOf(now, dish.id);
      dispatch({ type: 'line-busy', dishId: dish.id, quantity });
      try {
        const cart = await api<Cart>('POST', '/cart/items', {
          dish_id: dish.id,
          quantity,
          ...(startAgain ? { replace_cart: true } : {}),
        });
        dispatch({ type: 'cart', cart });
        if (startAgain) {
          dispatch({ type: 'line-removed', removed: null });
          announce(`Started a new order with ${dish.name}. ${cartSummary(cart)}`);
        } else if (quantity === 0) {
          dispatch({ type: 'line-removed', removed: { dishId: dish.id, name: dish.name, quantity: before } });
          announce(`Removed ${dish.name}. ${cartSummary(cart)}`);
        } else {
          dispatch({ type: 'line-removed', removed: null });
          announce(`${dish.name}: ${quantity} in your order. ${cartSummary(cart)}`);
        }
      } catch (error) {
        dispatch({
          type: 'line-failed',
          dishId: dish.id,
          message: reasonOf(error),
          code: error instanceof ApiError ? error.code : undefined,
        });
        alert(`${dish.name} was not changed. ${reasonOf(error)}`);
        // Without an answer the change may still have happened; show what the server has.
        if (outcomeUnknown(error)) void refreshCart();
      }
    },
    [announce, alert, refreshCart],
  );

  const undoRemove = useCallback(() => {
    const removed = latest.current.removed;
    if (removed) void setQuantity({ id: removed.dishId, name: removed.name }, removed.quantity);
  }, [setQuantity]);

  /** The "Review order" button: the server checks the whole order again and prepares a confirmation. */
  const requestReview = useCallback(async () => {
    if (latest.current.action !== 'idle') return;
    dispatch({ type: 'review-started' });
    try {
      const review = await api<Review>('POST', '/orders/preview');
      dispatch({ type: 'review-ready', review });
      // The review may have taken out a dish that no longer fits; the ticket shows the cart as it is now.
      void refreshCart();
      announce(`Review ready. Total ${rupees(review.total)}. Nothing is ordered yet.`);
    } catch (error) {
      dispatch({ type: 'action-failed', message: reasonOf(error) });
      void refreshCart();
    }
  }, [announce, refreshCart]);

  /** The "Place order" button. Whatever happens, the screen then shows what the server says. */
  const placeOrder = useCallback(async () => {
    const { review, reviewStep, action } = latest.current;
    if (!review || action !== 'idle') return;
    dispatch({ type: 'placing' });
    try {
      const order = await api<Order>('POST', '/orders/confirm', {
        confirmation_id: review.confirmation_id,
        second_confirmation: reviewStep === 2,
      });
      // The answer is the order itself; a shortened answer is completed from the server.
      if (order.restaurant) dispatch({ type: 'order-placed', order });
      else await trackOrder(order.order_id, 'placed');
      announce(`Order placed. Total ${rupees(order.total)}.`);
      void refreshCart();
    } catch (error) {
      const code = error instanceof ApiError ? error.code : '';
      if (code === 'SECOND_CONFIRMATION_REQUIRED') {
        dispatch({ type: 'second-step', confirmationId: review.confirmation_id });
        announce(`This order is ${rupees(review.total)}. Please confirm once more.`);
      } else if (code === 'CONFIRMATION_ALREADY_USED' && error instanceof ApiError) {
        // The first press did place it (a double press, or an answer lost on the way).
        await trackOrder(String(error.body.order_id), 'placed');
        void refreshCart();
      } else if (
        code === 'CONFIRMATION_STALE' ||
        code === 'CONFIRMATION_EXPIRED' ||
        code === 'CONFIRMATION_INVALID'
      ) {
        dispatch({ type: 'review-dropped', notice: code === 'CONFIRMATION_EXPIRED' ? 'expired' : 'changed' });
        alert('Order not placed. Review it again before placing.');
        void refreshCart();
      } else if (outcomeUnknown(error)) {
        // No usable answer: the order may or may not exist. Say so, and ask the server.
        dispatch({
          type: 'action-failed',
          message:
            'No answer arrived, so the order may or may not have been placed. Checking now. If this review is still here, press the button again: it cannot place a second order.',
        });
        alert('No answer arrived. The order may or may not have been placed.');
        resyncSoon();
      } else {
        dispatch({ type: 'action-failed', message: `Order not placed. ${reasonOf(error)}` });
        alert(`Order not placed. ${reasonOf(error)}`);
      }
    }
  }, [announce, alert, refreshCart, trackOrder, resyncSoon]);

  /** "Keep editing" and "Go back to my order": the review is put away; nothing was ordered. */
  const keepEditing = useCallback(() => {
    dispatch({ type: 'review-dropped', notice: null });
    announce('Not placed. Your order is still a draft.');
  }, [announce]);

  const cancelOrder = useCallback(async () => {
    const order = latest.current.order;
    if (!order || latest.current.action !== 'idle') return;
    dispatch({ type: 'cancelling' });
    try {
      const cancelled = await api<Order>('POST', `${orderPath(order.order_id)}/cancel`);
      dispatch({ type: 'cancel-finished', message: null });
      if (cancelled.restaurant) dispatch({ type: 'order-updated', order: cancelled });
      else await trackOrder(order.order_id, 'updated');
      announce('Order cancelled. Nothing will be delivered.');
    } catch (error) {
      dispatch({
        type: 'cancel-finished',
        message: outcomeUnknown(error)
          ? 'No answer arrived. The status below is the latest from the server.'
          : `Not cancelled. ${reasonOf(error)}`,
      });
      void trackOrder(order.order_id, 'updated');
    }
  }, [announce, trackOrder]);

  /**
   * Takes back one thing that was said for this order in chat: the spending limit, the stricter
   * diet, or one allergen. Only a person can do this, one named rule at a time.
   */
  const removeOrderRule = useCallback(
    async (rule: OrderRule) => {
      try {
        dispatch({
          type: 'cart',
          cart: await api<Cart>('DELETE', `/cart/constraints/${orderRulePath(rule)}`),
        });
        dispatch({ type: 'action-cleared' });
        announce(orderRuleRemoved(rule));
      } catch (error) {
        dispatch({ type: 'action-failed', message: reasonOf(error) });
      }
    },
    [announce],
  );

  const startNewOrder = useCallback(() => dispatch({ type: 'order-cleared' }), []);

  // What the chat hands over from its events.
  const fromChat = useMemo(
    () => ({
      cart: (cart: Cart) => dispatch({ type: 'cart', cart }),
      review: (review: Review) => {
        dispatch({ type: 'review-ready', review });
        // The cart may have changed since the events of this reply began; the cart the
        // server has now decides whether this review still stands.
        void refreshCart();
      },
      secondStep: (confirmationId: string) => dispatch({ type: 'second-step', confirmationId }),
      /**
       * Genie tried to add a dish of another restaurant and was refused. The dish's row gets
       * the same "Start a new order with this" button as after a press of Add: emptying an
       * order is the person's decision, never the assistant's.
       */
      otherRestaurant: (dishId: string) =>
        dispatch({
          type: 'line-failed',
          dishId,
          message: 'Your order has dishes from another restaurant.',
          code: 'CART_RESTAURANT_MISMATCH',
        }),
      /** The chat reported an order. Its event may be a summary, so the full order is fetched. */
      order: (orderId: string, arrival: 'placed' | 'shown') => void trackOrder(orderId, arrival),
    }),
    [refreshCart, trackOrder],
  );

  return {
    state,
    trackingBehind,
    refreshCart,
    resync,
    resyncSoon,
    setQuantity,
    undoRemove,
    requestReview,
    placeOrder,
    keepEditing,
    cancelOrder,
    removeOrderRule,
    startNewOrder,
    trackOrder,
    fromChat,
  };
}

export type OrderApi = ReturnType<typeof useOrder>;
