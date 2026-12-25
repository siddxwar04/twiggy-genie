import express, { type Response, Router } from 'express';
import { z } from 'zod';

import { type McpSession, openMcpSession } from '../agent/mcp-session.ts';
import type { ChatModel } from '../agent/model.ts';
import { askedLastTurn } from '../agent/prompt.ts';
import { type AgentEvent, cartEvent, type Emit, ORDER_FIELDS, runTurn } from '../agent/run-turn.ts';
import { isTypedConfirm } from '../agent/typed-confirm.ts';
import type { Db } from '../db/client.ts';
import type { OrderChannel } from '../db/schema.ts';
import { AppError, type ErrorCode, httpStatusFor } from '../errors.ts';
import type { Logger } from '../logger.ts';
import type { McpEntry } from '../mcp/entry.ts';
import { recordApproval } from '../orders/order-service.ts';
import type { OrderSettings } from '../policy/lifecycle.ts';
import { getMemory, memoryForChat } from '../preferences/preference-service.ts';
import { currentUser, parse, requireUser, webAccountOnly } from './account-routes.ts';
import { createMessageLimiter, createUserTokenBudget, recordUsage, tokensUsedToday } from './chat-limits.ts';

// The chat app's three routes.
//
//   POST /api/chat                one agent turn, answered as a stream of events
//   POST /api/orders/confirm      the "Place order" button
//   POST /api/orders/:id/cancel   the "Cancel order" button
//
// An order is placed or cancelled only by the last two, or by a typed "yes" that code
// matched against a card on screen. Each of those records the person's approval and then
// calls the same MCP tool an outside client would call, with that person's own token. The
// model is not involved in any of them.

export interface ChatDeps {
  db: Db;
  settings: OrderSettings;
  mcp: McpEntry;
  logger: Logger;
  /** Absent when no model key is configured; the buttons still work. */
  model: ChatModel | null;
  /** Tokens all users together may use in one UTC day. */
  dailyTokenCap: number;
}

const MESSAGE_CHARS = 1000;
/** Earlier turns may be a little longer than a new message: an assistant reply is among them. */
const HISTORY_CHARS = 2000;
/** One account may use at most this part of the day's tokens. */
const USER_SHARE_OF_DAILY_CAP = 0.1;

const chatSchema = z.object({
  messages: z
    .array(z.object({ role: z.enum(['user', 'assistant']), text: z.string().max(HISTORY_CHARS) }))
    .min(1)
    .max(40),
  pending_confirmation_id: z.string().max(40).optional(),
  // True when the card on screen is the second step of a two-step confirmation.
  pending_second_step: z.boolean().optional(),
});

const confirmSchema = z.object({
  confirmation_id: z.string().max(40),
  second_confirmation: z.boolean().optional(),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pick(body: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const key of keys) if (key in body) picked[key] = body[key];
  return picked;
}

function errorOf(body: Record<string, unknown>) {
  const error = isRecord(body.error) ? body.error : {};
  const text = (value: unknown) => (typeof value === 'string' ? value : null);
  return { code: text(error.code), message: text(error.message), nextStep: text(error.next_step) };
}

export function chatRoutes(deps: ChatDeps): Router {
  const { db, settings, mcp, logger } = deps;
  const router = Router();
  const json = express.json({ limit: '128kb' });
  const signedIn = requireUser(db);
  const limiter = createMessageLimiter();
  const userBudget = createUserTokenBudget(Math.ceil(deps.dailyTokenCap * USER_SHARE_OF_DAILY_CAP));

  const openSession = (res: Response) => openMcpSession(mcp, String(res.locals.token));

  /**
   * The human approval, then the order. The approval is written first, through the orders
   * service, and only for this user's unused, unexpired preview; `place_order` then copies it
   * onto the order in the same transaction that creates it.
   */
  async function confirm(
    res: Response,
    session: McpSession,
    confirmationId: string,
    secondStep: boolean,
    channel: Exclude<OrderChannel, 'mcp'>,
  ) {
    await recordApproval(db, currentUser(res), confirmationId, channel, settings);
    return session.call('place_order', {
      confirmation_id: confirmationId,
      ...(secondStep ? { second_confirmation: true } : {}),
    });
  }

  router.post('/orders/confirm', signedIn, webAccountOnly, json, async (req, res) => {
    const body = parse(confirmSchema, req.body);
    const session = await openSession(res);
    try {
      const outcome = await confirm(
        res,
        session,
        body.confirmation_id,
        body.second_confirmation === true,
        'genie_click',
      );
      const code = errorOf(outcome.body).code;
      res
        .status(outcome.ok ? 200 : httpStatusFor((code ?? 'INTERNAL_ERROR') as ErrorCode))
        .json(outcome.body);
    } finally {
      await session.close();
    }
  });

  router.post('/orders/:id/cancel', signedIn, webAccountOnly, async (req, res) => {
    const session = await openSession(res);
    try {
      const outcome = await session.call('cancel_order', { order_id: String(req.params.id) });
      const code = errorOf(outcome.body).code;
      res
        .status(outcome.ok ? 200 : httpStatusFor((code ?? 'INTERNAL_ERROR') as ErrorCode))
        .json(outcome.body);
    } finally {
      await session.close();
    }
  });

  /** A typed "yes" for the card on screen: the same steps as the button, reported as events. */
  async function typedConfirm(
    res: Response,
    session: McpSession,
    emit: Emit,
    id: string,
    secondStep: boolean,
  ) {
    const started = performance.now();
    const callId = 'typed-confirm';
    emit({ type: 'tool_start', id: callId, name: 'place_order', arguments: {} });
    const end = (ok: boolean, code: string | null, message: string | null, nextStep: string | null) =>
      emit({
        type: 'tool_end',
        id: callId,
        name: 'place_order',
        ok,
        code,
        message,
        next_step: nextStep,
        ms: Math.round(performance.now() - started),
      });

    let outcome: Awaited<ReturnType<typeof confirm>>;
    try {
      outcome = await confirm(res, session, id, secondStep, 'genie_typed');
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      end(false, error.code, error.message, error.nextStep);
      if (error.code === 'CONFIRMATION_ALREADY_USED') {
        emit({ type: 'order', order: pick(error.recovery, ORDER_FIELDS) });
        emit({ type: 'text', text: 'This order was already placed.' });
      } else {
        emit({
          type: 'text',
          text: 'That confirmation can no longer be used. Ask me to review the order again.',
        });
      }
      return;
    }

    if (outcome.ok) {
      end(true, null, null, null);
      emit({ type: 'order', order: pick(outcome.body, ORDER_FIELDS) });
      emit({ type: 'text', text: 'Your order is placed.' });
    } else {
      const failure = errorOf(outcome.body);
      end(false, failure.code, failure.message, failure.nextStep);
      if (failure.code === 'SECOND_CONFIRMATION_REQUIRED') {
        emit({
          type: 'confirmation_required',
          step: 2,
          confirmation: {
            confirmation_id: id,
            ...pick(outcome.body, ['total', 'second_confirmation_reasons']),
          },
        });
        emit({ type: 'text', text: 'This order needs a second confirmation. Please confirm once more.' });
      } else if (failure.code === 'CONFIRMATION_ALREADY_USED') {
        emit({ type: 'order', order: pick(outcome.body, ORDER_FIELDS) });
        emit({ type: 'text', text: 'This order was already placed.' });
      } else {
        emit({ type: 'text', text: failure.message ?? 'The order could not be placed.' });
      }
    }
    const cart = await session.call('view_cart', {}).catch(() => null);
    if (cart?.ok) emit(cartEvent(cart.body));
  }

  router.post('/chat', signedIn, webAccountOnly, json, async (req, res) => {
    const body = parse(chatSchema, req.body);
    const last = body.messages.at(-1);
    if (last?.role !== 'user' || last.text.trim() === '') {
      throw new AppError('VALIDATION_ERROR', 'The last message must be a message from the user.');
    }
    if (last.text.length > MESSAGE_CHARS) {
      throw new AppError('VALIDATION_ERROR', `A message can be at most ${MESSAGE_CHARS} characters.`, {
        details: { max_characters: MESSAGE_CHARS },
      });
    }
    const user = currentUser(res);
    const waitSeconds = limiter.take(user.id, settings.now());
    if (waitSeconds > 0) {
      res.setHeader('retry-after', String(waitSeconds));
      throw new AppError('RATE_LIMITED', 'Too many messages in a short time.', {
        retryable: true,
        details: { retry_after_seconds: waitSeconds },
        nextStep: `Wait ${waitSeconds} seconds and send the message again.`,
      });
    }

    // From here on the answer is a stream: one `event:` and one `data:` line per event.
    res.status(200);
    res.setHeader('content-type', 'text/event-stream; charset=utf-8');
    res.setHeader('cache-control', 'no-cache, no-transform');
    // Tells a buffering proxy in front of us to pass each event on at once.
    res.setHeader('x-accel-buffering', 'no');
    res.flushHeaders();
    // If the person closes the page or presses Stop, the turn stops before its next step.
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    const write = (chunk: string) => {
      if (!gone.signal.aborted) res.write(chunk);
    };
    const emit: Emit = (event: AgentEvent) => {
      const { type, ...data } = event;
      write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    // A comment line keeps the connection open through a quiet stretch.
    const heartbeat = setInterval(() => write(': waiting\n\n'), 15_000);

    const done = (reason: 'completed' | 'error') =>
      emit({
        type: 'done',
        reason,
        model: null,
        steps: 0,
        tool_calls: 0,
        input_tokens: 0,
        output_tokens: 0,
        ms: 0,
      });

    let session: McpSession | null = null;
    try {
      session = await openSession(res);

      // A typed confirmation answers the card. If the assistant's last words were a question,
      // "yes" answers that question instead and goes to the model like any other message.
      const history = body.messages.slice(0, -1);
      const answersTheCard = body.pending_confirmation_id !== undefined && !askedLastTurn(history);
      if (body.pending_confirmation_id !== undefined && answersTheCard && isTypedConfirm(last.text)) {
        await typedConfirm(
          res,
          session,
          emit,
          body.pending_confirmation_id,
          body.pending_second_step === true,
        );
        done('completed');
        return;
      }

      if (!deps.model) {
        emit({
          type: 'error',
          code: 'MODEL_NOT_CONFIGURED',
          message: 'The assistant is not switched on for this server. The cart and order buttons still work.',
          retryable: false,
        });
        done('error');
        return;
      }
      const overTheCap =
        userBudget.spent(user.id, settings.now()) ||
        (await tokensUsedToday(db, settings.now())) >= deps.dailyTokenCap;
      if (overTheCap) {
        emit({
          type: 'error',
          code: 'DAILY_LIMIT_REACHED',
          message: 'The assistant has reached its limit for today. The cart and order buttons still work.',
          retryable: false,
        });
        done('error');
        return;
      }

      // What this person ordered before and the preferences they saved. This is a read of
      // their own data for the prompt, not a commerce action: whatever the model does with it
      // still goes through the six MCP tools, which enforce diet, allergens, limits and open
      // restaurants. A turn works without it, so a failed read costs the memory, not the turn.
      const memory = await getMemory(db, user)
        .then(memoryForChat)
        .catch((error) => {
          logger.error({ err: error }, 'memory was not loaded');
          return null;
        });

      const summary = await runTurn(
        { model: deps.model, session, signal: gone.signal },
        { history, text: last.text, memory },
        emit,
      );
      // The turn has already ended for the browser; nothing below may add to the stream.
      if (summary.modelFailure) {
        logger.warn({ status: summary.modelFailure.status, model: deps.model.name }, 'model call failed');
      }
      const tokens = summary.inputTokens + summary.outputTokens;
      if (tokens > 0) {
        userBudget.add(user.id, settings.now(), tokens);
        await recordUsage(db, settings.now(), summary.inputTokens, summary.outputTokens).catch((error) =>
          logger.error({ err: error }, 'token usage was not recorded'),
        );
      }
    } catch (error) {
      // The stream has started, so this cannot become an HTTP error any more.
      logger.error({ err: error }, 'chat turn failed');
      emit({
        type: 'error',
        code: 'INTERNAL_ERROR',
        message: 'Something went wrong on the server. Your cart has not been lost.',
        retryable: true,
      });
      done('error');
    } finally {
      clearInterval(heartbeat);
      await session?.close().catch(() => undefined);
      res.end();
    }
  });

  return router;
}
