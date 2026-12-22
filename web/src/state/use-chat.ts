import { useCallback, useRef, useState } from 'react';

import { ApiError, streamChat } from '../lib/api.ts';
import type { ChatEvent, ChatMessage, Menu, RestaurantResult, ResultBlock, Review } from '../lib/types.ts';
import type { OrderApi } from './use-order.ts';

// The conversation. One message goes out; the answer comes back as a stream of events and
// is shown as it arrives. The server keeps no conversation, so the recent turns are sent
// along each time.

type GenieMessage = Extract<ChatMessage, { role: 'genie' }>;

const TURNS_SENT = 12;
const TURN_CHARS = 2000;

let nextId = 0;
const newId = () => `m${++nextId}`;

function resultBlock(tool: string, data: Record<string, unknown>): ResultBlock {
  const restaurants = Array.isArray(data.restaurants) ? (data.restaurants as RestaurantResult[]) : [];
  const menu =
    tool === 'get_menu' && data.restaurant && Array.isArray(data.dishes) ? (data as unknown as Menu) : null;
  return {
    tool,
    restaurants,
    menu,
    totalCount: typeof data.total_count === 'number' ? data.total_count : null,
  };
}

export function useChat(order: OrderApi, announce: (text: string) => void) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [busy, setBusy] = useState(false);
  const stopper = useRef<AbortController | null>(null);
  const shown = useRef<ChatMessage[]>([]);
  shown.current = messages;

  /** Changes the reply that is being written (always the last message). */
  const patchReply = useCallback((change: (reply: GenieMessage) => GenieMessage) => {
    setMessages((all) => {
      const last = all.at(-1);
      return last?.role === 'genie' ? [...all.slice(0, -1), change(last)] : all;
    });
  }, []);

  const send = useCallback(
    async (text: string) => {
      const message = text.trim();
      if (message === '' || stopper.current) return;

      const history = shown.current
        .filter((turn) => turn.text.trim() !== '')
        .slice(-TURNS_SENT)
        .map((turn) => ({
          role: turn.role === 'user' ? 'user' : 'assistant',
          text: turn.text.slice(0, TURN_CHARS),
        }));
      // The person's own words appear at once; the reply starts empty and fills in.
      setMessages((all) => [
        ...all,
        { id: newId(), role: 'user', text: message },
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
      // A typed "yes" counts only for the review that is on the screen right now.
      const review = order.state.review;
      let finished = false;
      let spoken = '';

      const onEvent = (event: ChatEvent) => {
        switch (event.type) {
          case 'cart':
            order.fromChat.cart(event.cart);
            break;
          case 'tool_start':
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
          case 'tool_end':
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
          case 'results':
            patchReply((reply) => ({
              ...reply,
              results: [...reply.results, resultBlock(event.tool, event.data)],
            }));
            break;
          case 'text':
            spoken = spoken === '' ? event.text : `${spoken}\n\n${event.text}`;
            patchReply((reply) => ({ ...reply, text: spoken }));
            break;
          case 'confirmation_required':
            if (event.step === 1) {
              order.fromChat.review(event.confirmation as Review);
              patchReply((reply) => ({ ...reply, reviewId: event.confirmation.confirmation_id }));
            } else {
              order.fromChat.secondStep(event.confirmation.confirmation_id);
            }
            break;
          case 'order':
            if (event.order.order_id) order.fromChat.order(event.order);
            break;
          case 'error':
            patchReply((reply) => ({
              ...reply,
              error: { code: event.code, message: event.message, retryable: event.retryable },
            }));
            break;
          case 'done':
            finished = true;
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
          patchReply((reply) => ({
            ...reply,
            state: 'stopped',
            error: { code: 'INTERRUPTED', message: 'Reply interrupted.', retryable: true },
          }));
          void order.resync();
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
          patchReply((reply) => ({ ...reply, state: 'stopped', error: failure }));
        }
        // Whatever happened before the stop is on the server; show it.
        void order.resync();
      } finally {
        stopper.current = null;
        setBusy(false);
        announce(spoken === '' ? 'Genie has stopped.' : `Genie said: ${spoken}`);
      }
    },
    [order, announce, patchReply],
  );

  const stop = useCallback(() => stopper.current?.abort(), []);

  /** Sends the last message again, after a failure. */
  const retry = useCallback(() => {
    const lastUser = shown.current.findLast((turn) => turn.role === 'user');
    if (lastUser) void send(lastUser.text);
  }, [send]);

  const reset = useCallback(() => setMessages([]), []);

  return { messages, busy, send, stop, retry, reset };
}

export type ChatApi = ReturnType<typeof useChat>;
