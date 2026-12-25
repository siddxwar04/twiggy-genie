import { useCallback, useEffect, useRef, useState } from 'react';

import { ApiError, streamChat } from '../lib/api.ts';
import { replyAnnouncement, replyText } from '../lib/format.ts';
import { orderUpdateText, stagesSince } from '../lib/order-stream.ts';
import { withResults } from '../lib/results.ts';
import type { ChatEvent, ChatMessage, Order, Review } from '../lib/types.ts';
import type { OrderApi } from './use-order.ts';

// The conversation. One message goes out; the answer comes back as a stream of events and
// is shown as it arrives. The server keeps no conversation, so the recent turns are sent
// along each time.

type GenieMessage = Extract<ChatMessage, { role: 'genie' }>;

const TURNS_SENT = 12;
const TURN_CHARS = 2000;

let nextId = 0;
const newId = () => `m${++nextId}`;

export function useChat(order: OrderApi, announce: (text: string) => void) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [busy, setBusy] = useState(false);
  const stopper = useRef<AbortController | null>(null);
  const shown = useRef<ChatMessage[]>([]);
  shown.current = messages;

  /**
   * Changes the reply that is being written: the newest one from Genie. It is usually the
   * last message, but an order update may have been added below it in the meantime.
   */
  const patchReply = useCallback((change: (reply: GenieMessage) => GenieMessage) => {
    setMessages((all) => {
      const index = all.findLastIndex((message) => message.role === 'genie');
      const reply = all[index];
      return reply?.role === 'genie' ? all.with(index, change(reply)) : all;
    });
  }, []);

  // When the order on screen reaches a new stage, the conversation gets one line saying so.
  // The line is the server's status and time. Screen readers already hear the change from
  // the order ticket's announcement, and the log is not a live region, so it is said once.
  const followed = useRef<Order | null>(order.state.order);
  const told = useRef(new Set<string>());
  useEffect(() => {
    const before = followed.current;
    const after = order.state.order;
    followed.current = after;
    if (!after) return;
    // Once per stage of an order, even if an older answer arrives late and the stage is seen twice.
    const key = (status: string) => `${after.order_id} ${status}`;
    const fresh = stagesSince(before, after).filter((stage) => !told.current.has(key(stage.status)));
    if (fresh.length === 0) return;
    for (const stage of fresh) told.current.add(key(stage.status));
    setMessages((all) => [
      ...all,
      ...fresh.map(
        (stage): ChatMessage => ({ id: newId(), role: 'order-update', text: orderUpdateText(stage) }),
      ),
    ]);
  }, [order.state.order]);

  // The review that Genie's last reply put in front of the person, if it did.
  const reviewOffered = useRef<string | null>(null);

  const send = useCallback(
    /** `mayConfirm` is false when a message is sent again and the review it was typed for is gone. */
    async (text: string, mayConfirm = true) => {
      const message = text.trim();
      if (message === '' || stopper.current) return;
      // A typed "yes" counts as the press only for the review that is on the screen right now
      // AND that Genie's last reply was about. After a reply about something else ("that dish
      // is from another restaurant…"), "yes" is an answer to that reply and goes to Genie.
      const offered = reviewOffered.current;
      reviewOffered.current = null;
      const onScreen = order.state.review;
      const review = mayConfirm && onScreen?.confirmation_id === offered ? onScreen : null;

      const history = shown.current
        // Only what the person and Genie said: an order update is the page's own note.
        .filter((turn) => turn.role !== 'order-update' && turn.text.trim() !== '')
        .slice(-TURNS_SENT)
        .map((turn) => ({
          role: turn.role === 'user' ? 'user' : 'assistant',
          text: turn.text.slice(0, TURN_CHARS),
        }));
      // The person's own words appear at once; the reply starts empty and fills in.
      setMessages((all) => [
        ...all,
        { id: newId(), role: 'user', text: message, reviewId: review?.confirmation_id ?? null },
        {
          id: newId(),
          role: 'genie',
          text: '',
          steps: [],
          results: [],
          reviewId: null,
          error: null,
          state: 'working',
          startedAt: Date.now(),
        },
      ]);
      setBusy(true);
      announce('Genie is working.');

      const controller = new AbortController();
      stopper.current = controller;
      let finished = false;
      let failed = false;
      // Why the reply did not finish, when it did not.
      let problem: string | null = null;
      let spoken = '';
      // The part of the reply the model is writing right now, piece by piece.
      let writing = '';
      let lastTool = '';
      const dishOfStep = new Map<string, string>();
      const fromOtherRestaurant: string[] = [];

      const onEvent = (event: ChatEvent) => {
        switch (event.type) {
          case 'cart':
            order.fromChat.cart(event.cart);
            break;
          case 'tool_start':
            lastTool = event.name;
            if (event.name === 'add_to_cart' && typeof event.arguments.dish_id === 'string') {
              dishOfStep.set(event.id, event.arguments.dish_id);
            }
            patchReply((reply) => ({
              ...reply,
              steps: [
                ...reply.steps,
                {
                  id: event.id,
                  name: event.name,
                  arguments: event.arguments,
                  state: 'running',
                  code: null,
                  message: null,
                  ms: null,
                },
              ],
            }));
            break;
          case 'tool_end': {
            const dishId = dishOfStep.get(event.id);
            if (dishId && event.code === 'CART_RESTAURANT_MISMATCH') fromOtherRestaurant.push(dishId);
            patchReply((reply) => ({
              ...reply,
              steps: reply.steps.map((step) =>
                step.id === event.id
                  ? {
                      ...step,
                      state: event.ok ? 'ok' : 'refused',
                      code: event.code,
                      message: event.message,
                      ms: event.ms,
                    }
                  : step,
              ),
            }));
            break;
          }
          case 'results':
            patchReply((reply) => ({
              ...reply,
              results: withResults(reply.results, event.tool, event.data),
            }));
            break;
          case 'text_delta':
            writing += event.text;
            patchReply((reply) => ({ ...reply, text: replyText(spoken, writing) }));
            break;
          case 'text':
            // The whole part, as the server finally has it, takes the place of its pieces.
            writing = '';
            spoken = replyText(spoken, event.text);
            patchReply((reply) => ({ ...reply, text: spoken }));
            break;
          case 'confirmation_required':
            reviewOffered.current = event.confirmation.confirmation_id;
            if (event.step === 1) {
              order.fromChat.review(event.confirmation as Review);
              patchReply((reply) => ({ ...reply, reviewId: event.confirmation.confirmation_id }));
            } else {
              order.fromChat.secondStep(event.confirmation.confirmation_id);
            }
            break;
          case 'order':
            // After place_order this is a new order; after track_order it is one the person asked about.
            if (event.order.order_id) {
              order.fromChat.order(event.order.order_id, lastTool === 'place_order' ? 'placed' : 'shown');
            }
            break;
          case 'error':
            failed = true;
            problem = event.message;
            patchReply((reply) => ({
              ...reply,
              error: { code: event.code, message: event.message, retryable: event.retryable },
            }));
            break;
          case 'done':
            finished = true;
            // Marked last: a cart that arrives during the reply clears the marks on the rows.
            for (const dishId of fromOtherRestaurant) order.fromChat.otherRestaurant(dishId);
            patchReply((reply) => ({ ...reply, state: 'done' }));
            break;
        }
      };

      try {
        await streamChat(
          {
            messages: [...history, { role: 'user', text: message }],
            ...(review
              ? {
                  pending_confirmation_id: review.confirmation_id,
                  pending_second_step: order.state.reviewStep === 2,
                }
              : {}),
          },
          onEvent,
          controller.signal,
        );
        if (!finished) {
          // The connection closed before the server said it was done.
          problem = 'The reply was interrupted.';
          patchReply((reply) => ({
            ...reply,
            state: 'stopped',
            error: { code: 'INTERRUPTED', message: 'Reply interrupted.', retryable: true },
          }));
          order.resyncSoon();
        } else if (failed) {
          // The server gave up part-way; a step may have run before it did.
          order.resyncSoon();
        }
      } catch (error) {
        if (controller.signal.aborted) {
          patchReply((reply) => ({ ...reply, state: 'stopped' }));
        } else {
          const failure =
            error instanceof ApiError
              ? {
                  code: error.code,
                  message: error.message,
                  retryable: error.code === 'NETWORK' || error.code === 'RATE_LIMITED',
                }
              : { code: 'INTERNAL_ERROR', message: 'Something went wrong.', retryable: true };
          problem = failure.message;
          patchReply((reply) => ({ ...reply, state: 'stopped', error: failure }));
        }
        // Whatever happened before the stop is on the server; show it.
        order.resyncSoon();
      } finally {
        stopper.current = null;
        setBusy(false);
        // A reply cut off while it was being written is said as far as it got.
        const said = replyText(spoken, writing);
        announce(replyAnnouncement(said, problem));
      }
    },
    [order, announce, patchReply],
  );

  const stop = useCallback(() => stopper.current?.abort(), []);

  /** Sends the last message again, after a failure. */
  const retry = useCallback(() => {
    const lastUser = shown.current.findLast((turn) => turn.role === 'user');
    if (lastUser?.role !== 'user') return;
    // A "yes" typed for one review must not confirm a different one that came later.
    const sameReview = lastUser.reviewId === (order.state.review?.confirmation_id ?? null);
    void send(lastUser.text, sameReview);
  }, [send, order.state.review]);

  const reset = useCallback(() => setMessages([]), []);

  return { messages, busy, send, stop, retry, reset };
}

export type ChatApi = ReturnType<typeof useChat>;
