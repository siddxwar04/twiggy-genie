import { Ban, ChevronDown, ChevronRight, RotateCcw, Star, WifiOff } from 'lucide-react';
import { useState } from 'react';

import { plural, priceBand, stepInputs, stepText } from '../lib/format.ts';
import type { ChatMessage, Profile, ResultBlock, Step } from '../lib/types.ts';
import { rulesInForce } from '../state/order-state.ts';
import type { OrderApi } from '../state/use-order.ts';
import { DishList, type DishRow, DishSkeleton } from './dish-rows.tsx';
import { ReviewCard } from './review.tsx';
import { Notice, Spinner, Wisp } from './ui.tsx';

// One reply from Genie: what it is doing, what it said, what it found, and the review card
// when it prepared one. Text from the model and from the catalogue is shown as plain text.

type GenieMessage = Extract<ChatMessage, { role: 'genie' }>;

function activityText(running: Step | undefined, stepCount: number, writing: boolean): string {
  if (running) return stepText(running);
  // Once words are arriving, the line says so instead of "thinking".
  if (writing) return 'Writing the reply…';
  return stepCount === 0 ? 'Reading your message…' : 'Thinking about the next step…';
}

/** "Searching restaurants…" while working; afterwards one line that opens the list of steps. */
function Activity({ steps, working, writing }: { steps: Step[]; working: boolean; writing: boolean }) {
  const [open, setOpen] = useState(false);
  const running = steps.findLast((step) => step.state === 'running');

  if (working) {
    return (
      <p className="flex items-center gap-2 font-mono text-small text-ink-2">
        <Spinner />
        {activityText(running, steps.length, writing)}
      </p>
    );
  }
  if (steps.length === 0) return null;

  const last = steps.at(-1);
  const refused = steps.filter((step) => step.state === 'refused').length;
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div>
      <button
        type="button"
        className="flex min-h-6 items-center gap-1 rounded-sm font-mono text-small text-ink-2 hover:text-ink pointer-coarse:min-h-11"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Chevron size={14} aria-hidden="true" />
        {last ? stepText(last) : ''} · {plural(steps.length, 'step')}
        {refused > 0 ? ` · ${refused} refused` : ''}
      </button>
      {open && (
        <ol className="mt-1 flex animate-rise flex-col gap-1 border-l border-line pl-3 font-mono text-small text-ink-2">
          {steps.map((step, index) => (
            <li key={step.id}>
              <span className="text-ink">
                {index + 1}. {step.name}
              </span>{' '}
              <span className="break-all">{stepInputs(step)}</span>
              <span className="text-ink-3">
                {step.ms !== null ? ` · ${(step.ms / 1000).toFixed(1)} s` : ''}
              </span>
              {step.state === 'refused' && (
                <span className="block text-danger">
                  refused: {step.code}
                  {step.message ? ` — ${step.message}` : ''}
                </span>
              )}
              {step.state === 'running' && <span className="block text-ink-3">did not finish</span>}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

const MAX_ROWS = 8;
/** A group of alternatives is a suggestion, not an answer: fewer rows. */
const MAX_ALTERNATIVE_ROWS = 4;

function Results({
  block,
  order,
  profile,
  onOpenMenu,
}: {
  block: ResultBlock;
  order: OrderApi;
  profile: Profile;
  onOpenMenu: (restaurantId: string) => void;
}) {
  const { diet, avoided } = rulesInForce(profile, order.state.cart);

  if (block.menu) {
    const { menu } = block;
    // The whole menu belongs in its dialog; the conversation shows the start of what fits.
    const fitting = menu.dishes.filter((dish) => dish.orderable !== false);
    const rows: DishRow[] = fitting.slice(0, MAX_ROWS).map((dish) => ({ dish }));
    return (
      <section aria-label={`Menu of ${menu.restaurant.name}`} className="flex flex-col gap-2">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4">
          <h3 className="font-display text-dish font-medium">{menu.restaurant.name}</h3>
          <button type="button" className="btn-quiet" onClick={() => onOpenMenu(menu.restaurant.id)}>
            Open the full menu ›
          </button>
        </div>
        {rows.length > 0 ? (
          <DishList rows={rows} order={order} diet={diet} avoided={avoided} />
        ) : (
          <p className="text-ui text-ink-2">Nothing on this menu fits your profile.</p>
        )}
        {fitting.length > rows.length && (
          <p className="text-meta text-ink-2">
            Showing {rows.length} of the {fitting.length} dishes that fit your profile.
          </p>
        )}
      </section>
    );
  }

  const rows: DishRow[] = block.restaurants.flatMap((restaurant) =>
    (restaurant.matching_dishes ?? []).map((dish) => ({ dish, restaurant })),
  );
  // A search by restaurant only (no dishes matched to show) lists the restaurants themselves.
  const bare = block.restaurants.filter((restaurant) => (restaurant.matching_dishes ?? []).length === 0);
  if (rows.length === 0 && bare.length === 0) return null;

  return (
    <section aria-label={block.note ? 'Alternatives' : 'Search results'} className="flex flex-col gap-2">
      {block.note && <p className="text-ui text-ink-2">{block.note}</p>}
      {rows.length > 0 && (
        <DishList
          rows={rows.slice(0, block.note ? MAX_ALTERNATIVE_ROWS : MAX_ROWS)}
          order={order}
          diet={diet}
          avoided={avoided}
          onOpenMenu={onOpenMenu}
        />
      )}
      {bare.length > 0 && (
        <ul className="divide-y divide-line overflow-hidden rounded-[10px] border border-line bg-surface">
          {bare.slice(0, MAX_ROWS).map((restaurant) => (
            <li key={restaurant.id} className="flex items-center gap-3 p-4">
              <div className="min-w-0 flex-1">
                <h3 className="font-display text-dish font-medium">{restaurant.name}</h3>
                <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-meta text-ink-2">
                  <span>{restaurant.cuisine}</span>
                  <span>· {priceBand(restaurant.price_band)}</span>
                  <span className="inline-flex items-center gap-1">
                    · <Star size={14} aria-hidden="true" /> restaurant rated {restaurant.rating}
                  </span>
                  {!restaurant.is_open && <span>· Closed — not taking orders</span>}
                </p>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-small"
                aria-label={`View the menu of ${restaurant.name}`}
                onClick={() => onOpenMenu(restaurant.id)}
              >
                View menu
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// Shown as a caution, not as something that was blocked: nothing the person did was refused.
const QUIET_CODES = new Set(['INTERRUPTED', 'MODEL_UNAVAILABLE']);

export function GenieReply({
  message,
  order,
  profile,
  isLast,
  onRetry,
  onOpenMenu,
}: {
  message: GenieMessage;
  order: OrderApi;
  profile: Profile;
  isLast: boolean;
  onRetry: () => void;
  onOpenMenu: (restaurantId: string) => void;
}) {
  const working = message.state === 'working';
  const searching =
    working && message.steps.some((step) => step.state === 'running' && step.name !== 'view_cart');
  const nothingYet = message.text === '' && message.results.length === 0;

  return (
    <article aria-label="Genie" className="flex animate-rise flex-col gap-3">
      <p className="flex items-center gap-1.5 text-meta font-semibold text-ink-2">
        <Wisp size={16} />
        Genie
      </p>

      <Activity steps={message.steps} working={working} writing={message.text !== ''} />

      {message.results.map((block, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: result blocks are only ever appended
        <Results key={index} block={block} order={order} profile={profile} onOpenMenu={onOpenMenu} />
      ))}
      {searching && nothingYet && <DishSkeleton />}

      {message.text !== '' && <p className="whitespace-pre-wrap text-body">{message.text}</p>}

      {message.reviewId && <ReviewCard reviewId={message.reviewId} order={order} profile={profile} />}

      {message.state === 'stopped' && !message.error && (
        <p className="text-meta text-ink-3">Stopped. Your order ticket shows where things stand.</p>
      )}

      {message.error && (
        <Notice
          tone={
            QUIET_CODES.has(message.error.code) || message.error.code === 'NETWORK' ? 'caution' : 'blocked'
          }
          title={
            message.error.code === 'NETWORK'
              ? "You're offline, or the server could not be reached."
              : message.error.code === 'RATE_LIMITED'
                ? 'Too many messages in a short time.'
                : message.error.code === 'INTERRUPTED'
                  ? 'Reply interrupted.'
                  : message.error.code === 'MODEL_UNAVAILABLE'
                    ? 'Genie is not available just now.'
                    : 'Genie could not finish that.'
          }
        >
          <p>
            {message.error.code === 'INTERRUPTED'
              ? 'The connection closed before Genie finished. Your order ticket shows where things stand.'
              : message.error.message}
          </p>
          {message.error.retryable && isLast && (
            <button type="button" className="btn btn-secondary btn-small mt-3" onClick={onRetry}>
              {message.error.code === 'NETWORK' ? (
                <WifiOff size={16} aria-hidden="true" />
              ) : (
                <RotateCcw size={16} aria-hidden="true" />
              )}
              Try again
            </button>
          )}
          {!message.error.retryable && (
            <p className="mt-2 flex items-center gap-1 text-meta">
              <Ban size={14} aria-hidden="true" />
              You can still browse menus and place your order with the buttons.
            </p>
          )}
        </Notice>
      )}
    </article>
  );
}
