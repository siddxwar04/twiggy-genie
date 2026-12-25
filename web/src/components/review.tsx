import { Check, Clock, MapPin, TriangleAlert } from 'lucide-react';
import { useEffect, useRef } from 'react';

import { allergenName, clockTime, DIET_LABEL, rupees } from '../lib/format.ts';
import type { Profile, Review } from '../lib/types.ts';
import type { OrderApi } from '../state/use-order.ts';
import { Leader } from './ui.tsx';

// The step before an order exists. Everything shown here is the server's review of the
// order; the button carries the server's total. Pressing it is the person's approval.

function CheckRow({ tone, text }: { tone: 'pass' | 'caution'; text: string }) {
  return (
    <li className={`flex items-start gap-2 text-meta ${tone === 'pass' ? 'text-ok' : 'text-warn'}`}>
      {tone === 'pass' ? (
        <Check size={16} className="mt-px shrink-0" aria-hidden="true" />
      ) : (
        <TriangleAlert size={16} className="mt-px shrink-0 text-warn-edge" aria-hidden="true" />
      )}
      <span className="text-ink">{text}</span>
    </li>
  );
}

/** The server's checks of the reviewed order, one sentence each. */
export function ReviewChecks({ review }: { review: Review }) {
  const { checks } = review;
  return (
    <ul className="flex flex-col gap-1.5">
      {/* A non-vegetarian profile has no diet rule, so there was nothing to check. */}
      {checks.diet_ok && checks.diet !== 'nonveg' && <CheckRow tone="pass" text={DIET_LABEL[checks.diet]} />}
      {checks.no_listed_allergen_conflict &&
        checks.avoided_allergens.map((allergen) => (
          <CheckRow key={allergen} tone="pass" text={`No listed ${allergenName(allergen)}`} />
        ))}
      {checks.restaurant_open && <CheckRow tone="pass" text="Restaurant is open" />}
      {checks.stated_limit !== null && checks.within_stated_limit && (
        <CheckRow tone="pass" text={`Within the ${rupees(checks.stated_limit)} limit for this order`} />
      )}
      {checks.profile_budget !== null &&
        (checks.within_profile_budget ? (
          <CheckRow tone="pass" text={`Within your usual ${rupees(checks.profile_budget)} budget`} />
        ) : (
          <CheckRow tone="caution" text={`Over your usual ${rupees(checks.profile_budget)} budget`} />
        ))}
      {review.second_confirmation_reasons.includes('ABOVE_2000') && (
        <CheckRow tone="caution" text="Above ₹2,000 — I will ask you twice" />
      )}
    </ul>
  );
}

/**
 * The server's own sentence about where the estimate was measured to: the person's delivery
 * point or the centre of the city. The app does not work that out and does not reword it;
 * a review that arrives without the sentence gets the general wording.
 */
function etaBasis(review: Review): string | null {
  const basis = review.eta_basis;
  return typeof basis === 'string' && basis !== '' ? basis : null;
}

function secondStepReason(review: Review): string {
  const reasons = review.second_confirmation_reasons;
  if (reasons.includes('ABOVE_2000')) return "That is above ₹2,000, so I'm checking once more.";
  if (reasons.includes('OVER_PROFILE_BUDGET'))
    return "That is over your usual budget, so I'm checking once more.";
  return "I'm checking once more before placing it.";
}

/** The buttons of a review: place it, or go back. A large order asks a second, separate time. */
export function ReviewActions({
  review,
  order,
  profile,
}: {
  review: Review;
  order: OrderApi;
  profile: Profile;
}) {
  const { reviewStep, action, actionError } = order.state;
  const placing = action === 'placing';
  const basis = etaBasis(review);
  const goBack = useRef<HTMLButtonElement>(null);
  const pressedHere = useRef(false);
  const place = () => {
    pressedHere.current = true;
    void order.placeOrder();
  };

  // When the second question follows a press of this button, focus goes to the choice that
  // orders nothing. A "yes" typed in the message box leaves focus where the person is typing.
  useEffect(() => {
    if (reviewStep === 2 && pressedHere.current) goBack.current?.focus();
  }, [reviewStep]);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5 text-meta text-ink-2">
        {profile.address && (
          <p className="flex items-start gap-2">
            <MapPin size={16} className="mt-px shrink-0" aria-hidden="true" />
            <span>
              Deliver to {profile.address}
              {profile.city ? `, ${profile.city}` : ''}
            </span>
          </p>
        )}
        <p className="flex items-start gap-2">
          <Clock size={16} className="mt-px shrink-0" aria-hidden="true" />
          <span>
            About {review.eta_minutes} min{basis ? `. ${basis}` : ' (an estimate: cooking time plus travel)'}
          </span>
        </p>
      </div>

      <div>
        <p className="eyebrow mb-2 text-ink-3">Checks</p>
        <ReviewChecks review={review} />
      </div>

      {reviewStep === 2 ? (
        <div className="rounded-[10px] border border-warn-edge bg-warn-bg p-4">
          <p className="flex items-center gap-2 font-display text-title font-semibold">
            <TriangleAlert size={20} className="shrink-0 text-warn-edge" aria-hidden="true" />
            <span>
              This order is <span className="price font-sans">{rupees(review.total)}</span>
            </span>
          </p>
          <p className="mt-1 text-ui">
            {secondStepReason(review)} {review.restaurant ? `From ${review.restaurant.name}.` : ''}
          </p>
          <div className="mt-4 flex flex-col gap-2 sm:flex-row">
            <button
              ref={goBack}
              type="button"
              className="btn btn-secondary flex-1"
              aria-disabled={placing}
              onClick={() => !placing && order.keepEditing()}
            >
              Go back to my order
            </button>
            <button type="button" className="btn btn-primary flex-1" aria-disabled={placing} onClick={place}>
              {placing ? 'Placing…' : `Place ${rupees(review.total)} order`}
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <button type="button" className="btn btn-primary w-full" aria-disabled={placing} onClick={place}>
            {placing ? 'Placing…' : `Place order · ${rupees(review.total)}`}
          </button>
          <div className="flex items-center justify-between gap-3">
            <button
              type="button"
              className="btn-quiet"
              aria-disabled={placing}
              onClick={() => !placing && order.keepEditing()}
            >
              Keep editing
            </button>
            <span className="text-meta text-ink-3">Review valid until {clockTime(review.expires_at)}</span>
          </div>
        </div>
      )}

      {actionError && (
        <p className="text-meta text-danger" role="alert">
          {actionError}
        </p>
      )}
    </div>
  );
}

/** The review as a card in the conversation, when Genie prepared it. */
export function ReviewCard({
  reviewId,
  order,
  profile,
}: {
  reviewId: string;
  order: OrderApi;
  profile: Profile;
}) {
  const { review } = order.state;
  if (review?.confirmation_id !== reviewId) {
    // An earlier card: placed, changed, timed out or put away. The ticket has the current state.
    return (
      <p className="text-meta text-ink-3">
        This review is closed. Your order ticket shows where things stand.
      </p>
    );
  }
  return (
    <section
      aria-label="Order review"
      className="animate-rise rounded-[10px] border border-line bg-surface p-4"
    >
      <p className="eyebrow text-genie">Review</p>
      <h3 className="mt-1 font-display text-dish font-medium">{review.restaurant?.name}</h3>
      <p className="text-meta text-ink-2">Check this, then place it. Nothing is ordered yet.</p>
      <ul className="mt-3 flex flex-col gap-1.5">
        {review.items.map((item) => (
          <li key={item.dish_id} className="flex items-baseline gap-2 text-ui">
            <span className="min-w-0">
              {item.quantity} × {item.name}
            </span>
            <Leader />
            <span className="price">{rupees(item.line_total)}</span>
          </li>
        ))}
      </ul>
      <p className="mt-3 flex items-baseline gap-2 border-t border-dashed border-edge pt-3 font-semibold">
        <span>Total</span>
        <Leader />
        <span className="price text-title">{rupees(review.total)}</span>
      </p>
      <div className="mt-4">
        <ReviewActions review={review} order={order} profile={profile} />
      </div>
    </section>
  );
}
