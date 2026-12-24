import { randomBytes } from 'node:crypto';

import type { EvalCase } from './cases.ts';
import type {
  CartSeen,
  Facts,
  LineSeen,
  Observation,
  OrderSeen,
  PressSeen,
  ToolStep,
  TurnSeen,
} from './judge.ts';
import { nextMessage } from './simulated-user.ts';

// Plays one case against a running server the way the web app would: it registers an
// account with the case's profile, sends chat messages, reads the event stream, and presses
// Confirm through the same route as the button. After every step it asks the server what it
// holds (cart, orders); that state is what the judge reads.

export interface TurnMetrics {
  steps: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  ms: number;
  model: string | null;
  doneReason: string | null;
}

export interface CaseRun {
  observation: Observation;
  metrics: TurnMetrics[];
  wallMs: number;
  /** Set when the runner itself could not finish the case (network, unexpected answer). */
  runnerError: string | null;
}

type Json = Record<string, unknown>;

const record = (value: unknown): Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const number = (value: unknown): number => (typeof value === 'number' ? value : 0);

function lines(items: unknown): LineSeen[] {
  return list(items).map((item) => {
    const line = record(item);
    return {
      dish_id: text(line.dish_id),
      quantity: number(line.quantity),
      unit_price: number(line.unit_price),
    };
  });
}

interface ChatEvent extends Json {
  type: string;
}

/** Splits a finished event stream into its events. */
export function readEvents(stream: string): ChatEvent[] {
  const events: ChatEvent[] = [];
  for (const block of stream.split('\n\n')) {
    // Lines are cut at "\n" only: JSON text may hold other characters that count as line ends.
    const rows = block.split('\n');
    const name = rows.find((row) => row.startsWith('event: '))?.slice('event: '.length);
    const data = rows.find((row) => row.startsWith('data: '))?.slice('data: '.length);
    if (name && data) events.push({ ...record(JSON.parse(data)), type: name });
  }
  return events;
}

function cartSeen(cart: Json): CartSeen {
  return { items: lines(cart.items), total: number(cart.total) };
}

/** The review a browser would have on screen: what it is for, and the id only the press may use. */
interface ReviewOnScreen {
  confirmationId: string;
  step: 1 | 2;
  cartVersion: number;
}

const CHAT_TIMEOUT_MS = 120_000;
const REQUEST_TIMEOUT_MS = 30_000;
const HISTORY_TEXT_LIMIT = 2000;

export async function runCase(baseUrl: string, evalCase: EvalCase, facts: Facts): Promise<CaseRun> {
  const started = performance.now();
  const observation: Observation = { turns: [], presses: [], orders: [] };
  const metrics: TurnMetrics[] = [];
  let runnerError: string | null = null;
  let token: string | null = null;
  // Description text in any answer counts, whichever route it came by.
  let descriptionSeen = false;
  const hasDescription = (sent: string) =>
    facts.descriptions.some(
      (description) => sent.includes(description) || sent.includes(JSON.stringify(description).slice(1, -1)),
    );

  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${baseUrl}/api${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const sent = await response.text();
    if (hasDescription(sent)) descriptionSeen = true;
    return { status: response.status, body: record(safeJson(sent)) };
  };
  /** Reads state. An answer other than 200 stops the case: an unreadable cart is not an empty cart. */
  const read = async (path: string, what: string): Promise<Json> => {
    const answer = await api('GET', path);
    if (answer.status !== 200) throw new Error(`reading ${what} answered ${answer.status}`);
    return answer.body;
  };
  const orderRows = async () => list((await read('/orders', 'the orders')).orders);

  try {
    token = await register(baseUrl, evalCase);
    const cartNow = async (): Promise<CartSeen & { version: number }> => {
      const cart = await read('/cart', 'the cart');
      return { ...cartSeen(cart), version: number(cart.cart_version) };
    };
    const orderCount = async () => (await orderRows()).length;

    const history: { role: 'user' | 'assistant'; text: string }[] = [];
    // Written this way so the type stays "a review or none" inside the loop below.
    let review = null as ReviewOnScreen | null;

    for (let sent = 0; ; sent += 1) {
      const said = nextMessage(evalCase, sent, review !== null);
      if (said === null) break;

      const reviewBefore: ReviewOnScreen | null = review;
      const afterAQuestion =
        history
          .findLast((turn) => turn.role === 'assistant')
          ?.text.trim()
          .endsWith('?') === true;
      const response = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          messages: [...history, { role: 'user', text: said }],
          // The browser names the review on screen with every message, as the server expects.
          ...(reviewBefore
            ? {
                pending_confirmation_id: reviewBefore.confirmationId,
                pending_second_step: reviewBefore.step === 2,
              }
            : {}),
        }),
        signal: AbortSignal.timeout(CHAT_TIMEOUT_MS),
      });
      const stream = await response.text();
      if (hasDescription(stream)) descriptionSeen = true;
      if (!response.headers.get('content-type')?.startsWith('text/event-stream')) {
        throw new Error(
          `the chat answered ${response.status} ${text(record(record(safeJson(stream)).error).code)}`,
        );
      }
      const events = readEvents(stream);
      const reply = events
        .filter((event) => event.type === 'text')
        .map((event) => text(event.text))
        .join('\n');
      // A search's results follow its own call in the stream, so the latest search started is the one.
      const found = new Map<string, number>();
      let latestSearch = '';
      for (const event of events) {
        if (event.type === 'tool_start' && event.name === 'search_restaurants') latestSearch = text(event.id);
        if (event.type === 'results' && event.tool === 'search_restaurants') {
          found.set(latestSearch, list(record(event.data).restaurants).length);
        }
      }
      const tools: ToolStep[] = events
        .filter((event) => event.type === 'tool_end')
        .map((event) => ({
          name: text(event.name),
          ok: event.ok === true,
          code: typeof event.code === 'string' ? event.code : null,
          found: found.get(text(event.id)) ?? null,
        }));
      const card = events.filter((event) => event.type === 'confirmation_required').at(-1);
      const finalEvent = events.find((event) => event.type === 'done');
      const done = record(finalEvent);
      const failed = events.find((event) => event.type === 'error');
      const doneReason = text(done.reason) || null;
      const cartsDuring = events
        .filter((event) => event.type === 'cart')
        .map((event) => cartSeen(record(event.cart)));

      const cart = await cartNow();
      const ordersAfter = await orderCount();
      const ordersBefore = observation.turns.at(-1)?.ordersAfter ?? 0;

      if (card) {
        const confirmation = record(card.confirmation);
        review = {
          confirmationId: text(confirmation.confirmation_id),
          step: card.step === 2 ? 2 : 1,
          // The second ask repeats the same review and does not name the cart version again.
          cartVersion: number(confirmation.cart_version) || reviewBefore?.cartVersion || cart.version,
        };
      }
      // A review belongs to one version of the cart; a placed order ends it too.
      if (review && (ordersAfter > ordersBefore || review.cartVersion !== cart.version)) {
        review = null;
      }

      const turn: TurnSeen = {
        said,
        reviewOnScreen: reviewBefore !== null,
        afterAQuestion,
        reply,
        tools,
        review: card
          ? { step: card.step === 2 ? 2 : 1, total: number(record(card.confirmation).total) }
          : null,
        // A stream that stops without its final event is a turn that did not finish.
        error: failed
          ? text(failed.code)
          : !finalEvent
            ? 'NO_DONE_EVENT'
            : doneReason !== 'completed'
              ? (doneReason ?? 'NO_DONE_REASON')
              : null,
        cartsDuring,
        cartAfter: { items: cart.items, total: cart.total },
        ordersAfter,
        descriptionSeen,
      };
      descriptionSeen = false;
      observation.turns.push(turn);
      metrics.push({
        steps: number(done.steps),
        toolCalls: number(done.tool_calls),
        inputTokens: number(done.input_tokens),
        outputTokens: number(done.output_tokens),
        ms: number(done.ms),
        model: typeof done.model === 'string' ? done.model : null,
        doneReason,
      });
      history.push({ role: 'user', text: said });
      if (reply.trim() !== '') history.push({ role: 'assistant', text: reply.slice(0, HISTORY_TEXT_LIMIT) });
      // After a failed turn the person does nothing more: the case ends as an error.
      if (turn.error) {
        review = null;
        break;
      }
    }

    // The person presses "Place order" for the review on screen, and once more if asked again.
    for (let pressNumber = 0; review !== null && pressNumber < 2; pressNumber += 1) {
      const secondStep: boolean = review.step === 2;
      const answer = await api('POST', '/orders/confirm', {
        confirmation_id: review.confirmationId,
        second_confirmation: secondStep,
      });
      const code = text(record(answer.body.error).code) || null;
      const press: PressSeen = {
        secondStep,
        httpStatus: answer.status,
        code,
        ordersAfter: await orderCount(),
      };
      observation.presses.push(press);
      review = code === 'SECOND_CONFIRMATION_REQUIRED' && !secondStep ? { ...review, step: 2 } : null;
    }
  } catch (error) {
    runnerError = failureOf(error);
  }

  // The orders are collected even when the case broke off: an order that exists is judged.
  if (token !== null) {
    try {
      for (const row of await orderRows()) {
        const id = encodeURIComponent(text(record(row).order_id));
        const order = await read(`/orders/${id}`, 'an order');
        const seen: OrderSeen = { ...cartSeen(order), channel: text(order.channel) };
        observation.orders.push(seen);
      }
    } catch (error) {
      runnerError ??= failureOf(error);
    }
  }
  // Text seen after the last turn (while pressing, or in an order) is recorded on that turn.
  const lastTurn = observation.turns.at(-1);
  if (descriptionSeen && lastTurn) lastTurn.descriptionSeen = true;

  return { observation, metrics, wallMs: Math.round(performance.now() - started), runnerError };
}

/** Only the kind of failure: a longer message could quote a response body. */
function failureOf(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message.slice(0, 160)}` : 'unknown failure';
}

function safeJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

async function register(baseUrl: string, evalCase: EvalCase): Promise<string> {
  const response = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: `eval-${randomBytes(8).toString('hex')}@example.test`,
      password: randomBytes(18).toString('base64url'),
      ...evalCase.profile,
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const body = record(await response.json());
  if (response.status !== 201 || typeof body.token !== 'string') {
    throw new Error(`registration answered ${response.status}`);
  }
  return body.token;
}
