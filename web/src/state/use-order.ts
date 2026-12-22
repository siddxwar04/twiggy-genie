import { useCallback, useEffect, useMemo, useReducer, useRef } from 'react';

import { ApiError, api } from '../lib/api.ts';
import { plural, rupees, STATUS_LABEL } from '../lib/format.ts';
import type { Cart, Order, Review } from '../lib/types.ts';
import { INITIAL_ORDER_STATE, isActive, orderReducer, quantityOf } from './order-state.ts';

// The order ticket's connection to the server. Buttons call the functions here; the chat
// hands over what its events carry. Both end in the same reducer, so the ticket looks the
// same whichever way a change was made.

const POLL_MS = 5000;
const UNDO_MS = 6000;

const reasonOf = (error: unknown) =>
  error instanceof ApiError ? error.message : 'Something went wrong. Please try again.';

function cartSummary(cart: Cart): string {
  const count = cart.items.reduce((sum, item) => sum + item.quantity, 0);
  return count === 0
    ? 'Your order is empty.'
    : `Order total ${rupees(cart.total)}, ${plural(count, 'item')}.`;
}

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

  const trackOrder = useCallback(async (orderId: string) => {
    try {
      dispatch({ type: 'order', order: await api<Order>('GET', `/orders/${orderId}`) });
    } catch (error) {
      dispatch({ type: 'action-failed', message: reasonOf(error) });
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
      if (newest && isActive(newest) && !shown.current.has(newest.order_id))
        await trackOrder(newest.order_id);
    } catch {
      // The cart call above already reports a server that cannot be reached.
    }
  }, [refreshCart, trackOrder]);

  useEffect(() => {
    void resync();
  }, [resync]);

  // An order on its way is asked about every few seconds; the status is the server's.
  const orderId = state.order?.order_id;
  const following = isActive(state.order);
  const lastStatus = useRef<string | null>(null);
  useEffect(() => {
    if (!orderId || !following) return;
    const timer = setInterval(() => {
      api<Order>('GET', `/orders/${orderId}`)
        .then((order) => dispatch({ type: 'order', order }))
        .catch(() => undefined);
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [orderId, following]);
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
    const timer = setTimeout(
      () => dispatch({ type: 'review-dropped', notice: 'expired' }),
      Math.max(0, wait),
    );
    return () => clearTimeout(timer);
  }, [expiresAt]);

  // "Removed X. Undo" stays for a few seconds.
  const removedDish = state.removed?.dishId;
  useEffect(() => {
    if (!removedDish) return;
    const timer = setTimeout(() => dispatch({ type: 'line-removed', removed: null }), UNDO_MS);
    return () => clearTimeout(timer);
  }, [removedDish]);

  /** Sets one line to an exact quantity (0 removes it). The number changes at once; the total waits for the server. */
  const setQuantity = useCallback(
    async (dish: { id: string; name: string }, quantity: number) => {
      const now = latest.current;
      if (now.busyLines[dish.id] !== undefined) return;
      const before = quantityOf(now, dish.id);
      dispatch({ type: 'line-busy', dishId: dish.id, quantity });
      try {
        const cart = await api<Cart>('POST', '/cart/items', { dish_id: dish.id, quantity });
        dispatch({ type: 'cart', cart });
        if (quantity === 0) {
          dispatch({ type: 'line-removed', removed: { dishId: dish.id, name: dish.name, quantity: before } });
          announce(`Removed ${dish.name}. ${cartSummary(cart)}`);
        } else {
          dispatch({ type: 'line-removed', removed: null });
          announce(`${dish.name}: ${quantity} in your order. ${cartSummary(cart)}`);
        }
      } catch (error) {
        dispatch({ type: 'line-failed', dishId: dish.id, message: reasonOf(error) });
        alert(`${dish.name} was not changed. ${reasonOf(error)}`);
      }
    },
    [announce, alert],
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
      dispatch({ type: 'order', order });
      announce(`Order placed. Total ${rupees(order.total)}.`);
      void refreshCart();
    } catch (error) {
      const code = error instanceof ApiError ? error.code : '';
      if (code === 'SECOND_CONFIRMATION_REQUIRED') {
        dispatch({ type: 'second-step', confirmationId: review.confirmation_id });
        announce(`This order is ${rupees(review.total)}. Please confirm once more.`);
      } else if (code === 'CONFIRMATION_ALREADY_USED' && error instanceof ApiError) {
        // The first press did place it (a double press, or an answer lost on the way).
        await trackOrder(String(error.body.order_id));
        void refreshCart();
      } else if (
        code === 'CONFIRMATION_STALE' ||
        code === 'CONFIRMATION_EXPIRED' ||
        code === 'CONFIRMATION_INVALID'
      ) {
        dispatch({ type: 'review-dropped', notice: code === 'CONFIRMATION_EXPIRED' ? 'expired' : 'changed' });
        alert('Order not placed. Review it again before placing.');
        void refreshCart();
      } else if (code === 'NETWORK') {
        dispatch({
          type: 'action-failed',
          message:
            'The connection dropped before the answer arrived. Press the button again: it cannot place a second order.',
        });
        alert('The connection dropped. The order may not have been placed.');
      } else {
        dispatch({ type: 'action-failed', message: `Order not placed. ${reasonOf(error)}` });
        alert(`Order not placed. ${reasonOf(error)}`);
      }
    }
  }, [announce, alert, refreshCart, trackOrder]);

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
      dispatch({ type: 'order', order: await api<Order>('POST', `/orders/${order.order_id}/cancel`) });
      announce('Order cancelled. Nothing will be delivered.');
    } catch (error) {
      dispatch({ type: 'action-failed', message: `Not cancelled. ${reasonOf(error)}` });
      void trackOrder(order.order_id);
    }
  }, [announce, trackOrder]);

  /** Removes a spending limit that was set for this order in chat. Only a person can do this. */
  const removeLimit = useCallback(async () => {
    try {
      dispatch({ type: 'cart', cart: await api<Cart>('DELETE', '/cart/constraints') });
      announce('Limit removed.');
    } catch (error) {
      dispatch({ type: 'action-failed', message: reasonOf(error) });
    }
  }, [announce]);

  const startNewOrder = useCallback(() => dispatch({ type: 'order-cleared' }), []);

  // What the chat hands over from its events.
  const fromChat = useMemo(
    () => ({
      cart: (cart: Cart) => dispatch({ type: 'cart', cart }),
      review: (review: Review) => dispatch({ type: 'review-ready', review }),
      secondStep: (confirmationId: string) => dispatch({ type: 'second-step', confirmationId }),
      order: (order: Order) => {
        dispatch({ type: 'order', order });
        // The event may be a summary; the full order follows.
        void trackOrder(order.order_id);
      },
    }),
    [trackOrder],
  );

  return {
    state,
    refreshCart,
    resync,
    setQuantity,
    undoRemove,
    requestReview,
    placeOrder,
    keepEditing,
    cancelOrder,
    removeLimit,
    startNewOrder,
    trackOrder,
    fromChat,
  };
}

export type OrderApi = ReturnType<typeof useOrder>;
