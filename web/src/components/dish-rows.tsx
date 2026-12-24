import { Ban, Check, Clock, Star } from 'lucide-react';

import { ALLERGEN_NOTE, allergenLine, blockedText, rupees, spiceText } from '../lib/format.ts';
import type { Diet, Dish } from '../lib/types.ts';
import { quantityOf } from '../state/order-state.ts';
import type { OrderApi } from '../state/use-order.ts';
import { DietMark, Stepper } from './ui.tsx';

// Dishes as a typeset list: one bordered block, hairlines between rows, the price in a
// column on the right. No photographs and no invented descriptions; only what the data has.

export interface DishRow {
  dish: Dish;
  /** Left out inside a menu, where the dialog's title already names the restaurant. */
  restaurant?: { id: string; name: string; cuisine: string; is_open: boolean };
}

function SpiceDots({ level }: { level: number }) {
  return (
    <span aria-hidden="true" className="ml-1 inline-flex gap-0.5 align-middle">
      {[1, 2, 3, 4, 5].map((dot) => (
        <span
          key={dot}
          className={`inline-block size-1.5 rounded-full border border-edge ${dot <= level ? 'border-ink bg-ink' : ''}`}
        />
      ))}
    </span>
  );
}

export function DishList({
  rows,
  order,
  diet,
  avoided,
  onOpenMenu,
}: {
  rows: DishRow[];
  order: OrderApi;
  diet: Diet;
  /** The allergens the person avoids; the allergen line is worded against these. */
  avoided: string[];
  onOpenMenu?: (restaurantId: string) => void;
}) {
  return (
    <div>
      <ul className="divide-y divide-line overflow-hidden rounded-[10px] border border-line bg-surface">
        {rows.map((row) => (
          <DishItem
            key={row.dish.id}
            row={row}
            order={order}
            diet={diet}
            avoided={avoided}
            onOpenMenu={onOpenMenu}
          />
        ))}
      </ul>
      <p className="mt-2 text-meta text-ink-3">{ALLERGEN_NOTE}</p>
    </div>
  );
}

function DishItem({
  row,
  order,
  diet,
  avoided,
  onOpenMenu,
}: {
  row: DishRow;
  order: OrderApi;
  diet: Diet;
  avoided: string[];
  onOpenMenu?: (restaurantId: string) => void;
}) {
  const { dish, restaurant } = row;
  const quantity = quantityOf(order.state, dish.id);
  const busy = order.state.busyLines[dish.id] !== undefined;
  const failure = order.state.lineErrors[dish.id];
  // An order is from one restaurant. This refusal is not a fault of the dish, so the row offers the way forward.
  const otherRestaurant = order.state.lineErrorCodes[dish.id] === 'CART_RESTAURANT_MISMATCH';
  const orderFrom = order.state.cart?.restaurant?.name;
  const allergens = allergenLine(dish.listed_allergens, avoided);
  // The server's verdict. A dish it marks as not orderable gets its reasons, not a button.
  const blocked = dish.orderable === false ? (dish.blocked_reasons ?? []) : [];
  const closed = restaurant?.is_open === false;
  const change = (next: number) => void order.setQuantity({ id: dish.id, name: dish.name }, next);

  return (
    <li className="animate-rise p-4 hover:bg-paper">
      <div className="flex items-baseline gap-3">
        <span className="flex min-w-0 flex-1 items-baseline gap-2">
          <span className="translate-y-0.5">
            <DietMark type={dish.veg_type} />
          </span>
          <h3 className="font-display text-dish font-medium">{dish.name}</h3>
        </span>
        <span className="price text-dish">{rupees(dish.price)}</span>
      </div>

      {restaurant && (
        <p className="mt-1 text-meta text-ink-2">
          {onOpenMenu ? (
            <button
              type="button"
              className="rounded-sm underline decoration-edge underline-offset-2 hover:decoration-ink"
              aria-label={`View the menu of ${restaurant.name}`}
              onClick={() => onOpenMenu(restaurant.id)}
            >
              {restaurant.name}
            </button>
          ) : (
            restaurant.name
          )}
          {' · '}
          {restaurant.cuisine}
        </p>
      )}

      <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-meta text-ink-2">
        <span>
          {spiceText(dish.spice_level)}
          {dish.spice_level > 0 && <SpiceDots level={dish.spice_level} />}
        </span>
        <span className="inline-flex items-center gap-1">
          <Clock size={14} aria-hidden="true" />
          about {dish.eta_minutes} min
        </span>
        {dish.rating !== undefined && (
          <span className="inline-flex items-center gap-1">
            <Star size={14} aria-hidden="true" />
            dish rated {dish.rating}
          </span>
        )}
        {diet === 'jain' && dish.jain_friendly && <span>Jain-friendly (listed)</span>}
      </p>

      <div className="mt-2 flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0 flex-1 text-meta">
          {blocked.length > 0 ? (
            blocked.map((reason) => (
              <p key={reason.code} className="flex items-start gap-1 text-danger">
                <Ban size={16} className="mt-px shrink-0" aria-hidden="true" />
                {blockedText(reason, diet)}
              </p>
            ))
          ) : (
            <p className={allergens.conflict ? 'flex items-start gap-1 text-danger' : 'text-ink-2'}>
              {allergens.conflict && <Ban size={16} className="mt-px shrink-0" aria-hidden="true" />}
              {allergens.text}
            </p>
          )}
        </div>

        {blocked.length > 0 ? null : closed ? (
          <p className="text-meta text-ink-3">Restaurant closed — not taking orders</p>
        ) : quantity > 0 ? (
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1 text-meta text-ok">
              <Check size={14} aria-hidden="true" />
              In order
            </span>
            <Stepper name={dish.name} quantity={quantity} busy={busy} onChange={change} />
          </div>
        ) : (
          <button
            type="button"
            className="btn btn-secondary btn-small min-w-[72px]"
            aria-disabled={busy}
            aria-label={`Add ${dish.name}, ${rupees(dish.price)}${restaurant ? `, from ${restaurant.name}` : ''}`}
            onClick={() => !busy && change(1)}
          >
            {busy ? 'Adding…' : 'Add'}
          </button>
        )}
      </div>

      {failure && otherRestaurant && (
        <div className="mt-3 flex flex-col gap-3 rounded-lg border border-line bg-paper p-3 text-meta sm:flex-row sm:items-center sm:justify-between">
          <p className="min-w-0 text-ink-2 sm:flex-1">
            Your order has dishes from {orderFrom ?? 'another restaurant'}. One order comes from one
            restaurant.
          </p>
          <button
            type="button"
            className="btn btn-secondary btn-small"
            aria-disabled={busy}
            aria-label={`Start a new order with ${dish.name}. This empties your current order.`}
            onClick={() => !busy && void order.setQuantity({ id: dish.id, name: dish.name }, 1, true)}
          >
            Start a new order with this
          </button>
        </div>
      )}
      {failure && !otherRestaurant && (
        <p className="mt-2 flex items-start gap-1 text-meta text-danger">
          <Ban size={16} className="mt-px shrink-0" aria-hidden="true" />
          <span>Not changed. {failure}</span>
        </p>
      )}
    </li>
  );
}

/** Three quiet bars in the shape of a row, shown while dishes are being fetched. */
export function DishSkeleton({ rows = 3 }: { rows?: number }) {
  return (
    <ul className="divide-y divide-line rounded-[10px] border border-line bg-surface" aria-hidden="true">
      {Array.from({ length: rows }, (_, row) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: identical placeholder rows that never reorder
        <li key={row} className="flex h-[104px] flex-col justify-center gap-3 p-4">
          <span className="skeleton h-4 w-2/5" />
          <span className="skeleton h-3 w-3/5" />
          <span className="skeleton h-3 w-[30%]" />
        </li>
      ))}
    </ul>
  );
}
