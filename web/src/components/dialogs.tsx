import { useCallback, useEffect, useState } from 'react';

import { ApiError, api } from '../lib/api.ts';
import { dayAndTime, plural, priceBand, rupees, STATUS_LABEL } from '../lib/format.ts';
import type { Diet, Menu, Order } from '../lib/types.ts';
import { isActive } from '../state/order-state.ts';
import type { OrderApi } from '../state/use-order.ts';
import { DishList, DishSkeleton } from './dish-rows.tsx';
import { Modal, Notice } from './ui.tsx';

// The two dialogs that show server lists: one restaurant's menu, and the person's orders.

const reasonOf = (error: unknown) => (error instanceof ApiError ? error.message : 'Something went wrong.');

/** Fetches once when opened, and again on "Try again". */
function useLoaded<Result>(path: string | null) {
  const [result, setResult] = useState<Result | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const load = useCallback(() => {
    if (path === null) return;
    setResult(null);
    setFailure(null);
    api<Result>('GET', path).then(setResult, (error) => setFailure(reasonOf(error)));
  }, [path]);
  useEffect(load, [load]);
  return { result: path === null ? null : result, failure, load };
}

export function MenuDialog({
  restaurantId,
  order,
  diet,
  avoided,
  onClose,
}: {
  restaurantId: string | null;
  order: OrderApi;
  diet: Diet;
  avoided: string[];
  onClose: () => void;
}) {
  const {
    result: menu,
    failure,
    load,
  } = useLoaded<Menu>(restaurantId ? `/restaurants/${encodeURIComponent(restaurantId)}/menu` : null);
  const [showAll, setShowAll] = useState(false);
  // Each menu opens showing only what fits.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when another restaurant is opened
  useEffect(() => setShowAll(false), [restaurantId]);

  const cart = order.state.cart;
  const sorted = [...(menu?.dishes ?? [])].sort((a, b) => a.name.localeCompare(b.name) || a.price - b.price);
  const fitting = sorted.filter((dish) => dish.orderable !== false);
  const hidden = sorted.length - fitting.length;
  const rows = (showAll ? sorted : fitting).map((dish) => ({ dish }));

  return (
    <Modal
      open={restaurantId !== null}
      wide
      title={menu?.restaurant.name ?? 'Menu'}
      subtitle={
        menu
          ? `${menu.restaurant.cuisine} · ${priceBand(menu.restaurant.price_band)} · restaurant rated ${menu.restaurant.rating}`
          : undefined
      }
      onClose={onClose}
      footer={
        <div className="flex items-center justify-between gap-3">
          <span className="text-ui text-ink-2">
            {cart && cart.items.length > 0
              ? `Draft · ${plural(
                  cart.items.reduce((sum, item) => sum + item.quantity, 0),
                  'item',
                )} · ${rupees(cart.total)}`
              : 'Your order is empty'}
          </span>
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Done
          </button>
        </div>
      }
    >
      {failure ? (
        <Notice tone="blocked" title="The menu could not be loaded.">
          {failure}{' '}
          <button type="button" className="font-medium underline" onClick={load}>
            Try again
          </button>
        </Notice>
      ) : !menu ? (
        <DishSkeleton rows={4} />
      ) : (
        <div className="flex flex-col gap-3">
          {!menu.restaurant.accepting_orders && (
            <Notice
              tone="caution"
              title={
                menu.restaurant.is_open
                  ? 'This restaurant is outside your city and cannot take your order.'
                  : "This restaurant is closed and isn't taking orders."
              }
            />
          )}
          <p className="text-meta text-ink-2">
            {plural(menu.orderable_count, 'dish', 'dishes')} of {menu.dish_count} fit your profile.{' '}
            {hidden > 0 && (
              <button
                type="button"
                className="font-medium text-genie underline"
                aria-expanded={showAll}
                onClick={() => setShowAll(!showAll)}
              >
                {showAll ? 'Hide the ones that do not' : `Show the ${hidden} that do not`}
              </button>
            )}
          </p>
          {rows.length > 0 ? (
            <DishList rows={rows} order={order} diet={diet} avoided={avoided} />
          ) : (
            <p className="text-ui text-ink-2">Nothing on this menu fits your profile.</p>
          )}
        </div>
      )}
    </Modal>
  );
}

export function OrdersDialog({
  open,
  order,
  onClose,
}: {
  open: boolean;
  order: OrderApi;
  onClose: () => void;
}) {
  const { result, failure, load } = useLoaded<{ orders: Order[] }>(open ? '/orders' : null);

  return (
    <Modal open={open} title="Your orders" onClose={onClose}>
      {failure ? (
        <Notice tone="blocked" title="Your orders could not be loaded.">
          {failure}{' '}
          <button type="button" className="font-medium underline" onClick={load}>
            Try again
          </button>
        </Notice>
      ) : !result ? (
        <div className="flex flex-col gap-3" aria-hidden="true">
          <span className="skeleton h-12 w-full" />
          <span className="skeleton h-12 w-full" />
        </div>
      ) : result.orders.length === 0 ? (
        <p className="text-ui text-ink-2">No orders yet. Your placed orders will appear here.</p>
      ) : (
        <ul className="divide-y divide-line">
          {result.orders.map((past) => (
            <li key={past.order_id} className="flex items-center gap-3 py-3">
              <div className="min-w-0 flex-1">
                <p className="font-display text-dish font-medium">{past.restaurant?.name}</p>
                <p className="text-meta text-ink-2">
                  {past.placed_at ? dayAndTime(past.placed_at) : ''} ·{' '}
                  <span className="price">{rupees(past.total)}</span> · {STATUS_LABEL[past.status]}
                </p>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-small"
                aria-label={`${isActive(past) ? 'Track' : 'View'} the order from ${past.restaurant?.name}`}
                onClick={() => {
                  void order.trackOrder(past.order_id);
                  onClose();
                }}
              >
                {isActive(past) ? 'Track' : 'View'}
              </button>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}
