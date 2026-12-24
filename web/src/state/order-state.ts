import type { Cart, Diet, Order, Profile, Review } from '../lib/types.ts';

// Everything the order ticket shows, and the only ways it can change. It is a plain
// function from (state, what happened) to the next state, so each rule below can be read
// and tested on its own. Every fact in it came from the server.

export interface OrderState {
  cart: Cart | null;
  loadError: string | null;
  /** Lines the server is being asked to change: dish id → the quantity the person chose. */
  busyLines: Record<string, number>;
  /** The server's reason when a change to a line was refused. */
  lineErrors: Record<string, string>;
  /** The server's code for each of those refusals: some can be offered a way forward. */
  lineErrorCodes: Record<string, string>;
  /** A line that was just removed, kept for a moment so it can be put back. */
  removed: { dishId: string; name: string; quantity: number } | null;
  review: Review | null;
  /** 2 when the server has asked for the second confirmation of a large order. */
  reviewStep: 1 | 2;
  /** Why an earlier review is no longer offered. */
  reviewNotice: 'changed' | 'expired' | null;
  action: 'idle' | 'reviewing' | 'placing' | 'cancelling';
  actionError: string | null;
  /** The order being followed, once one is placed. */
  order: Order | null;
}

export const INITIAL_ORDER_STATE: OrderState = {
  cart: null,
  loadError: null,
  busyLines: {},
  lineErrors: {},
  lineErrorCodes: {},
  removed: null,
  review: null,
  reviewStep: 1,
  reviewNotice: null,
  action: 'idle',
  actionError: null,
  order: null,
};

export type OrderAction =
  | { type: 'cart'; cart: Cart }
  | { type: 'load-failed'; message: string }
  | { type: 'line-busy'; dishId: string; quantity: number }
  | { type: 'line-failed'; dishId: string; message: string; code?: string }
  | { type: 'line-removed'; removed: OrderState['removed'] }
  | { type: 'review-started' }
  | { type: 'review-ready'; review: Review }
  | { type: 'review-dropped'; notice: OrderState['reviewNotice'] }
  | { type: 'second-step'; confirmationId: string }
  | { type: 'placing' }
  | { type: 'cancelling' }
  | { type: 'action-failed'; message: string }
  | { type: 'cancel-finished'; message: string | null }
  | { type: 'order-placed'; order: Order }
  | { type: 'order-shown'; order: Order }
  | { type: 'order-updated'; order: Order }
  | { type: 'order-cleared' };

function without<Value>(record: Record<string, Value>, key: string): Record<string, Value> {
  const { [key]: _dropped, ...rest } = record;
  return rest;
}

export function orderReducer(state: OrderState, action: OrderAction): OrderState {
  switch (action.type) {
    case 'cart': {
      // The version only ever grows. An answer older than what is on screen (two requests
      // answered out of order) ends the waiting but does not replace the newer cart.
      if (state.cart !== null && action.cart.cart_version < state.cart.cart_version) {
        return { ...state, busyLines: {} };
      }
      // A review belongs to one version of the cart. Once the cart has moved on, the server
      // would refuse that confirmation, so it is taken off the screen at once.
      const outdated = state.review !== null && state.review.cart_version !== action.cart.cart_version;
      return {
        ...state,
        cart: action.cart,
        loadError: null,
        busyLines: {},
        lineErrors: {},
        lineErrorCodes: {},
        review: outdated ? null : state.review,
        reviewStep: outdated ? 1 : state.reviewStep,
        reviewNotice: outdated ? 'changed' : state.reviewNotice,
        action: outdated ? 'idle' : state.action,
        actionError: outdated ? null : state.actionError,
      };
    }
    case 'load-failed':
      return { ...state, loadError: action.message };
    case 'line-busy':
      return {
        ...state,
        busyLines: { ...state.busyLines, [action.dishId]: action.quantity },
        lineErrors: without(state.lineErrors, action.dishId),
        lineErrorCodes: without(state.lineErrorCodes, action.dishId),
      };
    case 'line-failed':
      // The quantity goes back to what the server last said.
      return {
        ...state,
        busyLines: without(state.busyLines, action.dishId),
        lineErrors: { ...state.lineErrors, [action.dishId]: action.message },
        lineErrorCodes: action.code
          ? { ...state.lineErrorCodes, [action.dishId]: action.code }
          : without(state.lineErrorCodes, action.dishId),
      };
    case 'line-removed':
      return { ...state, removed: action.removed };
    case 'review-started':
      return { ...state, action: 'reviewing', actionError: null };
    case 'review-ready':
      // A review made for a cart older than the one on screen is already out of date.
      if (state.cart !== null && action.review.cart_version < state.cart.cart_version) {
        return { ...state, review: null, reviewStep: 1, reviewNotice: 'changed', action: 'idle' };
      }
      return {
        ...state,
        review: action.review,
        reviewStep: 1,
        reviewNotice: null,
        action: 'idle',
        actionError: null,
      };
    case 'review-dropped':
      return {
        ...state,
        review: null,
        reviewStep: 1,
        reviewNotice: action.notice,
        action: 'idle',
        actionError: null,
      };
    case 'second-step':
      // Only for the review on screen; a stray event for another confirmation changes nothing.
      if (state.review?.confirmation_id !== action.confirmationId) return { ...state, action: 'idle' };
      return { ...state, reviewStep: 2, action: 'idle', actionError: null };
    case 'placing':
      return { ...state, action: 'placing', actionError: null };
    case 'cancelling':
      return { ...state, action: 'cancelling', actionError: null };
    case 'action-failed':
      return { ...state, action: 'idle', actionError: action.message };
    case 'cancel-finished':
      return { ...state, action: 'idle', actionError: action.message };
    case 'order-placed':
      // The server says an order now exists. The review that led to it is over.
      return {
        ...state,
        order: action.order,
        review: null,
        reviewStep: 1,
        reviewNotice: null,
        action: 'idle',
        actionError: null,
      };
    case 'order-shown':
      // The person asked to see an order. A review of the current draft is left alone.
      return { ...state, order: action.order };
    case 'order-updated':
      // News about the order on screen, and only that one. A finished order stays finished:
      // an older answer that arrives late cannot bring it back to life.
      if (state.order?.order_id !== action.order.order_id) return state;
      if (!isActive(state.order) && isActive(action.order)) return state;
      return { ...state, order: action.order };
    case 'order-cleared':
      return { ...state, order: null, actionError: null };
  }
}

/** The quantity of a dish as the ticket should show it right now. */
export function quantityOf(state: OrderState, dishId: string): number {
  const chosen = state.busyLines[dishId];
  if (chosen !== undefined) return chosen;
  return state.cart?.items.find((item) => item.dish_id === dishId)?.quantity ?? 0;
}

/**
 * The rules the server is applying, for wording only: the profile plus whatever was added
 * for this order. Whether a dish is allowed is always the server's answer, never worked out
 * from this.
 */
export function rulesInForce(profile: Profile, cart: Cart | null): { diet: Diet; avoided: string[] } {
  const extra = cart?.constraints.exclude_allergens ?? [];
  return {
    diet: cart?.constraints.diet ?? profile.diet,
    avoided: [...profile.allergens, ...extra.filter((allergen) => !profile.allergens.includes(allergen))],
  };
}

export function isActive(order: Order | null): boolean {
  return order !== null && order.status !== 'DELIVERED' && order.status !== 'CANCELLED';
}
