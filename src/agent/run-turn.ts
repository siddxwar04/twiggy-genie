import { honestWording, wordingStream } from './honest-wording.ts';
import type { McpSession, ToolOutcome } from './mcp-session.ts';
import { type ChatMessage, type ChatModel, ModelError, type ToolCall, type ToolDefinition } from './model.ts';
import { askedLastTurn, buildMessages, type HistoryTurn, type TurnMemory } from './prompt.ts';
import { statedLimit } from './stated-limit.ts';
import { isTypedConfirm } from './typed-confirm.ts';

// One turn of the chat agent: the person's message in, a stream of events out.
//
// The model interprets and proposes; this code decides what it may do; a person presses the
// button. Concretely: the model gets six tools and none of them places or cancels an order,
// a limit stated in chat is put into the tool calls here, and the confirmation card is built
// from the server's own preview, not from anything the model wrote.

/** The only tools the model may call. `place_order` and `cancel_order` are deliberately absent. */
export const MODEL_TOOLS: readonly string[] = [
  'search_restaurants',
  'get_menu',
  'add_to_cart',
  'view_cart',
  'preview_order',
  'track_order',
];

/** Tools that accept `max_total`; a stated limit is forced into every call to one of them. */
const TOOLS_TAKING_A_LIMIT: ReadonlySet<string> = new Set([
  'search_restaurants',
  'get_menu',
  'add_to_cart',
  'preview_order',
]);

/**
 * What the model is told about `mode` of `add_to_cart`. For an outside client the argument
 * is optional and adds by default. A model given that description answered "make it two"
 * with a plain quantity of 2, which added two more to the one already in the order. So the
 * model must choose every time, and is told which word of the customer means which mode.
 */
const MODE_FOR_MODEL =
  'Required. "set": the order holds exactly `quantity` of this dish afterwards; use it whenever the customer says how many they want in the end ("make it two" is "set" with quantity 2, not two more). "add": `quantity` more on top of what the order holds; use it for a dish that is not in the order yet and for "one more". "remove" takes the dish out.';

/**
 * The six tools as the model is shown them. `replace_cart` is taken out of `add_to_cart`:
 * it empties the customer's order to start one at another restaurant, and throwing dishes
 * away is the customer's decision, made with a button. A model that had the argument used
 * it on its own to make an order fit a new limit. `mode` is shown as required, with its
 * own description (see MODE_FOR_MODEL).
 */
export function toolsForModel(offered: readonly ToolDefinition[]): ToolDefinition[] {
  return offered
    .filter((tool) => MODEL_TOOLS.includes(tool.name))
    .map((tool) => {
      const properties = tool.parameters.properties;
      if (tool.name !== 'add_to_cart' || !isRecord(properties)) return tool;
      const { replace_cart: _notOffered, ...shown } = properties;
      const mode = isRecord(shown.mode) ? shown.mode : { type: 'string', enum: ['add', 'set', 'remove'] };
      const required = Array.isArray(tool.parameters.required) ? tool.parameters.required : [];
      return {
        ...tool,
        parameters: {
          ...tool.parameters,
          properties: { ...shown, mode: { ...mode, description: MODE_FOR_MODEL } },
          required: [...required.filter((name) => name !== 'mode'), 'mode'],
        },
      };
    });
}

/** The arguments without `replace_cart`, under any spelling a model gives it ("replaceCart", "replacement_cart"). */
export function withoutStartingAgain(args: Record<string, unknown>): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(args)) {
    if (!name.toLowerCase().includes('replace')) kept[name] = value;
  }
  return kept;
}

/**
 * The arguments of an add with the dish under its proper name. A model sometimes writes
 * "id" or "dish"; the server reads those too, but the rules here and the page look at
 * `dish_id`.
 */
export function withDishId(args: Record<string, unknown>): Record<string, unknown> {
  if (typeof args.dish_id === 'string') return args;
  for (const name of ['id', 'dishId', 'dish', 'item_id', 'item']) {
    const value = args[name];
    if (typeof value !== 'string') continue;
    const { [name]: _moved, ...rest } = args;
    return { ...rest, dish_id: value };
  }
  return args;
}

export interface TurnLimits {
  /** Model calls per turn. A normal order is four: search, add, preview, reply. */
  maxSteps: number;
  maxToolCalls: number;
  /** The whole turn, so the stream ends before a proxy cuts it. */
  turnMs: number;
}

export const DEFAULT_LIMITS: TurnLimits = { maxSteps: 6, maxToolCalls: 8, turnMs: 45_000 };

export type DoneReason = 'completed' | 'step_limit' | 'timeout' | 'stopped' | 'error';

export type AgentEvent =
  | { type: 'tool_start'; id: string; name: string; arguments: Record<string, unknown> }
  | {
      type: 'tool_end';
      id: string;
      name: string;
      ok: boolean;
      code: string | null;
      message: string | null;
      next_step: string | null;
      ms: number;
    }
  | { type: 'results'; tool: string; data: Record<string, unknown> }
  /** A piece of the reply while the model is still writing it. The `text` event that follows carries the whole of it. */
  | { type: 'text_delta'; text: string }
  | { type: 'text'; text: string }
  | { type: 'cart'; cart: Record<string, unknown> }
  | { type: 'confirmation_required'; step: 1 | 2; confirmation: Record<string, unknown> }
  | { type: 'order'; order: Record<string, unknown> }
  | { type: 'error'; code: string; message: string; retryable: boolean }
  | {
      type: 'done';
      reason: DoneReason;
      model: string | null;
      steps: number;
      tool_calls: number;
      input_tokens: number;
      output_tokens: number;
      ms: number;
    };

export type Emit = (event: AgentEvent) => void;

export interface TurnInput {
  /** Earlier turns, kept by the browser. */
  history: HistoryTurn[];
  /** The new message. */
  text: string;
  /**
   * What the customer ordered before and the preferences they saved, read by the chat route
   * for the signed-in person. Absent or null when it is switched off or empty.
   */
  memory?: TurnMemory | null;
}

export interface TurnDeps {
  model: ChatModel;
  session: McpSession;
  limits?: TurnLimits;
  /** Aborted when the person has gone away; the turn then stops before its next step. */
  signal?: AbortSignal;
}

export interface TurnSummary {
  reason: DoneReason;
  inputTokens: number;
  outputTokens: number;
  /** Set when the provider failed: its HTTP status if it gave one. For the server log only. */
  modelFailure: { status: number | null } | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pick(body: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const key of keys) if (key in body) picked[key] = body[key];
  return picked;
}

const CART_FIELDS = [
  'restaurant',
  'items',
  'total',
  'currency',
  'cart_version',
  'constraints',
  'within_profile_budget',
  'within_stated_limit',
  'warnings',
];

/** An order as the browser shows it, taken from a `place_order` or `track_order` result. */
export const ORDER_FIELDS: readonly string[] = [
  'order_id',
  'status',
  'total',
  'currency',
  'restaurant',
  'items',
  'placed_at',
  'estimated_delivery_at',
  'eta_minutes',
  'timeline',
  'can_cancel',
  'cancelled_at',
  'channel',
];

const CONFIRMATION_FIELDS = [
  'confirmation_id',
  'expires_at',
  // The browser compares this with the cart it shows: a different number means the card is out of date.
  'cart_version',
  'restaurant',
  'items',
  'total',
  'currency',
  'eta_minutes',
  // The server's sentence on where the estimate was measured to; shown as it is.
  'eta_basis',
  'checks',
  'requires_second_confirmation',
  'second_confirmation_reasons',
];

/** What the app says to a bare "yes" or "confirm" when the cart is empty and nothing was asked. */
const NOTHING_TO_CONFIRM =
  'There is nothing waiting to confirm, and your cart is empty. What would you like to order?';

/** The cart as the browser shows it, taken from a `view_cart` or `add_to_cart` result. */
export function cartEvent(body: Record<string, unknown>): AgentEvent {
  return { type: 'cart', cart: pick(body, CART_FIELDS) };
}

/** The confirmation card, built from the server's preview. The model never supplies any of it. */
export function confirmationEvent(body: Record<string, unknown>, step: 1 | 2): AgentEvent {
  return { type: 'confirmation_required', step, confirmation: pick(body, CONFIRMATION_FIELDS) };
}

/** A whole menu (25 dishes in the dataset) fits; anything longer has its lists cut, in stages. */
const RESULT_CHARS_FOR_MODEL = 16_000;
const LIST_LIMITS_FOR_MODEL = [30, 15, 8];
const LISTS_IN_RESULTS = ['restaurants', 'dishes', 'alternatives'];

/**
 * What the model is shown of a tool result. The confirmation id is left out: the model has
 * no use for it, and it must not appear in the conversation text. A very long list is cut
 * and the number left out is stated, so one result cannot crowd out everything else.
 */
export function resultForModel(body: Record<string, unknown>): string {
  const { profile: _profile, eta_basis: _basis, confirmation_id: confirmationId, ...shown } = body;
  if (confirmationId !== undefined) {
    shown.confirmation = 'Ready. The app now shows the customer the review with a "Place order" button.';
  }
  const lengths = new Map<string, number>();
  for (const key of LISTS_IN_RESULTS) {
    const list = shown[key];
    if (Array.isArray(list)) lengths.set(key, list.length);
  }
  let text = JSON.stringify(shown);
  for (const limit of LIST_LIMITS_FOR_MODEL) {
    if (text.length <= RESULT_CHARS_FOR_MODEL) break;
    for (const [key, length] of lengths) {
      if (length > limit) {
        shown[key] = (shown[key] as unknown[]).slice(0, limit);
        shown[`${key}_not_shown`] = length - limit;
      }
    }
    text = JSON.stringify(shown);
  }
  return text;
}

/** A limit as a tool result or a model argument may carry it: a number, or digits in a string. */
function readRupees(value: unknown): number | null {
  const amount = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof amount === 'number' && Number.isFinite(amount) ? amount : null;
}

/**
 * Adds the limit to a tool call. The model may pass a lower one of its own; a higher one,
 * or one that cannot be read, is replaced. The server keeps the lowest it has been given.
 */
function withLimit(call: ToolCall, limit: number | null): Record<string, unknown> {
  if (limit === null || !TOOLS_TAKING_A_LIMIT.has(call.name)) return call.arguments;
  const own = readRupees(call.arguments.max_total);
  return { ...call.arguments, max_total: own === null ? limit : Math.min(own, limit) };
}

const STOPPED_TEXT = 'I could not finish that. Your cart is shown as it is now.';
const MODEL_OFF_TEXT = 'The assistant could not answer just now. Your cart is shown as it is now.';
const MODEL_OFF_WITH_SEARCH_TEXT =
  'The assistant could not answer just now, so this is a plain search for your words. You can add a dish, review your order and place it with the buttons.';
/** The search tool takes up to 200 characters; a longer message is not a search. */
const PLAIN_SEARCH_CHARS = 200;

/**
 * The search arguments that can only come from something the customer asked for: what to
 * eat, or a limit on price, spice or time. The others (city, diet, open, rating, how many)
 * repeat the profile or are the model's own pick.
 */
const SEARCH_ARGUMENTS_FROM_A_REQUEST = [
  'query',
  'cuisine',
  'max_price',
  'max_eta_minutes',
  'price_band',
  'min_spice_level',
  'max_spice_level',
  'max_total',
];

/** True when a search carries something the customer asked for. */
function searchesForSomething(args: Record<string, unknown>): boolean {
  return SEARCH_ARGUMENTS_FROM_A_REQUEST.some((name) => {
    const value = args[name];
    return value !== undefined && value !== null && String(value).trim() !== '';
  });
}

const OTHER_RESTAURANT =
  'The customer\'s order holds dishes from another restaurant, and one order comes from one restaurant. You cannot empty their order. Call no more tools. Tell them this in one or two sentences, and that they can keep their order or press "Start a new order with this" on the dish the app now shows.';

const ORDER_MOVED_ELSEWHERE =
  "That dish is from another restaurant than the order the customer had when they wrote, so it was not kept in the order. Starting an order at another restaurant is the customer's own press, never yours. Call no more tools. Say plainly what is in their order now (look at the cart in the last tool result), which dishes you took out if you took any out, and that they can add the dish the app now shows with its own button.";

/** The restaurant a cart's dishes are from; null for an empty cart. */
function restaurantOf(cart: Record<string, unknown>): string | null {
  const hasItems = Array.isArray(cart.items) && cart.items.length > 0;
  return hasItems && isRecord(cart.restaurant) && typeof cart.restaurant.id === 'string'
    ? cart.restaurant.id
    : null;
}

/** The ids of the dishes in a search or menu result, to know which rows are already on screen. */
function dishIdsIn(body: Record<string, unknown>): string[] {
  const ids: string[] = [];
  const collect = (dishes: unknown) => {
    if (!Array.isArray(dishes)) return;
    for (const dish of dishes) if (isRecord(dish) && typeof dish.id === 'string') ids.push(dish.id);
  };
  collect(body.dishes);
  for (const list of [body.restaurants, body.alternatives]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (!isRecord(entry)) continue;
      // A search row carries its dishes as `matching_dishes`; a group of alternatives holds rows.
      collect(entry.matching_dishes);
      if (Array.isArray(entry.restaurants)) {
        for (const restaurant of entry.restaurants)
          if (isRecord(restaurant)) collect(restaurant.matching_dishes);
      }
    }
  }
  return ids;
}

const ASK_FIRST =
  'The customer has not said what they would like, so do not choose a dish for them. Call no more tools. Ask one short question, ending with a question mark, that names two or three of the options you found.';

/** Runs one turn. Every outcome, including a failure, ends with exactly one `done` event. */
export async function runTurn(deps: TurnDeps, input: TurnInput, emit: Emit): Promise<TurnSummary> {
  const { model, session } = deps;
  const limits = deps.limits ?? DEFAULT_LIMITS;
  const started = performance.now();
  const deadline = started + limits.turnMs;

  let steps = 0;
  let toolCalls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  /** The last preview of this turn that no later cart change has made stale. */
  let pendingPreview: Record<string, unknown> | null = null;
  let modelFailure: TurnSummary['modelFailure'] = null;

  const finish = (reason: DoneReason): TurnSummary => {
    emit({
      type: 'done',
      reason,
      model: model.name,
      steps,
      tool_calls: toolCalls,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      ms: Math.round(performance.now() - started),
    });
    return { reason, inputTokens, outputTokens, modelFailure };
  };

  /** The cart as the server has it now; sent whenever something may have changed. */
  const showCart = async (): Promise<Record<string, unknown> | null> => {
    const cart = await session.call('view_cart', {}).catch(() => null);
    if (!cart?.ok) return null;
    emit(cartEvent(cart.body));
    return cart.body;
  };

  const stopWith = async (reason: DoneReason, code: string, message: string, retryable: boolean) => {
    emit({ type: 'error', code, message, retryable });
    await showCart();
    return finish(reason);
  };

  let tools: ToolDefinition[];
  let messages: ChatMessage[];
  let limit: number | null;
  let nothingToConfirm = false;
  // For the rule that the model does not choose a dish for a customer who named nothing.
  let saidALimit = false;
  let alreadyAsked = false;
  let dishesInCart: unknown[] = [];
  // The restaurant of the order as the customer left it, when it held anything.
  let restaurantAtStart: string | null = null;
  // A dish the customer ordered before is theirs to name with "my usual" or "the same again".
  const memory = input.memory ?? null;
  const dishesRemembered: unknown[] = [
    ...(memory?.usual_dishes ?? []).map((dish) => dish.dish_id),
    ...(memory?.last_order?.items ?? []).map((item) => item.dish_id),
  ];
  let searchedForSomething = false;
  let searchedWithNothing = false;
  let resultsShown = 0;
  const dishesShown = new Set<string>();
  try {
    // A limit in this message is stored on the server first, by this code, whatever the model
    // goes on to do. `preview_order` is the tool that stores one without changing the cart;
    // its answer is not used, and a confirmation shown earlier for a looser limit goes stale.
    const stated = statedLimit(input.text);
    if (stated !== null) await session.call('preview_order', { max_total: stated });
    saidALimit = stated !== null;

    // A fresh snapshot before the model sees anything: "it" and "the dosa" are resolved from
    // the cart in the database, never from what the model remembers.
    const cart = await session.call('view_cart', {});
    if (!cart.ok) throw new Error('view_cart was refused');
    emit(cartEvent(cart.body));

    // "Yes" or "confirm" with an empty cart, and no question of ours to answer, has nothing
    // it could mean. Code says so and the model is not asked: a model given a bare "yes"
    // chose a dish by itself and prepared an order for it.
    const items: unknown[] = Array.isArray(cart.body.items) ? cart.body.items : [];
    const cartIsEmpty = items.length === 0;
    alreadyAsked = askedLastTurn(input.history);
    dishesInCart = items.map((item) => (isRecord(item) ? item.dish_id : null));
    restaurantAtStart = restaurantOf(cart.body);
    nothingToConfirm = isTypedConfirm(input.text) && cartIsEmpty && !alreadyAsked;

    tools = toolsForModel(await session.listTools());

    // The limit for this turn is the one the server now holds: from this message or an
    // earlier one. It ends when the order is placed or the person removes it.
    const held = isRecord(cart.body.constraints) ? readRupees(cart.body.constraints.max_total) : null;
    limit = held ?? stated;
    messages = buildMessages(input.history, input.text, {
      profile: cart.body.profile ?? null,
      cart: pick(cart.body, ['restaurant', 'items', 'total', 'constraints']),
      statedLimit: limit,
      alreadyAsked,
      memory,
    });
  } catch {
    emit({
      type: 'error',
      code: 'SHOP_UNAVAILABLE',
      message: 'The shop could not be reached just now. Nothing was changed. Please try again.',
      retryable: true,
    });
    return finish('error');
  }
  if (nothingToConfirm) {
    emit({ type: 'text', text: NOTHING_TO_CONFIRM });
    return finish('completed');
  }

  /**
   * Puts one dish on screen as a row, unless this reply already shows it. Used when the dish
   * belongs to another restaurant than the order: the row carries the button with which the
   * customer, not the model, starts a new order.
   */
  const showDish = async (dishId: unknown, restaurantId: unknown): Promise<void> => {
    if (typeof dishId !== 'string' || typeof restaurantId !== 'string' || dishesShown.has(dishId)) return;
    const menu = await session.call('get_menu', { restaurant_id: restaurantId }).catch(() => null);
    if (!menu?.ok || !Array.isArray(menu.body.dishes)) return;
    const dishes = menu.body.dishes.filter((dish) => isRecord(dish) && dish.id === dishId);
    if (dishes.length === 0) return;
    dishesShown.add(dishId);
    emit({ type: 'results', tool: 'get_menu', data: { restaurant: menu.body.restaurant, dishes } });
  };

  /** Runs one tool call for the model and returns what the model is told about it. */
  const runTool = async (call: ToolCall): Promise<string> => {
    toolCalls += 1;
    const toolStarted = performance.now();
    const end = (ok: boolean, code: string | null, message: string | null, nextStep: string | null) =>
      emit({
        type: 'tool_end',
        id: call.id,
        name: call.name,
        ok,
        code,
        message,
        next_step: nextStep,
        ms: Math.round(performance.now() - toolStarted),
      });

    if (!MODEL_TOOLS.includes(call.name)) {
      // Asked for by name anyway (for example after reading injected text). It is not run.
      emit({ type: 'tool_start', id: call.id, name: call.name, arguments: {} });
      end(false, 'TOOL_NOT_AVAILABLE', 'The assistant cannot use this tool.', null);
      return JSON.stringify({
        ok: false,
        error: {
          code: 'TOOL_NOT_AVAILABLE',
          message:
            'This tool is not available to you. Orders are placed and cancelled only when the customer presses a button.',
        },
      });
    }

    const limited = withLimit(call, limit);
    const args = call.name === 'add_to_cart' ? withDishId(withoutStartingAgain(limited)) : limited;
    emit({ type: 'tool_start', id: call.id, name: call.name, arguments: args });

    // The model proposes; it does not choose for a customer who named nothing. When every
    // search of this turn was the model's own idea (no dish, cuisine or limit from the
    // customer), a new dish is not put in the cart: the options are shown and the model
    // is told to ask. This is read from the model's own calls, not from the customer's
    // wording. It does not apply once we have asked, to a dish already in the cart, or to a
    // dish from the customer's own earlier orders (the memory given to this turn): those the
    // customer has named, now or before. The tool still checks every rule for such a dish.
    if (call.name === 'search_restaurants') {
      if (searchesForSomething(args)) searchedForSomething = true;
      else searchedWithNothing = true;
    }
    if (
      call.name === 'add_to_cart' &&
      searchedWithNothing &&
      !searchedForSomething &&
      !saidALimit &&
      !alreadyAsked &&
      !dishesInCart.includes(args.dish_id) &&
      !dishesRemembered.includes(args.dish_id)
    ) {
      end(false, 'ASK_FIRST', 'Genie asks before choosing a dish for you.', null);
      return JSON.stringify({ ok: false, error: { code: 'ASK_FIRST', message: ASK_FIRST } });
    }

    // Either of these can change what the server holds, even when it then refuses, so a
    // confirmation prepared earlier in this turn is no longer offered.
    if (call.name === 'add_to_cart' || call.name === 'preview_order') pendingPreview = null;

    let outcome: ToolOutcome;
    try {
      outcome = await session.call(call.name, args);
    } catch {
      end(false, 'TOOL_UNAVAILABLE', 'The shop did not answer.', null);
      return JSON.stringify({
        ok: false,
        error: {
          code: 'TOOL_UNAVAILABLE',
          message: 'The call did not complete. Look at the cart with view_cart before doing anything else.',
        },
      });
    }

    if (!outcome.ok) {
      const error = isRecord(outcome.body.error) ? outcome.body.error : {};
      const text = (value: unknown) => (typeof value === 'string' ? value : null);
      if (call.name === 'add_to_cart' && error.code === 'CART_RESTAURANT_MISMATCH') {
        // The server's next step ("call again with replace_cart") is for a client that can
        // ask its user. Here the customer is given the dish with its own button instead.
        end(false, 'CART_RESTAURANT_MISMATCH', text(error.message), null);
        const details = isRecord(error.details) ? error.details : {};
        await showDish(details.dish_id ?? args.dish_id, details.dish_restaurant_id);
        return JSON.stringify({
          ok: false,
          error: { code: 'CART_RESTAURANT_MISMATCH', message: OTHER_RESTAURANT },
        });
      }
      end(false, text(error.code), text(error.message), text(error.next_step));
      return resultForModel(outcome.body);
    }

    // One order comes from one restaurant, and moving an order to another restaurant is the
    // customer's press. The model is not offered `replace_cart`, but it can take lines out
    // one at a time (a customer may ask for that), and a scripted model in a review emptied
    // an order that way and filled it from another restaurant in the same turn. So: in a
    // turn that began with dishes in the order, an add that lands at another restaurant is
    // taken out again, and the customer gets the dish with its own button.
    const landedAt = call.name === 'add_to_cart' ? restaurantOf(outcome.body) : null;
    if (restaurantAtStart !== null && landedAt !== null && landedAt !== restaurantAtStart) {
      // Only the dish of this call is taken out again; whatever else is there stays.
      const undone = await session
        .call('add_to_cart', { dish_id: args.dish_id, quantity: 0, mode: 'set' })
        .catch(() => null);
      const cartNow = undone?.ok ? undone.body : outcome.body;
      emit(cartEvent(cartNow));
      end(false, 'CART_RESTAURANT_MISMATCH', 'Genie does not move your order to another restaurant.', null);
      await showDish(args.dish_id, landedAt);
      return JSON.stringify({
        ok: false,
        error: { code: 'CART_RESTAURANT_MISMATCH', message: ORDER_MOVED_ELSEWHERE },
        cart: { items: cartNow.items, total: cartNow.total },
      });
    }

    end(true, null, null, null);
    if (call.name === 'add_to_cart' || call.name === 'view_cart') {
      emit(cartEvent(outcome.body));
    } else if (call.name === 'preview_order') {
      pendingPreview = outcome.body;
    } else if (call.name === 'search_restaurants' || call.name === 'get_menu') {
      resultsShown += 1;
      for (const id of dishIdsIn(outcome.body)) dishesShown.add(id);
      emit({
        type: 'results',
        tool: call.name,
        data: pick(outcome.body, [
          'restaurant',
          'restaurants',
          'dishes',
          'alternatives',
          'suggestions',
          'total_count',
          'dish_count',
          'orderable_count',
          'city',
        ]),
      });
    } else if (call.name === 'track_order') {
      emit({ type: 'order', order: pick(outcome.body, ORDER_FIELDS) });
    }
    return resultForModel(outcome.body);
  };

  /**
   * What the person gets when the model cannot answer and has done nothing yet: their own
   * words, sent as they are to the search tool. It is the same tool with the same token, so
   * every rule holds, and no model is involved. They can go on with the buttons.
   */
  const searchWithTheirWords = async (): Promise<boolean> => {
    const words = input.text.trim();
    if (words.length > PLAIN_SEARCH_CHARS || isTypedConfirm(words)) return false;
    await runTool({ id: 'plain-search', name: 'search_restaurants', arguments: { query: words } });
    return resultsShown > 0;
  };

  while (steps < limits.maxSteps) {
    // Nobody is listening any more: no further model call is paid for and no further tool runs.
    if (deps.signal?.aborted) return finish('stopped');
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      return stopWith('timeout', 'TURN_TIMEOUT', STOPPED_TEXT, true);
    }

    steps += 1;
    let reply: Awaited<ReturnType<ChatModel['complete']>>;
    const timeLeft = AbortSignal.timeout(Math.ceil(remaining));
    // The words go to the browser as the model writes them, already in the wording the data supports.
    const writing = wordingStream((piece) => emit({ type: 'text_delta', text: piece }));
    try {
      reply = await model.complete({
        messages,
        tools,
        onText: writing.push,
        // The last step may not call a tool: a model that has searched again and again is
        // made to say in words where things stand, and the person gets an answer.
        toolChoice: steps === limits.maxSteps ? 'none' : 'auto',
        signal: deps.signal ? AbortSignal.any([timeLeft, deps.signal]) : timeLeft,
      });
    } catch (error) {
      if (deps.signal?.aborted) return finish('stopped');
      // The limit's own signal is asked, not only the clock: a timer may fire a moment before
      // the clock reaches the deadline, and that is still a timeout, not a failure of the model.
      const timedOut = timeLeft.aborted || performance.now() >= deadline;
      if (!timedOut) modelFailure = { status: error instanceof ModelError ? error.status : null };
      // A wrong key or a refused request will fail the same way again; a busy provider may not.
      const retryable = timedOut || !(error instanceof ModelError) || error.retryable;
      // The turn is not restarted: a tool may already have changed the cart, and running it
      // again could add the same dish twice. The cart is shown as it is and the person decides.
      if (timedOut) return stopWith('timeout', 'TURN_TIMEOUT', STOPPED_TEXT, retryable);
      // A model that fails before doing anything leaves the person with a plain search.
      const searched = toolCalls === 0 && (await searchWithTheirWords());
      return stopWith(
        'error',
        'MODEL_UNAVAILABLE',
        searched ? MODEL_OFF_WITH_SEARCH_TEXT : MODEL_OFF_TEXT,
        retryable,
      );
    }
    inputTokens += reply.usage.inputTokens;
    outputTokens += reply.usage.outputTokens;

    // The whole text once more, as one event: it replaces what was streamed, and it is all a
    // client needs that does not follow the pieces.
    writing.end();
    if (reply.text.trim() !== '') emit({ type: 'text', text: honestWording(reply.text) });
    if (reply.toolCalls.length === 0) {
      if (pendingPreview) emit(confirmationEvent(pendingPreview, 1));
      return finish('completed');
    }

    messages.push({ role: 'assistant', text: reply.text, toolCalls: reply.toolCalls });
    for (const call of reply.toolCalls) {
      if (deps.signal?.aborted) return finish('stopped');
      const content =
        toolCalls >= limits.maxToolCalls
          ? JSON.stringify({
              ok: false,
              error: { code: 'TOO_MANY_CALLS', message: 'No more tool calls this turn.' },
            })
          : await runTool(call);
      messages.push({ role: 'tool', callId: call.id, content });
    }
  }

  // Out of steps while the model was still calling tools. What it prepared is still shown.
  emit({ type: 'text', text: STOPPED_TEXT });
  await showCart();
  if (pendingPreview) emit(confirmationEvent(pendingPreview, 1));
  return finish('step_limit');
}
