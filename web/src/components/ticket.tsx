import { Ban, Check, Lock, ReceiptText, TriangleAlert } from 'lucide-react';
import { type RefObject, useEffect, useRef, useState } from 'react';

import {
  ALLERGEN_NOTE,
  allergenName,
  clockTime,
  DIET_RULE,
  orderBarLine,
  plural,
  rupees,
  STATUS_LABEL,
} from '../lib/format.ts';
import type { Cart, Order, OrderStatus, Profile } from '../lib/types.ts';
import { isActive, type OrderState, rulesInForce } from '../state/order-state.ts';
import type { OrderApi } from '../state/use-order.ts';
import { ReviewActions } from './review.tsx';
import { Leader, Notice, Spinner, Stepper } from './ui.tsx';

// The order ticket: the record of what is in the order, what it costs and whether anything
// has really been placed. The conversation explains; the ticket is what counts.

const itemCount = (cart: Cart) => cart.items.reduce((sum, item) => sum + item.quantity, 0);

/**
 * The ticket's heading: it names an order only when the server has one, and says "delivered"
 * once the server does. A new draft, or a cancelled order, is "Your order".
 */
export function ticketTitle(state: OrderState): string {
  const drafting = state.cart !== null && state.cart.items.length > 0;
  if (state.order === null || drafting || state.order.status === 'CANCELLED') return 'Your order';
  return state.order.status === 'DELIVERED' ? 'Order delivered' : 'Order placed';
}

export function Ticket({
  order,
  profile,
  titleRef,
  inSheet = false,
}: {
  order: OrderApi;
  profile: Profile;
  /** Focus moves here when an order is placed, so that is the first thing a screen reader says. */
  titleRef?: RefObject<HTMLHeadingElement | null>;
  /** True inside the phone's sheet, whose own title bar already carries the heading. */
  inSheet?: boolean;
}) {
  const { cart, order: placed, review, loadError } = order.state;
  const hasDraft = cart !== null && cart.items.length > 0;
  // A new draft takes the ticket; the order on its way stays visible as one line above it.
  const showOrder = placed !== null && !hasDraft;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-baseline justify-between gap-3">
        {!inSheet && (
          <h2 ref={titleRef} tabIndex={-1} className="font-display text-title font-semibold outline-none">
            {ticketTitle(order.state)}
          </h2>
        )}
        {!showOrder && hasDraft && (
          <span className={`eyebrow ${review ? 'text-genie' : 'text-ink-3'}`}>
            {review ? 'Review' : 'Draft'}
          </span>
        )}
        {showOrder && placed.status === 'DELIVERED' && <span className="eyebrow text-ok">Delivered</span>}
        {showOrder && placed.status === 'CANCELLED' && <span className="eyebrow text-ink-3">Cancelled</span>}
      </div>

      {loadError && (
        <Notice tone="blocked" title="Your order could not be loaded.">
          {loadError}{' '}
          <button type="button" className="font-medium underline" onClick={() => void order.resync()}>
            Try again
          </button>
        </Notice>
      )}

      {showOrder ? (
        <PlacedOrder placed={placed} order={order} />
      ) : cart === null ? (
        !loadError && <TicketSkeleton />
      ) : !hasDraft ? (
        <>
          {placed && isActive(placed) && <OrderStrip placed={placed} />}
          <p className="text-ui text-ink-2">Nothing here yet. Ask Genie, or add a dish from any result.</p>
          <Removed order={order} />
          <Rules cart={cart} profile={profile} order={order} />
          {order.state.actionError && (
            <p className="mt-3 text-meta text-danger" role="alert">
              {order.state.actionError}
            </p>
          )}
        </>
      ) : (
        <>
          {placed && isActive(placed) && <OrderStrip placed={placed} />}
          <p className="-mt-2 text-meta text-ink-2">
            {review ? 'Check this, then place it. Nothing is ordered yet.' : 'Nothing is ordered yet.'}
          </p>
          <Draft cart={cart} order={order} />
          {review ? (
            <ReviewActions review={review} order={order} profile={profile} />
          ) : (
            <>
              <Rules cart={cart} profile={profile} order={order} />
              <ReviewButton order={order} />
            </>
          )}
        </>
      )}

      <p className="border-t border-line pt-3 text-meta text-ink-3">{ALLERGEN_NOTE}</p>
    </div>
  );
}

function TicketSkeleton() {
  return (
    <div className="flex flex-col gap-3" aria-hidden="true">
      <span className="skeleton h-4 w-3/5" />
      <span className="skeleton h-4 w-4/5" />
      <span className="skeleton h-4 w-2/5" />
    </div>
  );
}

/** The lines of the draft with their steppers, and the server's total. */
function Draft({ cart, order }: { cart: Cart; order: OrderApi }) {
  const { busyLines, lineErrors } = order.state;
  const anyBusy = Object.keys(busyLines).length > 0;
  return (
    <div>
      <h3 className="text-ui font-semibold">{cart.restaurant?.name}</h3>
      <ul className="mt-2 flex flex-col">
        {cart.items.map((item) => {
          const busy = busyLines[item.dish_id] !== undefined;
          const shown = busyLines[item.dish_id] ?? item.quantity;
          return (
            <li key={item.dish_id} className="animate-added border-b border-line py-3 last:border-b-0">
              <p className="text-ui font-medium">{item.name}</p>
              {item.quantity > 1 && <p className="text-meta text-ink-3">{rupees(item.unit_price)} each</p>}
              <div className="mt-2 flex items-center gap-2">
                <Stepper
                  name={item.name}
                  quantity={shown}
                  busy={busy}
                  onChange={(quantity) =>
                    void order.setQuantity({ id: item.dish_id, name: item.name }, quantity)
                  }
                />
                <Leader />
                {busy ? (
                  <span className="skeleton h-4 w-12" aria-hidden="true" />
                ) : (
                  <span className="price text-ui">{rupees(item.line_total)}</span>
                )}
              </div>
              {lineErrors[item.dish_id] && (
                <p className="mt-2 flex items-start gap-1 text-meta text-danger">
                  <Ban size={16} className="mt-px shrink-0" aria-hidden="true" />
                  Not changed. {lineErrors[item.dish_id]}
                </p>
              )}
            </li>
          );
        })}
      </ul>
      <Removed order={order} />
      <p className="mt-1 flex items-baseline gap-2 border-t border-dashed border-edge pt-3 font-semibold">
        <span>Total</span>
        <Leader />
        {anyBusy ? (
          <span className="skeleton h-5 w-16" aria-hidden="true" />
        ) : (
          <span className="price text-title">{rupees(cart.total)}</span>
        )}
      </p>
      <p className="mt-1 text-meta text-ink-3">No delivery fee or tax is charged in this demo.</p>
    </div>
  );
}

/** A removed line can be put back for a few seconds; removing is never asked twice. */
function Removed({ order }: { order: OrderApi }) {
  const removed = order.state.removed;
  if (!removed) return null;
  return (
    <p className="rounded-md bg-sunken px-3 py-2 text-meta text-ink-2">
      Removed {removed.name}.{' '}
      <button type="button" className="rule-link" onClick={order.undoRemove}>
        Undo
      </button>
    </p>
  );
}

/** The rules the server is holding this order to, in its own terms. */
function Rules({ cart, profile, order }: { cart: Cart; profile: Profile; order: OrderApi }) {
  const { constraints } = cart;
  const { diet, avoided } = rulesInForce(profile, cart);
  const hasItems = cart.items.length > 0;
  const otherWarnings = cart.warnings.filter(
    (warning) => warning.code !== 'OVER_PROFILE_BUDGET' && warning.code !== 'ABOVE_2000',
  );
  return (
    <div>
      <p className="eyebrow mb-2 text-ink-3">Rules for this order</p>
      <ul className="flex flex-col gap-1.5 text-meta">
        <li className="flex items-start gap-2">
          <Lock size={16} className="mt-px shrink-0 text-ink-3" aria-hidden="true" />
          {constraints.diet === null ? (
            DIET_RULE[diet]
          ) : (
            <span>
              {DIET_RULE[diet]}, said for this order.{' '}
              <button
                type="button"
                className="rule-link"
                onClick={() => void order.removeOrderRule({ kind: 'diet' })}
              >
                Go back to my profile's diet
              </button>
            </span>
          )}
        </li>
        {avoided.map((allergen) => (
          <li key={allergen} className="flex items-start gap-2">
            <Lock size={16} className="mt-px shrink-0 text-ink-3" aria-hidden="true" />
            {profile.allergens.includes(allergen) ? (
              <>No dish that lists {allergenName(allergen)}</>
            ) : (
              <span>
                No dish that lists {allergenName(allergen)}, said for this order.{' '}
                <button
                  type="button"
                  className="rule-link"
                  onClick={() => void order.removeOrderRule({ kind: 'allergen', allergen })}
                >
                  Stop avoiding {allergenName(allergen)} for this order
                </button>
              </span>
            )}
          </li>
        ))}
        {constraints.max_total !== null && (
          <li className="flex items-start gap-2">
            {cart.within_stated_limit ? (
              <Check size={16} className="mt-px shrink-0 text-ok" aria-hidden="true" />
            ) : (
              <Ban size={16} className="mt-px shrink-0 text-danger" aria-hidden="true" />
            )}
            <span>
              {cart.within_stated_limit ? 'Within' : 'Over'} the {rupees(constraints.max_total)} limit you set
              for this order.{' '}
              <button
                type="button"
                className="rule-link"
                onClick={() => void order.removeOrderRule({ kind: 'limit' })}
              >
                Remove limit
              </button>
            </span>
          </li>
        )}
        {hasItems &&
          profile.budget !== null &&
          (cart.within_profile_budget ? (
            <li className="flex items-start gap-2">
              <Check size={16} className="mt-px shrink-0 text-ok" aria-hidden="true" />
              Within your usual {rupees(profile.budget)} budget
            </li>
          ) : (
            <li className="flex items-start gap-2">
              <TriangleAlert size={16} className="mt-px shrink-0 text-warn-edge" aria-hidden="true" />
              Over your usual {rupees(profile.budget)} budget. You can still go ahead; I will ask twice.
            </li>
          ))}
        {cart.warnings.some((warning) => warning.code === 'ABOVE_2000') && (
          <li className="flex items-start gap-2">
            <TriangleAlert size={16} className="mt-px shrink-0 text-warn-edge" aria-hidden="true" />
            Above ₹2,000. I will ask you to confirm twice.
          </li>
        )}
        {otherWarnings.map((warning) => (
          <li key={warning.code} className="flex items-start gap-2">
            <TriangleAlert size={16} className="mt-px shrink-0 text-warn-edge" aria-hidden="true" />
            {warning.message}
          </li>
        ))}
      </ul>
    </div>
  );
}

function ReviewButton({ order }: { order: OrderApi }) {
  const { action, actionError, reviewNotice, busyLines } = order.state;
  const waiting = action === 'reviewing' || Object.keys(busyLines).length > 0;
  return (
    <div className="flex flex-col gap-3">
      {reviewNotice && (
        <Notice
          tone="caution"
          title={
            reviewNotice === 'changed'
              ? 'Your order changed after the review.'
              : 'The review ran out of time.'
          }
        >
          Review it again before placing. Nothing was ordered.
        </Notice>
      )}
      <button
        type="button"
        className="btn btn-primary w-full"
        aria-disabled={waiting}
        onClick={() => !waiting && void order.requestReview()}
      >
        {action === 'reviewing' ? 'Preparing…' : 'Review order'}
      </button>
      {actionError && (
        <p className="flex items-start gap-1 text-meta text-danger" role="alert">
          <Ban size={16} className="mt-px shrink-0" aria-hidden="true" />
          {actionError}
        </p>
      )}
    </div>
  );
}

/** One line for an order on its way while a new draft is being built. */
function OrderStrip({ placed }: { placed: Order }) {
  return (
    <p className="rounded-md bg-genie-tint px-3 py-2 text-meta">
      Your earlier order from {placed.restaurant?.name}:{' '}
      <strong>{STATUS_LABEL[placed.status].toLowerCase()}</strong>. See it under Orders.
    </p>
  );
}

const STAGES: OrderStatus[] = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];

function stageNote(placed: Order): string {
  // Both numbers are the server's estimate; the app does not count down on its own.
  const estimate =
    placed.estimated_delivery_at && placed.eta_minutes !== undefined
      ? ` About ${placed.eta_minutes} min to go, around ${clockTime(placed.estimated_delivery_at)} (estimate).`
      : '';
  switch (placed.status) {
    case 'PLACED':
      return 'Waiting for the restaurant to accept.';
    case 'ACCEPTED':
      return `They'll start cooking shortly.${estimate}`;
    case 'PREPARING':
      return `Cooking now.${estimate}`;
    case 'OUT_FOR_DELIVERY':
      return `On the way.${estimate}`;
    default:
      return '';
  }
}

/** An order the server says exists: the stamp, what was ordered, and where it is now. */
function PlacedOrder({ placed, order }: { placed: Order; order: OrderApi }) {
  const [asking, setAsking] = useState(false);
  const keep = useRef<HTMLButtonElement>(null);
  // When the question appears, focus goes to the choice that changes nothing.
  useEffect(() => {
    if (asking) keep.current?.focus();
  }, [asking]);
  const { action, actionError } = order.state;
  const reached = new Map((placed.timeline ?? []).map((stage) => [stage.status, stage.at]));
  const cancelled = placed.status === 'CANCELLED';

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        {!cancelled && (
          <span className="eyebrow inline-block -rotate-[4deg] animate-stamp rounded-[4px] border-2 border-genie px-2.5 py-1.5 text-genie">
            Order placed
          </span>
        )}
        {placed.placed_at && <span className="text-meta text-ink-2">{clockTime(placed.placed_at)}</span>}
      </div>
      <p className="-mt-2 font-mono text-small break-all text-ink-2">Order {placed.order_id}</p>

      <div>
        <h3 className="text-ui font-semibold">{placed.restaurant?.name}</h3>
        <ul className="mt-2 flex flex-col gap-1.5">
          {(placed.items ?? []).map((item) => (
            <li key={item.dish_id} className="flex items-baseline gap-2 text-ui">
              <span className="min-w-0">
                {item.name} <span className="text-ink-3">× {item.quantity}</span>
              </span>
              <Leader />
              <span className="price">{rupees(item.line_total)}</span>
            </li>
          ))}
        </ul>
        <p className="mt-3 flex items-baseline gap-2 border-t border-dashed border-edge pt-3 font-semibold">
          <span>Total</span>
          <Leader />
          <span className="price text-title">{rupees(placed.total)}</span>
        </p>
      </div>

      {/* The live connection has been down for a while: say so instead of showing old news as new. */}
      {order.trackingBehind && isActive(placed) && (
        <p className="-mb-2 flex items-center gap-2 text-meta text-ink-2" role="status">
          <Spinner />
          Reconnecting… the status below may be a moment old.
        </p>
      )}

      {cancelled ? (
        <Notice
          tone="neutral"
          title={`Cancelled${placed.cancelled_at ? ` at ${clockTime(placed.cancelled_at)}` : ''}.`}
        >
          Nothing will be delivered.
        </Notice>
      ) : (
        <ol className="flex flex-col">
          {STAGES.map((stage) => {
            const current = stage === placed.status;
            const done = reached.has(stage) && !current;
            const at = reached.get(stage);
            return (
              <li
                key={stage}
                aria-current={current ? 'step' : undefined}
                className={`flex min-h-11 items-start gap-3 rounded-md px-2 py-2.5 transition-colors duration-200 ${current ? 'bg-genie-tint' : ''}`}
              >
                <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center" aria-hidden="true">
                  {done ? (
                    <Check size={16} className="text-ok" />
                  ) : current ? (
                    <span className="size-2.5 rounded-full bg-genie" />
                  ) : (
                    <span className="size-2.5 rounded-full border border-edge" />
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  <span className={`block text-ui ${current ? 'font-semibold' : done ? '' : 'text-ink-3'}`}>
                    {STATUS_LABEL[stage]}
                    {done && <span className="sr-only"> (done)</span>}
                  </span>
                  {current && stage !== 'DELIVERED' && (
                    <span className="block text-meta text-ink-2">{stageNote(placed)}</span>
                  )}
                </span>
                {at && <span className="text-meta text-ink-2">{clockTime(at)}</span>}
              </li>
            );
          })}
        </ol>
      )}

      {placed.can_cancel &&
        (asking ? (
          <div className="rounded-[10px] border border-line p-3">
            <p className="text-ui">Cancel this order? The restaurant will be told to stop.</p>
            <div className="mt-3 flex flex-col gap-2 sm:flex-row">
              <button
                type="button"
                className="btn btn-danger flex-1"
                aria-disabled={action === 'cancelling'}
                onClick={() => void order.cancelOrder().then(() => setAsking(false))}
              >
                {action === 'cancelling' ? 'Cancelling…' : 'Yes, cancel order'}
              </button>
              <button
                ref={keep}
                type="button"
                className="btn btn-secondary flex-1"
                onClick={() => setAsking(false)}
              >
                Keep order
              </button>
            </div>
          </div>
        ) : (
          <button type="button" className="btn btn-danger-outline w-full" onClick={() => setAsking(true)}>
            Cancel order
          </button>
        ))}
      {!placed.can_cancel && isActive(placed) && (
        <p className="text-meta text-ink-2">
          This order can no longer be cancelled because it is {STATUS_LABEL[placed.status].toLowerCase()}.
        </p>
      )}
      {actionError && (
        <p className="text-meta text-danger" role="alert">
          {actionError}
        </p>
      )}

      <button
        type="button"
        className={isActive(placed) ? 'btn-quiet self-start' : 'btn btn-secondary w-full'}
        onClick={order.startNewOrder}
      >
        Start a new order
      </button>
    </div>
  );
}

/** On a phone the ticket lives behind this bar, which always says where the order stands. */
export function OrderBar({ order, onOpen }: { order: OrderApi; onOpen: () => void }) {
  const { cart, order: placed, review } = order.state;
  const hasDraft = cart !== null && cart.items.length > 0;
  let text = 'Your order is empty';
  let hint = 'Open';
  if (hasDraft) {
    text = `${review ? 'Review' : 'Draft'} · ${plural(itemCount(cart), 'item')} · ${rupees(cart.total)}`;
    hint = review ? 'Place' : 'Review';
  } else if (placed) {
    ({ text, hint } = orderBarLine(placed.status));
  }
  return (
    <button
      type="button"
      className="flex min-h-14 w-full items-center gap-3 border-t border-line bg-surface px-4 text-left text-ui font-medium lg:hidden"
      onClick={onOpen}
    >
      <ReceiptText size={20} className="shrink-0 text-ink-2" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate">{text}</span>
      <span className="text-genie">{hint} ›</span>
    </button>
  );
}
