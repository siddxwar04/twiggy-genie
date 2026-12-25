import { Ban, Check, History } from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useId, useRef, useState } from 'react';

import { ApiError, api } from '../lib/api.ts';
import { blockedText, plural } from '../lib/format.ts';
import {
  FORGET_EXPLANATION,
  inferredNote,
  lastOrderLine,
  MAX_FAVOURITE_CUISINES,
  orderedLine,
  SPICE_CHOICES,
  usualRowText,
  withChoice,
} from '../lib/memory.ts';
import type { Diet, Memory, SpicePreference, UsualDish } from '../lib/types.ts';
import { quantityOf } from '../state/order-state.ts';
import type { OrderApi } from '../state/use-order.ts';
import { FieldError } from './profile-form.tsx';
import { Modal, Notice } from './ui.tsx';

// "What Genie remembers": the page where a person sees it, changes it and deletes it, and
// the one row on the welcome screen that uses it. The server works out and checks all of
// it; this file only shows what the server sent and sends back what the person chose.

const reasonOf = (error: unknown) =>
  error instanceof ApiError ? error.message : 'Something went wrong. Please try again.';

/** The memory as the server last sent it, and the three things a person can do with it. */
export function useMemory() {
  const [memory, setMemory] = useState<Memory | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const load = useCallback(async () => {
    setFailure(null);
    try {
      setMemory(await api<Memory>('GET', '/preferences'));
    } catch (error) {
      setFailure(reasonOf(error));
    }
  }, []);

  /** Saves the fields given. A refusal is thrown to the control that asked. */
  const save = useCallback(
    async (changes: {
      favourite_cuisines?: string[];
      spice?: SpicePreference | null;
      memory_enabled?: boolean;
    }) => {
      setMemory(await api<Memory>('PUT', '/preferences', changes));
    },
    [],
  );

  const forget = useCallback(async () => {
    setMemory(await api<Memory>('DELETE', '/preferences'));
  }, []);

  return { memory, failure, load, save, forget };
}

export type MemoryApi = ReturnType<typeof useMemory>;

/**
 * The welcome screen's row: the person's most ordered dish that the server says can be
 * ordered now. "Add" is the same request as every other Add button, so the server applies
 * every rule again, and a refusal is shown here the way a dish row shows it.
 */
export function UsualRow({ dish, order }: { dish: UsualDish; order: OrderApi }) {
  const quantity = quantityOf(order.state, dish.dish_id);
  const busy = order.state.busyLines[dish.dish_id] !== undefined;
  const failure = order.state.lineErrors[dish.dish_id];
  const otherRestaurant = order.state.lineErrorCodes[dish.dish_id] === 'CART_RESTAURANT_MISMATCH';
  const orderFrom = order.state.cart?.restaurant?.name;
  function add(startAgain: boolean) {
    if (!busy) void order.setQuantity({ id: dish.dish_id, name: dish.name }, 1, startAgain);
  }

  return (
    <div className="mt-6 max-w-[52ch] border-t border-line pt-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <p className="flex min-w-0 flex-1 items-start gap-2 text-ui text-ink-2">
          <History size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span>{usualRowText(dish)}</span>
        </p>
        {busy ? (
          <span className="text-meta text-ink-2">Adding…</span>
        ) : quantity > 0 ? (
          <span className="inline-flex items-center gap-1 text-meta text-ok">
            <Check size={14} aria-hidden="true" />
            In your order
          </span>
        ) : (
          <button
            type="button"
            className="btn btn-secondary btn-small min-w-[72px]"
            aria-label={`Add your usual: ${dish.name} from ${dish.restaurant_name}`}
            onClick={() => add(false)}
          >
            Add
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
            onClick={() => add(true)}
          >
            Start a new order with this
          </button>
        </div>
      )}
      {failure && !otherRestaurant && (
        <p className="mt-2 flex items-start gap-1 text-meta text-danger">
          <Ban size={16} className="mt-px shrink-0" aria-hidden="true" />
          <span>Not added. {failure}</span>
        </p>
      )}
    </div>
  );
}

/** The dialog. It asks the server again every time it is opened: orders change what is remembered. */
export function MemoryDialog({
  open,
  memory,
  diet,
  onClose,
}: {
  open: boolean;
  memory: MemoryApi;
  /** The diet in force, for wording why a remembered dish is not offered. */
  diet: Diet;
  onClose: () => void;
}) {
  const { load } = memory;
  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  return (
    <Modal open={open} title="What Genie remembers" onClose={onClose}>
      {memory.failure && (
        <div className="mb-4">
          <Notice tone="blocked" title="What Genie remembers could not be loaded.">
            {memory.failure}{' '}
            <button type="button" className="font-medium underline" onClick={() => void load()}>
              Try again
            </button>
          </Notice>
        </div>
      )}
      {memory.memory ? (
        <MemoryPanel memory={memory.memory} save={memory.save} forget={memory.forget} diet={diet} />
      ) : (
        !memory.failure && (
          <div className="flex flex-col gap-3" aria-hidden="true">
            <span className="skeleton h-12 w-full" />
            <span className="skeleton h-24 w-full" />
            <span className="skeleton h-24 w-full" />
          </div>
        )
      )}
    </Modal>
  );
}

function MemoryPanel({
  memory,
  save,
  forget,
  diet,
}: {
  memory: Memory;
  save: MemoryApi['save'];
  forget: MemoryApi['forget'];
  diet: Diet;
}) {
  const id = useId();
  // What the person has changed and not saved yet. Null: the form shows what the server holds.
  const [draft, setDraft] = useState<Memory['explicit'] | null>(null);
  const [working, setWorking] = useState<'switch' | 'save' | 'forget' | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  /** What just happened, read out once and shown under the control. */
  const [news, setNews] = useState('');
  const [asking, setAsking] = useState(false);
  const keep = useRef<HTMLButtonElement>(null);
  // The question opens with focus on the choice that changes nothing.
  useEffect(() => {
    if (asking) keep.current?.focus();
  }, [asking]);

  const chosen = draft ?? memory.explicit;
  const tooMany = chosen.favourite_cuisines.length > MAX_FAVOURITE_CUISINES;
  const { inferred } = memory;

  /** One request at a time; the page then shows what the server answered. */
  async function run(kind: NonNullable<typeof working>, request: () => Promise<void>, done: string) {
    if (working) return;
    setWorking(kind);
    setFailure(null);
    setNews('');
    try {
      await request();
      setNews(done);
      if (kind !== 'switch') setDraft(null);
    } catch (error) {
      setFailure(reasonOf(error));
    } finally {
      setWorking(null);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (draft === null || tooMany) return;
    void run('save', () => save(draft), 'Preferences saved.');
  }

  return (
    <div className="flex flex-col gap-6">
      <p className="text-ui text-ink-2">
        Genie uses this to answer "my usual" and to choose between dishes that fit equally well. It never
        changes your profile: your diet and allergen rules apply to every dish, remembered or not.
      </p>

      <div>
        <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md px-2 py-2 hover:bg-paper">
          <input
            type="checkbox"
            role="switch"
            className="mt-1 size-4 accent-genie"
            checked={memory.memory_enabled}
            aria-checked={memory.memory_enabled}
            aria-describedby={`${id}-switch-help`}
            onChange={(event) => {
              const on = event.target.checked;
              void run(
                'switch',
                () => save({ memory_enabled: on }),
                on ? 'Personalising is on.' : 'Personalising is off.',
              );
            }}
          />
          <span>
            <span className="block text-ui font-medium">Use my past orders to personalise</span>
            <span id={`${id}-switch-help`} className="block text-meta text-ink-2">
              When this is off, Genie is told nothing from this page. Your orders and saved preferences are
              kept.
            </span>
          </span>
        </label>
      </div>

      <section aria-labelledby={`${id}-inferred`}>
        <h3 id={`${id}-inferred`} className="text-ui font-semibold">
          From your orders
        </h3>
        <p className="mt-1 text-meta text-ink-2">{inferredNote(memory)}</p>
        {inferred.usual_dishes.length > 0 && (
          <ul className="mt-3 divide-y divide-line rounded-[10px] border border-line">
            {inferred.usual_dishes.map((dish) => (
              <li key={dish.dish_id} className="px-4 py-3">
                <p className="font-display text-dish font-medium">{dish.name}</p>
                <p className="mt-0.5 text-meta text-ink-2">
                  {dish.restaurant_name} · {orderedLine(dish)}
                </p>
                {!dish.orderable &&
                  dish.blocked_reasons.map((reason) => (
                    <p key={reason.code} className="mt-1 flex items-start gap-1 text-meta text-danger">
                      <Ban size={16} className="mt-px shrink-0" aria-hidden="true" />
                      <span>{blockedText(reason, diet)}. Genie will not offer it.</span>
                    </p>
                  ))}
              </li>
            ))}
          </ul>
        )}
        {inferred.last_order && (
          <p className="mt-3 text-meta text-ink-2">
            <span className="font-medium text-ink">Last order:</span> {lastOrderLine(inferred.last_order)}
          </p>
        )}
        {inferred.usual_cuisine && (
          <p className="mt-1 text-meta text-ink-2">
            <span className="font-medium text-ink">Most ordered cuisine:</span>{' '}
            {inferred.usual_cuisine.cuisine} ({plural(inferred.usual_cuisine.orders, 'order')})
          </p>
        )}
      </section>

      <form onSubmit={submit} noValidate aria-labelledby={`${id}-explicit`} className="flex flex-col gap-4">
        <div>
          <h3 id={`${id}-explicit`} className="text-ui font-semibold">
            You told us
          </h3>
          <p className="mt-1 text-meta text-ink-2">
            Saved exactly as you choose here. These are preferences for choosing, not rules.
            {!memory.memory_enabled && ' Not used while personalising is off.'}
          </p>
        </div>

        <fieldset>
          <legend className="text-ui font-medium">Favourite cuisines (up to {MAX_FAVOURITE_CUISINES})</legend>
          {memory.available_cuisines.length === 0 ? (
            <p className="mt-1 text-meta text-ink-2">No cuisines are listed yet.</p>
          ) : (
            <div className="mt-2 grid grid-cols-2 gap-x-4">
              {memory.available_cuisines.map((cuisine) => (
                <label
                  key={cuisine}
                  className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-2 hover:bg-paper"
                >
                  <input
                    type="checkbox"
                    className="size-4 accent-genie"
                    checked={chosen.favourite_cuisines.includes(cuisine)}
                    onChange={(event) =>
                      setDraft({
                        ...chosen,
                        favourite_cuisines: withChoice(
                          chosen.favourite_cuisines,
                          cuisine,
                          event.target.checked,
                          memory.available_cuisines,
                        ),
                      })
                    }
                  />
                  <span className="text-ui">{cuisine}</span>
                </label>
              ))}
            </div>
          )}
          {tooMany && (
            <p className="mt-1 text-meta" role="alert">
              <FieldError text={`Choose at most ${MAX_FAVOURITE_CUISINES} cuisines.`} />
            </p>
          )}
        </fieldset>

        <fieldset>
          <legend className="text-ui font-medium">How spicy do you like it?</legend>
          <div className="mt-2 flex flex-wrap gap-x-4">
            {SPICE_CHOICES.map((choice) => (
              <label
                key={choice.label}
                className="flex min-h-11 cursor-pointer items-center gap-2 rounded-md px-2 hover:bg-paper"
              >
                <input
                  type="radio"
                  name={`${id}-spice`}
                  className="size-4 accent-genie"
                  checked={chosen.spice === choice.value}
                  onChange={() => setDraft({ ...chosen, spice: choice.value })}
                />
                <span className="text-ui">{choice.label}</span>
              </label>
            ))}
          </div>
        </fieldset>

        <button
          type="submit"
          className="btn btn-primary"
          aria-disabled={draft === null || tooMany || working !== null}
        >
          {working === 'save' ? 'Saving…' : 'Save preferences'}
        </button>
      </form>

      <div className="border-t border-line pt-4">
        {asking ? (
          <div className="rounded-[10px] border border-line p-3">
            <p className="text-ui font-semibold">Forget everything?</p>
            <p className="mt-1 text-ui text-ink-2">{FORGET_EXPLANATION}</p>
            <div className="mt-3 flex flex-col gap-2 sm:flex-row">
              <button
                type="button"
                className="btn btn-danger flex-1"
                aria-disabled={working !== null}
                onClick={() =>
                  void run(
                    'forget',
                    forget,
                    'Forgotten. Your saved preferences are cleared and earlier orders are no longer used. Your order history is kept.',
                  ).then(() => setAsking(false))
                }
              >
                {working === 'forget' ? 'Forgetting…' : 'Yes, forget everything'}
              </button>
              <button
                ref={keep}
                type="button"
                className="btn btn-secondary flex-1"
                onClick={() => setAsking(false)}
              >
                Keep everything
              </button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            className="btn btn-danger-outline w-full"
            onClick={() => {
              // An earlier "saved" line would read as an answer to the question that now opens.
              setNews('');
              setAsking(true);
            }}
          >
            Forget everything
          </button>
        )}
      </div>

      <div aria-live="polite">
        {news && (
          <p className="flex items-start gap-1 text-meta text-ok">
            <Check size={16} className="mt-px shrink-0" aria-hidden="true" />
            <span className="text-ink">{news}</span>
          </p>
        )}
      </div>
      {failure && (
        <p className="text-meta" role="alert">
          <FieldError text={`Not changed. ${failure}`} />
        </p>
      )}
    </div>
  );
}
