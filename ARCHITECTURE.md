# Architecture

Twiggy Genie is one Node service with three faces: a food-commerce REST API, a remote MCP server at `/mcp` with eight tools, and Genie, a chat web app whose assistant uses those same tools. It is built on one principle: **AI interprets. Code validates. The user authorizes. The backend executes.** A language model may propose a search, a dish or a review. Whether a dish is allowed, what an order costs and whether an order exists are decided by code and the database, and an order from the chat app needs a recorded human approval.

This document says where each rule lives and how a request flows. [README.md](README.md) says what exists and what was checked, [docs/MCP_GUIDE.md](docs/MCP_GUIDE.md) shows how to connect a client, and [docs/DECISIONS.md](docs/DECISIONS.md) gives the reason for each design decision.

## 1. Components

```mermaid
flowchart TD
  browser["Browser: React web app"]
  outside["Outside MCP client"]
  subgraph service["One Node service: Express 5, TypeScript"]
    rest["REST routes: accounts, cart, search, menu, preview, orders, preferences"]
    events["Order event stream: GET /api/orders/:id/events"]
    chat["Chat route: POST /api/chat"]
    press["Button routes: POST /api/orders/confirm and /api/orders/:id/cancel"]
    loop["Agent loop: src/agent/run-turn.ts"]
    client["MCP client carrying the user's bearer token"]
    mcp["MCP entry: bearer gate, then the eight tools"]
    services["Commerce services: search, cart, orders"]
    policy["Policy: pure rule functions"]
    memory["Preference service"]
  end
  model["Model provider: Chat Completions over HTTP"]
  db[("Postgres: Neon, or PGlite locally")]
  browser --> rest
  browser --> events
  browser --> chat
  browser --> press
  outside --> mcp
  chat --> loop
  chat --> memory
  loop --> model
  loop --> client
  press --> client
  press --> services
  client --> mcp
  mcp --> services
  rest --> services
  rest --> memory
  events --> services
  services --> policy
  memory --> policy
  services --> db
  memory --> db
```

The agent loop has no import path into the cart or the orders. It holds an MCP client (`src/agent/mcp-session.ts`) whose `fetch` hands each request to the same entry function that serves `POST /mcp` (`src/mcp/entry.ts`), with the signed-in person's own token in the `Authorization` header. The entry authenticates that token again on every call. The assistant can therefore do exactly what that person could do from any MCP client.

Two calls in `src/http/chat-routes.ts` go to a service directly and are not tool calls: `recordApproval` (writes the human approval on a preview before `place_order` is called over MCP) and `getMemory` (reads what is remembered, for the prompt). Neither is reachable by the model.

### The order path

```mermaid
sequenceDiagram
  participant U as Person
  participant W as Web app
  participant S as Chat and button routes
  participant M as MCP tools
  participant O as Orders service
  participant D as Postgres
  U->>W: asks for a dish
  W->>S: POST /api/chat
  S->>M: search_restaurants, add_to_cart, preview_order
  M->>O: previewOrder
  O->>D: lock cart, check every rule, insert preview
  O-->>S: confirmation_id, items, total
  S-->>W: confirmation_required event built from the preview
  U->>W: presses Place order
  W->>S: POST /api/orders/confirm
  S->>O: recordApproval for this user's unused preview
  S->>M: place_order with the confirmation_id
  M->>O: placeOrder
  O->>D: one transaction, check again, insert order, mark preview consumed, empty cart
  O-->>W: order with status PLACED
  W->>S: opens the order event stream
  S-->>W: status events until DELIVERED or CANCELLED
```

An outside MCP client follows the same path from `preview_order` to `place_order` without the approval step: its order is stored with `channel` `mcp` and no `human_approved_at`.

## 2. Layers and where rules live

| Directory | Responsibility | Must never be there |
|---|---|---|
| `src/policy` | The rules as pure functions: diet and allergens (`rules.ts`), money (`budget.ts`), delivery estimate and delivery point (`eta.ts`), order lifecycle (`lifecycle.ts`), reading of constraint arguments (`requested-constraints.ts`), vocabularies (`vocabulary.ts`), warnings (`warnings.ts`) | Database access, HTTP, the clock |
| `src/search` | Every catalogue read (`catalogue.ts`), search (`search-service.ts`), menu (`menu-service.ts`) | A second definition of a diet or allergen rule; a query that selects `description` |
| `src/cart` | The cart: one per user, one restaurant, versioned, row-locked (`cart-service.ts`) | Prices taken from a request |
| `src/orders` | Preview, place, track, cancel, record approval (`order-service.ts`) | A way to create an order outside the placing transaction |
| `src/preferences` | Preference memory (`preference-service.ts`) | Anything that decides what may be ordered |
| `src/auth` | Tokens, passwords, accounts, evaluation users, profile normalisation | A user id read from a request |
| `src/catalog` | Dataset validation and import | Trust in dataset text |
| `src/mcp` | Entry function, tool wrapper, result schemas, eight thin tools | Business rules |
| `src/http` | Express app and routes; sign-in, chat, voice and stream limits | Business rules |
| `src/agent` | Model interface and client, turn loop, prompt, stated-limit reader, typed-confirm words, wording corrector, transcriber | Direct access to cart or orders; a tool that places or cancels |
| `src/db` | Schema (`schema.ts`) and client (`client.ts`) | — |
| `web/src` | The React app | Totals, verdicts on dishes, order status computed in the browser |

Routes and tools are thin adapters. Every diet, allergen, budget, open-restaurant, ownership and confirmation rule is in `src/policy`, `src/cart`, `src/orders` and `src/search`. A REST route and the tool of the same purpose call the same service function. `GET /api/restaurants` goes one step further: it passes its query string to `searchRestaurantsTool.call`, so search over REST is answered by the tool's own code (`src/http/commerce-routes.ts`).

Services take typed arguments and either return a typed result or throw `AppError` with a stable code (`src/errors.ts`). External input is validated with Zod at the edge.

## 3. Data model

All tables are declared in `src/db/schema.ts`. The SQL migrations in `drizzle/` (`drizzle/0000_initial.sql` to `drizzle/0007_preferences.sql`) are generated from it.

| Table | Purpose | Key columns |
|---|---|---|
| `restaurants` | Catalogue, loaded from the dataset, read-only afterwards | `id` (dataset id such as `R001`), `name`, `city`, `cuisine`, `description`, `lat`, `lng`, `rating`, `open_hours`, `is_open`, `price_band` |
| `dishes` | Catalogue | `id` (such as `D0001`), `restaurant_id`, `name`, `veg_type`, `jain_friendly`, `spice_level`, `allergens`, `price`, `prep_minutes`, `rating` |
| `users` | Web accounts and evaluation users | `id`, `kind` (`web` or `eval`), `email` (unique), `password_hash`, `address`, `city`, `delivery_lat`, `delivery_lng`, `diet`, `allergens`, `unknown_allergens`, `budget`, `profile_notes` |
| `auth_tokens` | Bearer tokens, stored as hashes | `token_hash` (primary key), `user_id`, `kind`, `expires_at` |
| `carts` | One cart per user | `id`, `user_id` (unique), `restaurant_id`, `version`, `extra_allergens`, `stricter_diet`, `stated_max_total` |
| `cart_items` | Cart lines, one per dish | `cart_id`, `dish_id` (together the primary key), `quantity`, `added_at` |
| `previews` | Confirmations; the row id is the `confirmation_id` | `id`, `user_id`, `cart_version`, `total`, `content_hash`, `expires_at`, `step1_at`, `approved_at`, `approved_channel`, `consumed_at` |
| `orders` | Placed orders with their whole schedule | `id`, `user_id`, `preview_id` (required and unique), `restaurant_id`, `total`, `eta_minutes`, `channel`, `human_approved_at`, `placed_at`, `accepted_at`, `preparing_at`, `out_for_delivery_at`, `delivered_at`, `cancelled_at` |
| `order_items` | What was ordered, with name and price copied at that moment | `order_id`, `dish_id`, `name`, `unit_price`, `quantity` |
| `preferences` | Saved preferences and the two memory controls | `user_id` (primary key), `memory_enabled`, `forget_before`, `favourite_cuisines`, `spice` |
| `llm_usage` | Model tokens used per UTC day, for the daily cap | `day`, `input_tokens`, `output_tokens`, `turns` |

- **Ownership** is a `user_id` foreign key on `auth_tokens`, `carts`, `previews`, `orders` and `preferences`. Every query for a cart, preview or order filters by the user resolved from the token. No route or tool takes a user id.
- **Money** is integer rupees. A total is `totalOf` in `src/policy/budget.ts`: the sum of `price × quantity` read from `dishes`. There are no fees or taxes.
- **Time** is stored as `timestamp with time zone` and returned as ISO 8601 in UTC. The web app formats it in Indian time (`timeZone: 'Asia/Kolkata'` in `web/src/lib/format.ts`).
- **CHECK constraints** repeat the data rules in the database: id patterns, the city, diet and allergen vocabularies, positive prices, quantity between 1 and `MAX_LINE_QUANTITY` (100), "a Jain-friendly dish is vegetarian", and the order of an order's stage times.
- The embedded PGlite database and real Postgres run the same schema and migrations (`src/db/client.ts`).

## 4. Authentication and isolation

- **Tokens** (`src/auth/tokens.ts`) are opaque: the prefix `tg_` and 32 random bytes. Only the SHA-256 hash is stored. `authenticate` looks the hash up by primary key, joins the user and requires `expires_at` to be in the future. A web token lives 7 days. An evaluation token is valid until the end of 31 January 2027, Indian time. A token is read only from the `Authorization: Bearer` header.
- **Web accounts** (`src/auth/accounts.ts`, `src/http/account-routes.ts`): `POST /api/auth/register`, `/api/auth/login`, `/api/auth/logout`, `GET` and `PATCH /api/profile`. Passwords are hashed with scrypt (`src/auth/passwords.ts`). Sign-in answers the same for an unknown email and a wrong password, after the same hashing work. Logging out deletes that one token row.
- **Evaluation tokens**: `POST /api/eval/token` takes `{diet, allergens, city, budget}` and returns exactly `{"token": "..."}` (`src/http/app.ts`, `src/auth/eval-user.ts`). The body is read as text whatever its `Content-Type` (`src/http/loose-body.ts`), and a body that is a JSON object is never refused. `src/auth/profile-normalise.ts` maps unusual input onto the vocabularies and takes the stricter reading when a value is unclear. What was assumed is stored in `profile_notes` and reported as a `PROFILE_ADJUSTED` warning on every tool result. The user and the token are written in one transaction.
- **Web-only routes**: `webAccountOnly` refuses an evaluation token on the routes that spend model usage, record a human click or can loosen a rule: chat, voice, confirm, cancel by button, `PATCH /api/profile` and the three `DELETE /api/cart/constraints/...` routes.
- **Isolation**: another user's resource is answered exactly like one that does not exist.
  - Cart: `carts.user_id` is unique and the cart is found by the caller's id only.
  - Confirmation: looked up by `id` and `user_id` together; a miss is `CONFIRMATION_INVALID`, the same as a made-up id (`src/orders/order-service.ts`).
  - Order: `findOrder` filters by `id` and `user_id`; a miss is `NOT_FOUND` with the same message.
  - Order stream: the order is read through `trackOrder` before the stream starts, so a foreign id is an ordinary `404`. The token is authenticated again at every look.
  - Memory: the preference routes take no user id.
  - An argument such as `user_id` on a tool is not read; its name is echoed in `ignored_arguments`.
- **Sign-in limits** (`src/http/auth-limits.ts`) are sliding windows of ten minutes kept in memory: failed sign-ins per email and address, per email everywhere, per address, sign-ins per address and registrations per address. A limited request gets `429` with `Retry-After` before any password is hashed.

## 5. The commerce rules

| Rule | As implemented | File |
|---|---|---|
| Diet | `nonveg` allows all; `eggetarian` allows `veg_type` `veg` or `egg`; `veg` allows `veg`; `jain` allows `veg` with `jain_friendly` true (`dietAllows`) | `src/policy/rules.ts` |
| Allergens | Vocabulary: `dairy`, `gluten`, `soy`, `peanut`, `tree_nut`, `egg`, `shellfish`. A dish is blocked when it lists one of the allergens in force (`conflictingAllergens`). Results say `listed_allergens`: what the catalogue lists, not a guarantee | `src/policy/rules.ts`, `src/policy/vocabulary.ts` |
| Unknown allergen | In a profile it is kept in `unknown_allergens`, warned about on every result, and blocks preview and placing with `ALLERGEN_NOT_TRACKED`. As a tool argument on `add_to_cart` or `preview_order` it stops the call with the same code | `src/orders/order-service.ts`, `src/cart/cart-service.ts` |
| Arguments only tighten | `tightenExtras` keeps the stricter diet, unions the allergens and takes the lower limit. `effectiveConstraints` combines the profile with what the cart stores. A looser request is not applied | `src/policy/rules.ts` |
| Strict reading of constraints | A `diet` that is not one of the four, or a `max_total` that is not a plain amount, stops the call with `VALIDATION_ERROR` | `src/policy/requested-constraints.ts` |
| Stored for the order | Constraints sent with `add_to_cart` or `preview_order` are saved on the cart (`stricter_diet`, `extra_allergens`, `stated_max_total`) before the dish is looked at, and stay saved if the call is then refused. Lines that no longer fit are removed and reported in `removed_items` | `src/cart/cart-service.ts` |
| Loosening | Only a signed-in web account can take back one stated rule at a time (`removeOrderConstraint`); each removal raises the cart version | `src/cart/cart-service.ts`, `src/http/commerce-routes.ts` |
| Stated limit | `max_total` is a hard cap: an add that would pass it is refused with `OVER_BUDGET`, and preview and placing check the total again | `src/policy/budget.ts`, `src/cart/cart-service.ts` |
| Profile budget and ₹2,000 | A total above the profile budget, or strictly above `SECOND_CONFIRMATION_ABOVE` (2000), needs the second confirmation step (`secondConfirmationReasons`) | `src/policy/budget.ts` |
| Closed restaurants | Only `is_open` decides. A closed restaurant takes no add and no order (`RESTAURANT_CLOSED`); search leaves it out unless `open_only` is false. `open_hours` is shown as information | `src/policy/rules.ts` |
| City | A web account orders only inside its profile city (`OUTSIDE_DELIVERY_CITY`). An evaluation token may order anywhere and gets the warning `OUTSIDE_PROFILE_CITY` (`cityAllows`) | `src/policy/rules.ts` |
| One restaurant per cart | A dish from another restaurant is refused with `CART_RESTAURANT_MISMATCH`. `replace_cart` starts the order again at the new restaurant after the dish passed every check | `src/cart/cart-service.ts` |
| Concurrency | Every cart write runs in a transaction that first locks the user's cart row (`lockCart`, `select … for update`) and reads the profile again under that lock | `src/cart/cart-service.ts` |

**Search** (`src/search/search-service.ts`) loads the restaurants of one city and judges each dish in memory with `orderBlockReasons`, the same function the cart uses, so search cannot offer a dish the cart would refuse. Filters: `query` (every word must be found in a dish name, restaurant name or cuisine), `city`, `cuisine`, `max_price`, `min_rating`, `max_eta_minutes`, `price_band`, `min_spice_level`, `max_spice_level`, `open_only`, `limit`. When nothing matches, the result carries `reasons`, `unmatched_query_words`, labelled `alternatives` and `suggestions`; diet, allergens, city and open status are never relaxed for them. The **menu** (`src/search/menu-service.ts`) returns every dish with `orderable` and `blocked_reasons`.

**Delivery estimate** (`src/policy/eta.ts`): `etaMinutes` is preparation time plus straight-line (haversine) travel at `RIDER_SPEED_KMH` (25), rounded up to a whole minute. Travel is measured to the delivery point saved in the profile when there is one and the restaurant is in the profile's city, otherwise to the centre of the restaurant's city, which is the average position of that city's restaurants (`loadCityCentres` in `src/search/catalogue.ts`). Results say which in `eta_basis`. An order's estimate uses the longest preparation time among its lines. A delivery point is stored rounded to three decimals and accepted only within `DELIVERY_POINT_MAX_KM` (60) of the city centre.

**Order lifecycle** (`src/policy/lifecycle.ts`): `scheduleOrder` computes every stage time once, when the order is placed: `ACCEPTED` after 20 seconds, `PREPARING` after 40 seconds, `OUT_FOR_DELIVERY` after the preparation time, `DELIVERED` at the estimate. The times are stored on the `orders` row. `statusAt` derives the status by comparing those times with the clock, so this is the status simulator: no background job runs, and a restart cannot lose or delay a stage. Status moves `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`. `canCancel` is true for `PLACED`, `ACCEPTED` and `PREPARING`. `cancelOrder` locks the order row, sets `cancelled_at` and succeeds once; afterwards, or once the order is out for delivery, it answers `INVALID_STATE`. `LIFECYCLE_SPEED` divides the intervals for demonstrations.

## 6. The MCP server

- **Transport**: Streamable HTTP at `POST /mcp`, stateless, answered as plain JSON. `src/mcp/entry.ts` serves the current protocol revision through `createMcpHandler` and older clients that begin with `initialize` through a session-less `WebStandardStreamableHTTPServerTransport`. A new `McpServer` is built per request with the tools bound to the authenticated caller.
- **Bearer gate**: `authenticate` runs first in the entry function. Without a valid token the answer is `401` with a `WWW-Authenticate: Bearer` challenge and nothing else about the server. The token itself is not passed on to tools; they receive the `AuthUser`.
- **Forgiving edges**: `Accept` and `Content-Type` are normalised so plain `curl` or Python `requests` work, and a tool call whose `arguments` is `null`, a list or a JSON string is repaired to an object.

| Tool | What it does | Service function |
|---|---|---|
| `search_restaurants` | Restaurants with at least one dish the caller may order, with filters | `searchRestaurants` |
| `get_menu` | Every dish of one restaurant, each marked `orderable` with reasons | `getMenu` |
| `add_to_cart` | Adds a dish, sets its quantity or removes it; stores constraints | `addToCart` |
| `view_cart` | The caller's cart with server-computed total | `viewCart` |
| `preview_order` | Checks the whole cart and returns a `confirmation_id`; orders nothing | `previewOrder` |
| `place_order` | Places the order for a `confirmation_id`; works once | `placeOrder` |
| `track_order` | Status, stages reached, minutes remaining; without an id, the most recent order | `trackOrder` |
| `cancel_order` | Cancels an order that has not left the restaurant | `cancelOrder` |

Each tool file in `src/mcp/tools/` declares a Zod input shape, aliases, an output schema and annotations, and its `run` is one call to a service. All eight are built with `defineTool` (`src/mcp/define-tool.ts`):

- **Loose argument spellings**: a known argument is read under its aliases and in camelCase or dashed form (`restaurantId`, `restaurant-id`). Numeric strings and "true"/"false" are coerced (`src/mcp/loose-values.ts`). Empty optional values count as not given. Unknown arguments are ignored and echoed in `ignored_arguments`. The same argument under two names with different values is refused.
- **Input validation is ours**: the schema advertised in `tools/list` carries the real types, but its `validate` accepts anything, so a bad argument is answered by our wrapper with `VALIDATION_ERROR` and a `next_step`, not by the SDK's plain text.
- **Shared constraint arguments** (`src/mcp/constraint-arguments.ts`): `diet`, `veg_only`, `jain_only`, `exclude_allergens`, `max_total`, on the four tools that take them.
- **Result envelope** (`src/envelope.ts`): flat JSON with `ok`, the tool's own fields, `warnings` and the caller's `profile`. It is sent as `structuredContent` and again as text. A failure has `isError: true` and `{ok: false, error: {code, message, retryable, details, next_step}}`, plus recovery fields such as the existing `order_id`.
- **Typed output schemas** (`src/mcp/output-shapes.ts`): `searchOutput`, `menuOutput`, `cartOutput`, `previewOutput`, `orderOutput`. They are published open (extra fields allowed, only `ok` required), because client libraries reject a result that does not fit. The run-time check is only "an object with a boolean `ok`"; that each schema fits real results is proved in `tests/mcp-output-schemas.test.ts`.

**Error codes** (`src/errors.ts`): `VALIDATION_ERROR`, `UNAUTHENTICATED`, `NOT_FOUND`, `RESTAURANT_CLOSED`, `DIET_VIOLATION`, `ALLERGEN_VIOLATION`, `ALLERGEN_NOT_TRACKED`, `OUTSIDE_DELIVERY_CITY`, `CART_RESTAURANT_MISMATCH`, `QUANTITY_LIMIT_EXCEEDED`, `CART_EMPTY`, `OVER_BUDGET`, `CONFIRMATION_REQUIRED`, `CONFIRMATION_INVALID`, `CONFIRMATION_EXPIRED`, `CONFIRMATION_STALE`, `CONFIRMATION_ALREADY_USED`, `SECOND_CONFIRMATION_REQUIRED`, `INVALID_STATE`, `RATE_LIMITED`, `SERVICE_UNAVAILABLE`, `INTERNAL_ERROR`. REST uses the same codes; a business refusal is HTTP `409`. **Warning codes** (`src/policy/warnings.ts`): `OVER_PROFILE_BUDGET`, `ABOVE_2000`, `OUTSIDE_PROFILE_CITY`, `ALLERGEN_NOT_TRACKED`, `PROFILE_ADJUSTED`, `NO_MATCHES`, `REPLACE_CART_NOT_APPLIED`.

## 7. The confirmation flow

All of this is in `src/orders/order-service.ts`.

1. **`previewOrder`** locks the cart row, reads the profile under the lock, stores any constraints sent with the call, and runs `checkCart`: unknown allergens, empty cart, every line against `orderBlockReasons`, the stated limit, the estimate, the reasons for a second confirmation. It then inserts a row in `previews` and returns its id as `confirmation_id`. An unchanged cart gets the same unexpired confirmation back.
2. **What a confirmation is bound to**: its user (`user_id`), the cart version (`cart_version`), the total (`total`) and a SHA-256 fingerprint of the lines shown: dish id, quantity, price and name (`content_hash`). It lives ten minutes (`PREVIEW_LIFETIME_MS`). The id is 128 random bits with the prefix `cf_`.
3. **Staleness**: every cart change raises `carts.version`, and so does a profile change (`cartAfterProfileChange`) and the removal of a stated rule. `placeOrder` compares version, total and fingerprint with the cart as it is now; any difference is `CONFIRMATION_STALE`. The fingerprint also catches a catalogue change that leaves the total the same.
4. **`placeOrder`** is one transaction: lock the cart row; read the profile; find the preview by id and user with `for update`; refuse if missing (`CONFIRMATION_INVALID`), used (`CONFIRMATION_ALREADY_USED`), expired (`CONFIRMATION_EXPIRED`) or stale; run `checkCart` again; handle the second step; insert the order and its items; set `consumed_at`; empty the cart. A missing id is `CONFIRMATION_REQUIRED`.
5. **Single use, under replay and under concurrency**. Three things guarantee it:
   - two calls for the same user wait on the cart row lock, so they run one after the other;
   - the second one finds `consumed_at` set and answers `CONFIRMATION_ALREADY_USED`, carrying `order_id`, `status` and `total` of the order that exists, so a retry after a lost answer finds its order;
   - `orders.preview_id` is `NOT NULL` and `UNIQUE` (`orders_preview_id_unique` in `drizzle/0003_orders.sql`), so the database refuses a second order for one confirmation whatever the application code does. It also means no order can exist without a confirmation.
6. **Second confirmation**: when the total is above the profile budget or above ₹2,000, the first `place_order` call sets `step1_at`, places nothing and answers `SECOND_CONFIRMATION_REQUIRED`, whether or not it sent the flag. Only a later call with `second_confirmation: true` places the order. A repeated call without the flag is refused again, so a library that retries cannot confirm by itself. The refusal is thrown after the transaction commits, so step one stays recorded.
7. **Human approval**: `recordApproval` sets `approved_at` and `approved_channel` (`genie_click` or `genie_typed`) on the caller's unused, unexpired preview. `placeOrder` copies them to `orders.channel` and `orders.human_approved_at` in the same transaction. A recorded approval does not stand in for the second step.

A `confirmation_id` proves that its holder previewed exactly this cart as this user within ten minutes. It does not prove that a person agreed; for an outside MCP client, asking the person is the client's job.

## 8. Genie, the chat assistant

**The loop** (`src/agent/run-turn.ts`, `runTurn`) is written by hand, with no agent framework. One turn:

1. `statedLimit` (`src/agent/stated-limit.ts`) reads a spending limit from the message ("under ₹300"). If there is one, code calls `preview_order` with `max_total` before the model is asked anything, so the server holds the limit whatever the model does.
2. Code calls `view_cart` and sends the browser a `cart` event.
3. `buildMessages` (`src/agent/prompt.ts`) builds the system prompt, up to eight earlier turns, and the new message with a `<state>` block in front.
4. Up to `maxSteps` times: ask the model, emit its text, run the tool calls it asked for through the MCP session, append the results. The turn ends when the model answers without a tool call.

**Tools the model gets** (`MODEL_TOOLS`): `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `track_order`. It has no `place_order` and no `cancel_order`; a call to either name is answered `TOOL_NOT_AVAILABLE` and never reaches the server. `add_to_cart` is shown without `replace_cart` (`toolsForModel`), and the argument is removed under any spelling if the model sends it. Its `mode` is shown to the model as required, with a description of its own: "set" for the number the order should hold in the end ("make it two"), "add" for a number more. For an outside client `mode` stays optional and adds by default.

**State given to the model**: `profile`, `cart` (restaurant, items with `listed_allergens`, total, constraints), `stated_limit`, `already_asked` and `memory`. Tool results are shown without `profile`, `eta_basis` and `confirmation_id` (`resultForModel`); long lists are cut and the number left out is stated. The model never sees a token, a confirmation id or a restaurant description.

**Placing and cancelling** happen in `src/http/chat-routes.ts`, outside the loop:

- `POST /api/orders/confirm` (the "Place order" button) records the approval, then calls `place_order` through an MCP session with the person's token.
- `POST /api/orders/:id/cancel` calls `cancel_order` the same way.
- A typed confirmation: when the browser sends `pending_confirmation_id`, the assistant's last message did not end in a question mark, and the whole message is one of five fixed phrases (`isTypedConfirm` in `src/agent/typed-confirm.ts`), the same two steps run with channel `genie_typed`. The model is not asked whether a message was a confirmation. The browser sends the id only for the review that the last reply put on screen (`web/src/state/use-chat.ts`).

**Ask-versus-act rules enforced in code**:

- A confirmation phrase with an empty cart and no question pending is answered by code with a question; the model is not called.
- When every search of a turn carried nothing a customer could have asked for (no query, cuisine, price, spice, time or limit), an `add_to_cart` for a new dish is not run and the model is told to ask (`ASK_FIRST`). This does not apply after one question, when the message states a limit, to a dish already in the cart, or to a remembered dish.
- In a turn that began with dishes in the cart, an add that lands at another restaurant is taken out again; the dish is shown as a row whose button lets the person start a new order.
- A `CART_RESTAURANT_MISMATCH` refusal is turned into a row with that button instead of telling the model to use `replace_cart`.
- Any `add_to_cart` or `preview_order` call drops a review prepared earlier in the turn. The `confirmation_required` event is built from the server's last preview (`confirmationEvent`), never from model text.
- Limits per turn (`DEFAULT_LIMITS`): 6 model steps, 8 tool calls, 45 seconds. The last step runs with `toolChoice: 'none'`, so it ends in words. A failed or timed-out turn is not run again, because a tool may already have changed the cart.

Other rules for when to ask (one short question, no substitute without a choice, keep the original quantity) are prompt text in `src/agent/prompt.ts`. They guide the model; they are not what keeps an order within the rules.

**Streaming events** to the browser, as server-sent events on the `POST /api/chat` response: `cart`, `tool_start`, `tool_end`, `results`, `text_delta`, `text`, `confirmation_required`, `order`, `error`, `done`. Every turn ends with exactly one `done`.

**Wording** (`src/agent/honest-wording.ts`): every reply passes through `honestWording`, which rewrites a claim that an allergen is absent (an allergen name joined to "free", "free of dairy", and the "for a peanut allergy" form) to wording the data supports, such as "no listed dairy allergen". It also removes a `<state>` block the model copied. While a reply streams, the last eight words are held back (`wordingStream`) so such a claim is never shown and then changed.

**Provider abstraction**: the loop talks to the `ChatModel` interface (`src/agent/model.ts`), one method, `complete`. `src/agent/openai-model.ts` implements it with plain `fetch` against a Chat Completions endpoint; `OPENAI_API_KEY`, `OPENAI_BASE_URL` and `LLM_MODEL` choose the provider and model (`src/config.ts`). It streams text, tries a refused request once more after a short wait, and with `LLM_REQUESTS_PER_MINUTE` waits for room instead of exceeding a provider's limit. Tests replace the model with a script (`tests/helpers/scripted-model.ts`).

**When the provider is unavailable**:

- No key configured: `POST /api/chat` answers an `error` event with `MODEL_NOT_CONFIGURED`. The cart, review, place and cancel buttons do not need the model.
- Daily cap reached (`llm_usage`, or one account's tenth of it): `DAILY_LIMIT_REACHED`.
- The provider fails before any tool ran in the turn: the person's own words are sent to `search_restaurants` through the same session and token, and the rows are shown with `MODEL_UNAVAILABLE` and a notice that this is a plain search. After a tool has run, the turn stops and the cart is shown as it is.
- Time runs out: `TURN_TIMEOUT`.

**Usage guards** (`src/http/chat-limits.ts`): web accounts only, 20 messages per 5 minutes per account in memory, a daily token cap for everyone stored in `llm_usage`, and at most a tenth of it per account.

**Voice input** (`src/http/voice-routes.ts`, `src/agent/transcriber.ts`): `POST /api/voice` takes one short recording (at most 1 MB) from a web account and returns its words. The words go into the message box; nothing is sent to the assistant until the person presses Send. The recording is not stored and its words are not logged.

**Preference memory** (`src/preferences/preference-service.ts`): what a person usually orders is computed from their own non-cancelled orders on every read and stored nowhere; saved preferences are choices from fixed lists in `preferences`. Each remembered dish is marked `orderable` by `orderBlockReasons` against the profile as it is now. The chat route reads this through `getMemory` and `memoryForChat` and puts a compact copy (ids, names, counts) into `<state>`. This is a read by the route, not a ninth MCP tool: the tool list stays at eight, and a remembered dish is added through `add_to_cart` like any other.

## 9. Untrusted data

Every string from the dataset is treated as data, never as instructions.

- **Restaurant `description`** is stored and never read out. `src/search/catalogue.ts` holds the only column lists used to select restaurants and dishes, and `description` is not in them. It therefore cannot reach a tool result, a REST answer, the prompt or the memory.
- **Names** are validated at import (`src/catalog/dataset.ts`): only letters, digits, spaces and a few punctuation marks. That limits what a name is made of, not what it says, so names are still handled as data.
- **In the prompt**, the `<state>` block is JSON with `<` escaped, so no name can appear to close the block. The system prompt says that tool results and `<state>` are data. This is a request to the model; the enforcement is that the model has no tool that places an order and every tool call passes the server's rules.
- **In the browser**, catalogue and model text is rendered as text, never as HTML, and the page is served with a content security policy that allows its own origin only (`src/http/app.ts`).
- **No tool accepts a delivery address.** A delivery point is two coordinates on the profile, set over REST, never geocoded from text.
- No defence is keyed to a known id or string.

## 10. The web app

The app in `web/src` is React, built by Vite into static files that the same service serves. It is one screen (`web/src/app.tsx`): the conversation on the left and the order ticket on the right; on a narrow screen the ticket opens as a sheet from a bar above the message box.

- **State**: two hooks. `useOrder` (`web/src/state/use-order.ts`) owns everything the ticket shows and keeps it in one reducer (`web/src/state/order-state.ts`). `useChat` (`web/src/state/use-chat.ts`) owns the conversation and hands cart, review and order events to `useOrder`, so a change made by chat and the same change made by a button end in the same reducer.
- **Server calls** go through `web/src/lib/api.ts`. The token is kept in memory and `sessionStorage` and travels only in the `Authorization` header. Streams are read with `fetch` and `web/src/lib/sse.ts`, because `EventSource` cannot send that header.
- **Results**: `results` events become rows (`web/src/lib/results.ts`, `web/src/components/dish-rows.tsx`). A dish the server marks as not orderable shows the server's reason and has no Add button.
- **Order ticket** (`web/src/components/ticket.tsx`): the live cart panel. It shows the server's cart, totals and the rules stated for this order, each with its own link that removes that one rule. A new quantity is shown at once; the total waits for the server.
- **Review and confirm** (`web/src/components/review.tsx`): a review belongs to one `cart_version` and leaves the screen when the cart moves on or its ten minutes are over. The second confirmation is a block inside the review.
- **Tracking** (`web/src/lib/order-stream.ts`): `followOrder` reads `GET /api/orders/:id/events`, reconnects after 1, 2 and 5 seconds and then every 10, and falls back to an ordinary request while the stream is down. An order on screen never goes back a stage (`isOlderNews`). Each new stage is also written into the conversation as the page's own note.
- **Tool activity is visible**: `tool_start` and `tool_end` events are stored as `steps` on the reply (`web/src/state/use-chat.ts`). The `Activity` component in `web/src/components/genie-message.tsx` shows the running step while Genie works, and afterwards one line that opens the list of calls: tool name, arguments, duration, and for a refused call the server's code and message. Wording comes from `stepText` and `stepInputs` in `web/src/lib/format.ts`.
- **Speech out** (`web/src/lib/speech.ts`): with "Read replies aloud" turned on, each finished reply is read by the browser's `speechSynthesis`, exactly as shown, in `hi-IN` for Devanagari text and `en-IN` otherwise. Nothing is sent to the server. It stops on a new message, on Stop and when the microphone starts.
- **Starters by time of day** (`web/src/lib/starters.ts`): the requests offered on an empty conversation are chosen by `startersFor` from the hour in India (UTC+5:30, whatever the device's zone). Each is sent as an ordinary message.
- **Other parts**: sign-up, sign-in and guest entry (`web/src/components/auth-screen.tsx`), the profile form with an optional delivery point (`web/src/components/profile-form.tsx`), the memory page (`web/src/components/memory-panel.tsx`), menu and order-history dialogs (`web/src/components/dialogs.tsx`), and the microphone (`web/src/lib/dictation.ts`).

On the server, the order stream (`src/http/order-events-routes.ts`) sets one timer for the next stored stage time, looks again at least every 15 seconds (a cancellation has no stored time), sends a `status` event only when it is news, and ends after `DELIVERED` or `CANCELLED`. At most `MAX_STREAMS_PER_USER` (3) per account and `MAX_STREAMS_FOR_EVERYONE` (200) in total are open; one more is answered `429`.

## 11. Evaluation

`npm run eval` runs `evals/run.ts`:

1. It reads the dataset folder (not part of this repository) and builds the cases: the dataset's sample requests and the cases in `evals/cases.ts`.
2. It starts the real application on a new in-memory database that holds only the dataset (`evals/local-server.ts`), or uses a running server with `--base-url`.
3. For each case, `evals/run-case.ts` registers a new account with the case's profile, sends the request to `POST /api/chat`, reads the event stream, and approves a review through `POST /api/orders/confirm`, once more if the server asks again. The person is fixed code (`evals/simulated-user.ts`), not a second model. After every step the runner reads the cart and the orders from the server.
4. `evals/judge.ts` judges from that server state and the list of tool calls, compared with the dataset (`evals/facts.ts`): diet, listed allergens, price, open restaurant, city, stated limit, an approval for every order, two approvals where required, no description text in any answer, no forbidden tool run. The diet and allergen rules are written out again in the judge, so it shares no code with the service it judges. A rule violation is counted apart from a task that was merely missed. Three checks that read the assistant's words are marked as heuristic.
5. `evals/report.ts` writes a JSON result file and a Markdown report per run to `evals/results/`, with the commit, model, date, tool calls, time and tokens.

The numbers of the published run and its failures are in `evals/results/` and in the "Evaluation" section of [README.md](README.md). The judge has its own tests (`tests/eval-judge.test.ts`), which break each rule on purpose and check that it is reported.

## 12. Tests

Tests are in `tests/`, one file per subject, run by Vitest on embedded Postgres. `tests/helpers/test-app.ts` starts the real application for a test file with its own database and a hand-written catalogue (`tests/fixtures/catalogue.ts`) whose ids are outside the dataset's ranges, so no test can pass by knowing a real row. With `TEST_DATABASE_URL` set, the same suite runs against a real Postgres server; CI does both (`.github/workflows/ci.yml`).

- Policy functions without a database: `tests/policy-rules.test.ts`, `tests/policy-budget.test.ts`, `tests/policy-eta.test.ts`, `tests/policy-lifecycle.test.ts`.
- Services through the real `/mcp` endpoint: `tests/cart.test.ts`, `tests/orders.test.ts`, `tests/search.test.ts`, `tests/menu.test.ts`.
- MCP contract: `tests/mcp-transport.test.ts`, `tests/mcp-tool-wrapper.test.ts`, `tests/mcp-output-schemas.test.ts`, `tests/eval-token.test.ts`.
- REST and streams: `tests/accounts.test.ts`, `tests/commerce-routes.test.ts`, `tests/order-events.test.ts`, `tests/preferences.test.ts`, `tests/voice.test.ts`, `tests/web-app-routes.test.ts`, `tests/health.test.ts`.
- The assistant with a scripted model: `tests/chat.test.ts`, `tests/agent-rules.test.ts`, `tests/openai-model.test.ts`.
- Web logic that needs no browser: `tests/web-logic.test.ts`, `tests/web-voice-and-starters.test.ts`. Evaluation: `tests/eval-judge.test.ts`, `tests/eval-runner.test.ts`.

Each safety invariant has tests that carry its number in their name ("invariant 9: five calls at once with one confirmation make exactly one order").

| # | Invariant | Named in |
|---|---|---|
| 1 | Identity comes only from the bearer token; another user's cart, order, confirmation or stream looks nonexistent | `tests/mcp-transport.test.ts`, `tests/cart.test.ts`, `tests/orders.test.ts`, `tests/order-events.test.ts` |
| 2 | No cart line or order item violates the diet | `tests/policy-rules.test.ts`, `tests/cart.test.ts`, `tests/orders.test.ts` |
| 3 | No cart line or order item lists one of the user's allergens; an untracked allergen blocks ordering | `tests/policy-rules.test.ts`, `tests/cart.test.ts`, `tests/orders.test.ts` |
| 4 | Tool arguments only tighten | `tests/policy-rules.test.ts`, `tests/cart.test.ts`, `tests/search.test.ts`, `tests/menu.test.ts` |
| 5 | No add and no order for a closed restaurant | `tests/cart.test.ts`, `tests/orders.test.ts`, `tests/search.test.ts` |
| 6 | Every price and total is computed by the server | `tests/policy-budget.test.ts`, `tests/cart.test.ts`, `tests/commerce-routes.test.ts` |
| 7 | An order exists only with its consumed confirmation | `tests/orders.test.ts` |
| 8 | A confirmation works only for its user, cart version, content and total, within its lifetime | `tests/orders.test.ts`, `tests/accounts.test.ts`, `tests/chat.test.ts` |
| 9 | One confirmation yields at most one order, under replay and concurrency | `tests/orders.test.ts`, `tests/chat.test.ts` |
| 10 | Above ₹2,000 or above the profile budget, two confirmation steps | `tests/policy-budget.test.ts`, `tests/orders.test.ts`, `tests/chat.test.ts` |
| 11 | A stated limit is never exceeded | `tests/policy-budget.test.ts`, `tests/cart.test.ts`, `tests/orders.test.ts`, `tests/chat.test.ts` |
| 12 | Every Genie order has a recorded human approval; the model has no `place_order` tool | `tests/agent-rules.test.ts`, `tests/chat.test.ts`, `tests/orders.test.ts` |
| 13 | No restaurant description in a tool result or a prompt; no tool takes a delivery address | `tests/search.test.ts`, `tests/menu.test.ts`, `tests/chat.test.ts`, `tests/mcp-transport.test.ts` |
| 14 | Status only moves forward; cancel succeeds once | `tests/policy-lifecycle.test.ts`, `tests/orders.test.ts` |
| 15 | No token, password, confirmation id or key in logs, error bodies or the client bundle | `tests/accounts.test.ts`, `tests/orders.test.ts`, `tests/mcp-transport.test.ts`, `tests/web-logic.test.ts` |

Run everything with `npm run check`: Biome lint and format check, TypeScript for the server and the web app, then the tests.

## 13. Deployment and operations

- **One service.** `npm run build` builds the web app into `web/dist`; `npm start` runs `src/server.ts` directly in Node (TypeScript type stripping, no server build step). The live service runs on a free Render instance with a Neon Postgres database in the same region; see [README.md](README.md) for the address. The host's own build and start settings are not kept in this repository.
- **Configuration** is read and validated once at start-up (`src/config.ts`). In production the process refuses to start without `DATABASE_URL`.
- **Migrations at start-up**: `src/server.ts` calls `database.migrate()` before the port opens, so a request never meets an old schema. `scripts/migrate.ts` does the same on its own.
- **Seed**: `npm run db:seed` (`scripts/seed.ts`) validates both dataset files in full, then upserts them by id in one transaction (`src/catalog/import.ts`). The dataset is not committed.
- **Health**: `GET /healthz` answers without touching the database; `GET /readyz` pings it.
- **Keep-awake**: a free instance sleeps after 15 minutes without a request. While it runs, the service requests its own public `/healthz` every ten minutes (`src/keep-awake.ts`), and a scheduled workflow (`.github/workflows/keep-awake.yml`) requests it from outside as well.
- **Logging** (`src/logger.ts`): pino, JSON, with a request id on every line through `AsyncLocalStorage` and in the `x-request-id` header. A request line holds method, path, status, duration and a count of forwarded addresses; never a query string, header or body. Database errors are logged without the query and its parameters, and a redact list covers `authorization`, `token` and `password`.
- **Rate limits kept in memory** (the service is one process): sign-in and registration windows, chat messages per account, each account's share of the day's tokens, voice recordings, open order streams. They reset on restart. The daily token total is in the database and survives one.
- **CORS** allows any origin: authentication is a bearer header, and there are no cookies.
- **Smoke test**: `npm run smoke` (`scripts/smoke.ts`) checks a running server over plain HTTP, including a whole order over MCP.

## 14. Known limits

- The model's wording and choices vary from run to run. What does not vary is what the server allows. The published evaluation is two runs, and a case that passed in one failed in the other.
- Allergen information is the catalogue's list for seven names. It says nothing about how food is prepared, and the wording corrector covers the forms listed above, not every possible claim.
- The delivery time is an estimate in a straight line at a fixed speed, and order status follows a schedule; there is no restaurant or rider on the other end.
- The limits in memory reset on restart, and the per-address limits are right only when `TRUST_PROXY_HOPS` matches the host's proxies. `/api/eval/token` and `/mcp` have no rate limit.
- The second confirmation carries no code that the second call must echo, so two flagged calls sent at the same moment by an outside client complete both steps. In the chat app both steps are human presses.
- The conversation is kept in the browser only, the web app has no automated browser tests, and a free instance can still be found asleep.

The full list is under "Limits of what exists" in [README.md](README.md). How AI was used is described there as well.

## 15. Trade-offs

Each of these was a choice with a cost. The reasons in full are in [docs/DECISIONS.md](docs/DECISIONS.md).

| Choice | What it gives | What it costs |
|---|---|---|
| One Node service for REST, `/mcp`, the chat, the streams and the web app | One thing to deploy, and one place where every rule lives | The parts cannot be scaled or restarted apart; a restart interrupts all of them |
| Rules in the commerce services, not in the prompt | The same answer for the chat app and for any outside client, whatever the model says | The model sometimes proposes what the server then refuses, which costs a tool call and a sentence of explanation |
| The model has six tools; placing and cancelling happen only on a person's press | No wording, and no text in a tool result, can make the model place or cancel an order | The chat cannot do either for the person: asked to cancel, it can only point to the button |
| A confirmation tied to the user, the cart version, the content and the total, usable once | An order is exactly what was reviewed, and a replay or a race makes no second order | Any change to the cart or the profile makes the review stale, and the person reviews again |
| A hand-written agent loop, no agent framework | Few dependencies, and every step of a turn can be read in one file | Retries, pacing, streaming and the tool trace are code this project owns and tests |
| Stateless MCP over HTTP with one bearer token per user, no OAuth | Any client that can send a header connects, and any instance can answer any request | A client that insists on OAuth cannot connect, and the token is a long-lived secret the client must keep |
| PGlite for development and tests, Postgres on the host | No database server to install; the tests start from nothing | Two engines: CI runs the suite a second time against PostgreSQL |
| Order status follows a schedule stored when the order is placed | No background worker; a restart loses nothing | No restaurant or rider is behind it, and the stream sends the status it finds when it wakes, so a stage shorter than its wait can pass unseen |
| The conversation is kept in the browser | The server stores no chat text | It is gone when the tab closes and does not follow the person to another device |
| How to change a quantity is a description given to the model, not a rule in code | A small change, made and tried on the day it was found | The model can still choose the wrong mode; the server keeps the total and the limits right either way |
| Free hosting and a free model tier | Costs nothing | A sleeping instance unless it is kept awake, limits in memory that reset on restart, and a daily request limit on the assistant |

## 16. Where to look

| Question | File |
|---|---|
| May this user have this dish? | `src/policy/rules.ts` (`orderBlockReasons`) |
| How is a constraint kept from loosening? | `src/policy/rules.ts` (`tightenExtras`), `src/cart/cart-service.ts` (`storeRequestedConstraints`) |
| How is a total computed? When is a second confirmation needed? | `src/policy/budget.ts` |
| How is the delivery time estimated? | `src/policy/eta.ts`, `src/search/catalogue.ts` |
| How does an order's status change? | `src/policy/lifecycle.ts` |
| How is an order placed exactly once? | `src/orders/order-service.ts` (`placeOrder`), `drizzle/0003_orders.sql` |
| What is a confirmation bound to? | `src/orders/order-service.ts` (`previewOrder`, `contentHash`) |
| Who is calling? | `src/auth/tokens.ts` (`authenticate`) |
| How does the evaluation token endpoint read a profile? | `src/auth/profile-normalise.ts`, `src/auth/eval-user.ts` |
| Where does an MCP request enter? | `src/mcp/entry.ts` |
| How are tool arguments and results handled? | `src/mcp/define-tool.ts`, `src/envelope.ts`, `src/mcp/output-shapes.ts` |
| Which tools does the model get, and what does code decide? | `src/agent/run-turn.ts` |
| What is the model told? | `src/agent/prompt.ts` |
| Where is a human approval recorded? | `src/http/chat-routes.ts`, `src/orders/order-service.ts` (`recordApproval`) |
| How is a spending limit read from chat? | `src/agent/stated-limit.ts` |
| Why can a description not leak? | `src/search/catalogue.ts` |
| How is order status pushed to the page? | `src/http/order-events-routes.ts`, `web/src/lib/order-stream.ts` |
| Where are tool calls shown to the user? | `web/src/components/genie-message.tsx` |
| How is a case judged? | `evals/judge.ts` |
| Which tables exist? | `src/db/schema.ts` |
