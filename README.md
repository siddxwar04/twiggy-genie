# Twiggy Genie

A food-ordering backend with a remote MCP server, and a chat web app whose assistant uses the same tools, built so that diet, allergen and budget rules are enforced by code rather than by a prompt.

> **Status (27 December 2026): the Round 2 submission.** The API, the MCP server, the web app and the chat assistant are live at the link below; the live service deploys the `main` branch at each push. The assistant runs on a free model tier with a low daily request limit. "What was checked, and what was not" says what was tried on the live link, on which commit, and what only on a local server.

## A one-minute tour

[![Twiggy Genie: the review of an order, with the server's checks and the Place order button](docs/media/twiggy-genie-tour.jpg)](docs/media/twiggy-genie-tour.mp4)

[Watch the tour](docs/media/twiggy-genie-tour.mp4) (68 seconds, MP4): a guest signs in, asks in plain words, changes the quantity, reads the review, places the order, sees its status arrive and cancels it; then the tool calls behind a reply, and how an MCP client connects.

It was recorded on the live link on 27 December 2026, and the waiting time is cut out. In that session the reply to the first message was cut off when the service restarted for a deploy, so the video goes from the typed message to the next one. The narration is a generated voice made from a recording of my own voice, and the video was produced with the same AI coding assistant as the rest of the project.

### Screens

<p>
  <img src="docs/media/screen-first.png" width="49%" alt="The first screen: what is different here in three points, sign-in, and Try it as a guest">
  <img src="docs/media/twiggy-genie-tour.jpg" width="49%" alt="A review in the chat and in the order ticket: two portions, the total, the checks from the server, and the Place order button">
</p>
<p>
  <img src="docs/media/screen-order.png" width="49%" alt="After a typed yes: the order is placed, an order update arrives in the chat, a status question is answered, and the ticket offers Cancel order">
  <img src="docs/media/screen-phone.png" width="24%" alt="The same conversation at 390 px wide, with the order in a bar above the message box">
</p>

The first screen; a review with the server's checks; an order placed, followed and asked about; the same at phone width. They were taken on the live link on 27 December 2026 by a script in a headless browser, and nothing in them is edited.

## Contents

- [A one-minute tour](#a-one-minute-tour) (video)
- [What the brief asks for, and where it is](#what-the-brief-asks-for-and-where-it-is): the status of every feature
- [Live server](#live-server): the address, how to get a test token, and [test logins](#test-logins)
- [What exists today](#what-exists-today)
- [How the parts fit](#how-the-parts-fit) · [The eight tools](#the-eight-tools) · [The rules the server enforces](#the-rules-the-server-enforces)
- [The chat assistant](#the-chat-assistant) · [The web app](#the-web-app)
- [Run it locally](#run-it-locally): setup and `.env.example` · [Checks](#checks)
- [Evaluation](#evaluation): two runs, with the failures
- [What was checked, and what was not](#what-was-checked-and-what-was-not)
- [Layout](#layout) · [Limits of what exists](#limits-of-what-exists)
- [How AI was used](#how-ai-was-used): what the assistant did, what I did, where it was wrong · [Licence](#licence)

## What the brief asks for, and where it is

| The brief | What exists | Where |
|---|---|---|
| Contract: `POST /api/eval/token` | Creates a fresh user with the given profile and returns exactly `{"token": "..."}`, usable as the MCP bearer token | "Live server" below shows how to get one; `src/auth/eval-user.ts` |
| Contract: eight tools at `/mcp` | `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order` (returns a `confirmation_id`), `place_order` (needs it), `track_order`, `cancel_order`; one bearer token per user | "The eight tools"; `src/mcp/` |
| M1 Auth and profile | Sign-up and sign-in; a profile with address, city, diet (veg, Jain, eggetarian, non-veg), allergens and a budget; every cart, confirmation and order belongs to one user, and another user's looks nonexistent | `src/auth/`, `src/http/account-routes.ts` |
| M2 Commerce API | Search with cuisine, vegetarian, price, rating and delivery-time filters; the estimate is preparation time plus distance-based travel; menus; one cart per user; an order moves `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED` on a stored schedule; a closed restaurant takes no order | `src/search/`, `src/cart/`, `src/orders/`, `src/policy/eta.ts`, `src/policy/lifecycle.ts` |
| M3 MCP server | Typed input and output schemas for every tool; a bearer token per user; used from outside with MCP Inspector, the official TypeScript client, the Python MCP SDK and a coding agent; `place_order` never succeeds without a valid, unexpired, unused confirmation for exactly this cart | [docs/MCP_GUIDE.md](docs/MCP_GUIDE.md); `src/orders/order-service.ts` |
| M4 Genie agent | Orders in plain language through the same tools; changes over several messages; one clarifying question when a request gives nothing to act on; always shows a review and waits for the "Place order" button or a typed "yes" | "The chat assistant"; `src/agent/run-turn.ts` |
| M5 Guardrails in code | Diet, allergens, limits, closed restaurants and the second confirmation above ₹2,000 are enforced by the server's services, whatever the model or a client sends; a restaurant's description is never read out of the database into a result or a prompt | "The rules the server enforces"; `src/policy/` |
| M6 Evals | `npm run eval` plays the dataset's 40 sample requests and 8 of our own end to end and reports task success, rule violations, tool calls, time, tokens and cost | "Evaluation", with the results and the failures |
| G1 Streaming and tool trace | The reply arrives in pieces as it is written; each reply has a line that opens the list of tool calls, with arguments, time and refusals | `web/src/components/genie-message.tsx` |
| G2 Preference memory | "Your usual", worked out from the person's own orders, with a page to see, switch off and forget it; it never overrides a rule | `src/preferences/preference-service.ts` |
| G3 Live order tracking | Order status is pushed over server-sent events and each stage is written into the chat | `src/http/order-events-routes.ts`, `web/src/lib/order-stream.ts` |
| Bonus: Hinglish | The assistant is told to answer in the customer's language (English, Hindi or Hinglish); seen with the real model on 25 December; there is no automated test for it | `src/agent/prompt.ts` |
| Bonus: voice, in and out | A microphone button turns a short recording into the text of a message, which the person then sends; "Read replies aloud" reads each finished reply with the browser's own speech, in Hindi or Indian English | `web/src/lib/dictation.ts`, `src/http/voice-routes.ts`, `web/src/lib/speech.ts` |
| Bonus: suggestions by time of day | The requests offered on an empty conversation follow the time of day in India: breakfast, lunch, snack, dinner, late night | `web/src/lib/starters.ts` |
| Bonus: group orders, weather | Not built | |

How the parts fit together, the data model and where every rule lives are described in [ARCHITECTURE.md](ARCHITECTURE.md).

## Live server

The service runs at **https://twiggy-genie-5m8v.onrender.com** with the full catalogue loaded (120 restaurants, 3,000 dishes).

```bash
# 1. Get a token
curl -s -X POST https://twiggy-genie-5m8v.onrender.com/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":[],"city":"Bengaluru","budget":500}'

# 2. List the tools (replace TOKEN)
curl -s -X POST https://twiggy-genie-5m8v.onrender.com/mcp \
  -H "Authorization: Bearer TOKEN" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

The MCP endpoint is `https://twiggy-genie-5m8v.onrender.com/mcp`; send the token as `Authorization: Bearer TOKEN`. [docs/MCP_GUIDE.md](docs/MCP_GUIDE.md) shows a whole order from Python, the Python MCP SDK, and the configuration for an MCP client. The web app is at the same address in a browser.

It is hosted on a free Render instance in Singapore with a Neon Postgres database in the same region. A free instance sleeps after 15 minutes without a request, and a request to a sleeping instance is slow or is answered with an error while it starts. Two things work against that. While it is running, the service asks for its own `/healthz` at its public address every ten minutes, at every hour (`src/keep-awake.ts`), so a running instance does not fall asleep. A scheduled workflow (`.github/workflows/keep-awake.yml`) asks from outside as well, for a sleep that happens all the same. Until 27 December both stayed quiet from 02:30 to 05:30 IST to save instance hours; on the night of 26 December the instance then stayed asleep for twelve hours, because the workflow ran twice in that time and both runs got only errors. The pause was removed. The cost: the free plan gives 750 instance hours a month, and a service that never sleeps uses 744 of them in a 31-day month.

### Test logins

No account is prepared in advance, and none is needed:

- **Web app**: press "Try it as a guest" on the first screen. One press makes an ordinary account (Bengaluru, no diet set) that lasts until the tab is closed. "Create an account" takes any email address and a password, with a diet, allergens and a budget.
- **API and MCP**: `POST /api/eval/token` with `{diet, allergens, city, budget}`, as above. Every call makes a new user with that profile and returns its token.

## What exists today

- `POST /api/eval/token` — creates a fresh user from `{diet, allergens, city, budget}` and returns exactly `{"token": "..."}`. Unusual input is normalised; a body that is a JSON object is never rejected. The fields are read wherever they are in the body, also inside a nested object such as `{"profile": {...}}`. Optional `lat` and `lng` give the user a delivery point.
- `POST /mcp` — a remote MCP server (Streamable HTTP, stateless, JSON responses) behind a bearer token. It serves the current protocol revision and older clients that start with `initialize`. It offers eight tools (table below), each with its own typed result schema.
- `GET /healthz` and `GET /readyz` — liveness (no database) and readiness (with database).
- Web accounts: `POST /api/auth/register`, `/api/auth/login`, `/api/auth/logout`, and `GET`/`PATCH /api/profile`. Passwords are stored as scrypt hashes. Repeated sign-ins and registrations are slowed down (see the rules below). `PATCH /api/profile` is for web accounts only; an evaluation token keeps the profile it was created with. A profile can hold an optional delivery point.
- A Postgres schema for users, hashed tokens, restaurants, dishes, carts, order previews, orders and saved preferences, with migrations.
- `npm run db:seed` — validates the dataset files and loads them into the catalogue tables (see below).
- Automated tests for the rules below, each safety rule by name, and a smoke script that places a whole order over HTTP.

- REST routes for the web app: `GET /api/cart`, `POST /api/cart/items`, `GET /api/restaurants` (search, answered by the `search_restaurants` tool's own code), `GET /api/restaurants/:id/menu`, `POST /api/orders/preview`, `GET /api/orders`, `GET /api/orders/:id`. They call the same services as the tools. `DELETE /api/cart/constraints/limit`, `/diet` and `/allergens/<name>` each take back one rule stated for the order; they are for web accounts only.

- Live order status: `GET /api/orders/:id/events` pushes an order's status as server-sent events, on connect and at every change, and ends after `DELIVERED` or `CANCELLED`.

- Preference memory: `GET`, `PUT` and `DELETE /api/preferences` read, save and forget what is remembered about the caller (what they usually order, worked out from their own orders, and the preferences they saved).

- The chat assistant's server side: `POST /api/chat` (one turn, answered as a stream of events, the reply in pieces as it is written), `POST /api/orders/confirm` (the "Place order" button), `POST /api/orders/:id/cancel` (the "Cancel order" button) and `POST /api/voice` (the microphone button: a recording in, its words out). See "The chat assistant" below.

- A web app in `web/` (React), built into static files that the same service serves: sign-up and sign-in with a profile, the conversation, result lists, the order ticket, review and place, the second confirmation, live order tracking and cancelling, and a page that shows what Genie remembers. See "The web app" below.

## How the parts fit

```mermaid
flowchart TD
  browser["Web app in the browser"]
  outside["Outside MCP client"]
  subgraph service["One Node service"]
    rest["REST routes"]
    chat["Chat turn loop"]
    press["Place order and Cancel order routes"]
    client["MCP client with the person's token"]
    mcp["/mcp entry and the eight tools"]
    rules["Commerce services: policy, search, cart, orders"]
    memory["Preference memory: read from the person's own orders"]
  end
  model["Model provider"]
  db[("Postgres")]
  browser --> rest
  browser --> chat
  browser --> press
  outside --> mcp
  chat --> model
  chat --> client
  chat --> memory
  press --> client
  client --> mcp
  rest --> rules
  rest --> memory
  mcp --> rules
  memory --> rules
  rules --> db
  memory --> db
```

Every rule sits in the commerce services. The REST routes (the order event stream among them) and the tools are thin adapters over them, and everything the assistant does to a cart or an order goes through the same tools an outside client uses. The model is offered six of the eight tools; in the chat app, placing and cancelling run only from a recorded human press. One read does not go through the tools: before a turn, the chat route reads what is remembered about the signed-in person (`src/preferences`) and puts a compact copy into the prompt. That copy is data to choose with; it changes nothing, and a remembered dish is added through `add_to_cart` like any other.

## The eight tools

| Tool | What it does |
|---|---|
| `search_restaurants` | Restaurants with at least one dish the caller may order, with filters (query words, cuisine, dish price, rating, delivery estimate, price band, spice level). When nothing matches it says why and lists labelled alternatives. |
| `get_menu` | Every dish of a restaurant, each marked `orderable` for this caller, with the reasons when it is not. |
| `add_to_cart` | Adds a dish, changes its quantity or removes it. Refuses a dish that breaks a rule, and a dish from another restaurant than the cart's unless `replace_cart` is sent. |
| `view_cart` | The cart, with prices and total from the database. Each line carries `listed_allergens`: what the dish declares. An empty list means none is listed, not that none is present. |
| `preview_order` | Checks the whole cart and returns a `confirmation_id` for exactly this cart, valid ten minutes. Orders nothing. |
| `place_order` | Places the order for a `confirmation_id`. Works once. |
| `track_order` | Status, stages reached, minutes remaining. Without an order id: the caller's most recent order. |
| `cancel_order` | Cancels an order that has not left the restaurant. |

Every result has the same flat shape: `ok`, the tool's own fields, `warnings`, and the caller's `profile`. A failure has `isError: true` and `{ok: false, error: {code, message, retryable, details, next_step}}`. Each tool publishes its own typed result schema in `tools/list` (`src/mcp/output-shapes.ts`). The schemas are open: every object allows further fields and only `ok` is required, so a client that validates results keeps working when a field is added.

## The rules the server enforces

These are enforced in code, not by a prompt: the commerce rules in `src/policy`, `src/search`, `src/cart` and `src/orders`, the limits on sign-in and on streams in `src/http`. Each has an automated test that names it.

- **Identity** comes only from the bearer token. Another user's cart, confirmation or order is answered exactly like one that does not exist.
- **Diet**: `veg` means dishes marked veg; `jain` means veg and Jain-friendly; `eggetarian` means veg or egg; `nonveg` means all.
- **Allergens**: a dish is blocked when it lists one of the caller's allergens. Results say "listed allergens": the check is against what the catalogue lists and is not a guarantee about preparation. An allergen name outside the catalogue's seven is never dropped silently; it blocks ordering.
- **Constraints only tighten.** A tool argument can make the diet stricter, add an allergen or lower a spending limit for the order. It can never do the opposite.
- **Loosening is a person's action, one rule at a time.** A rule stated for an order is taken back through `DELETE /api/cart/constraints/limit`, `/diet` or `/allergens/<name>`; no request removes two, and each raises the cart version, so a confirmation issued under the stricter rules is stale. These routes and `PATCH /api/profile` are for accounts signed in to the web app. An evaluation token is refused there and keeps the profile it was created with.
- **One restaurant per cart.** A dish from another restaurant is refused. `replace_cart` starts the order again at that dish's restaurant, after the dish has passed every check; for a dish of the restaurant already in the cart, or a removal, it empties nothing and the result carries the warning `REPLACE_CART_NOT_APPLIED`.
- **Closed restaurants** take no add and no order.
- **Money** is whole rupees, computed by the server from the database. There are no fees or taxes.
- **An order needs a confirmation** from `preview_order`. The confirmation works only for its user, its cart version, its exact lines and its total, for ten minutes; any change to the cart or profile makes it stale. One confirmation gives at most one order, also when the same call arrives twice or five times at once.
- **A total above the profile budget, or above ₹2,000, takes two confirmation steps.** The first `place_order` call records step one and places nothing; only a later call with `second_confirmation: true` places the order.
- **What a confirmation proves, and what it does not.** A `confirmation_id` proves that the caller holding it previewed exactly this cart, as this user, within the last ten minutes. It does not prove that a person agreed. In the web app the server records a human approval before it places an order: a press of "Place order", or one of five typed words for the review that Genie's last reply put on the screen. The approval is saved on the order with its time (`channel` is `genie_click` or `genie_typed`). An order placed by an outside MCP client is saved with `channel: mcp` and no human approval, because the server cannot see who or what is behind that client. Asking the person before `place_order`, and asking again when a second confirmation is required, is that client's job. `track_order` returns the `channel` of an order.
- **A limit stated for the order** (`max_total`) is a hard cap: an add that would pass it is refused, and preview and placing check the total again.
- **A constraint that cannot be read with certainty stops the call.** A limit must be a plain amount and a diet must be one of the four; the same argument sent under two names with different values is refused. Nothing is guessed, because a stored constraint cannot be loosened by a tool.
- **Order status only moves forward**: `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`, or `CANCELLED` before it leaves the restaurant. Cancelling succeeds once.
- **Restaurant descriptions** are stored and never returned: they are untrusted text.
- **Sign-ins and registrations are limited** (`src/http/auth-limits.ts`), in sliding windows of ten minutes: 5 failed sign-ins for one email from one client address; 50 failed sign-ins for one email from all addresses together; 20 failed sign-ins from one address whatever emails they name; 60 sign-ins from one address whatever their outcome; 150 registrations from one address. While a limit holds the answer is `429` with `Retry-After`, before any password is hashed, and it is the same for a registered and an unregistered email. Nothing is locked for good: a window runs out. Failures are counted per email and address together, so a stranger who fails on someone's email pauses the stranger, not the owner. `POST /api/eval/token` is not limited.
- **Live order streams are bounded**: 3 open per account and 200 for all accounts together; one more is answered `429`. Another user's order is the same `404` as an unknown id, before any stream starts, and the token is checked again each time the stream looks at the order.
- **Memory never loosens a rule.** What is remembered is computed from the caller's own orders and checked against the profile as it is now; a remembered dish that is no longer allowed is marked not orderable, and adding it is refused by the same checks as any dish. The routes take no user id.

The delivery time is an estimate: preparation time plus straight-line travel at 25 km/h from the restaurant. Travel is measured to the delivery point saved in the profile when there is one and the restaurant is in the profile's city, and otherwise to the centre of the restaurant's city. Search, menu and preview results say which in `eta_basis`. The delivery point is two numbers the person chose to share (in the web app: the browser's location, on a press), stored rounded to three decimals (about 100 m) and accepted only within 60 km of the centre of the profile's city. Nothing is geocoded, and no tool accepts an address.

## The chat assistant

The assistant is a short loop written by hand, with no agent framework:

1. The server reads the signed-in person's cart, so "make it two" refers to what is really in it, and what is remembered about them (see "Memory" below).
2. A language model is given the message, that snapshot and **six** tools: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `track_order`. `add_to_cart` is shown to it without `replace_cart`.
3. Each tool call goes through an MCP client into the same `/mcp` entry function an outside client uses, carrying that person's own token. The model has no other way to read or change a cart or an order. The memory of step 1 is read by the chat route from the database, not through a tool and not by the model.
4. The reply is sent to the browser in pieces as the provider writes it, and once more whole.
5. When a preview succeeds, the server sends the browser a confirmation card built from its own preview data.

What code decides, not the model:

- **Placing and cancelling.** The model has no `place_order` and no `cancel_order` tool. An order is placed when the person presses "Place order", or types exactly "yes", "confirm", "place it", "place order" or "go ahead" as a whole message for the review that Genie's last reply put on the screen (and the assistant's last words were not a question). After a reply about anything else, or for a review opened with the "Review order" button, the same word goes to the assistant like any message. Either way the server records the approval on that preview first, and the order carries it (`channel`: `genie_click` or `genie_typed`).
- **Moving an order to another restaurant.** Emptying an order is the person's press. The model is not shown `replace_cart`, and the argument is removed if it sends one under any spelling. In a turn that begins with dishes in the order, an add by the model that lands at another restaurant (after it took lines out one by one) is taken out again. In both cases the dish is shown as a row, and the web app puts "Start a new order with this" on it.
- **Allergen wording.** The data lists what a dish declares and cannot promise that an allergen is absent. Every reply passes through `src/agent/honest-wording.ts`, which rewrites "dairy-free" (with any hyphen or a space), lists of such words, "free of dairy" and "safe for a peanut allergy" to "no listed dairy allergen" and the like. While a reply streams, its last eight words are held back so that such a claim is never shown and then changed. The same code takes out a `<state>` block that the model copied into its reply, also while it streams.
- **Allergen questions.** A cart line carries the dish's `listed_allergens`, as search and menu rows do, so the answer to "does it have dairy?" about a dish in the order is in the model's `<state>`. The prompt tells the model to answer only from that field or from a menu read in the same turn, never from what it knows about the food. This one is a prompt rule with the data put in front of the model, not a rule code can enforce on a sentence.
- **Memory.** `memory` in the model's `<state>` holds up to three usual dishes, the last order, and the saved cuisines and spice level: ids, names and counts, no free text and no restaurant description. It is `null` when the person switched it off or nothing is remembered. A remembered dish is added through `add_to_cart` like any other and counts as named by the customer for the rule below about choosing for someone who named nothing.
- **"Yes" with nothing to confirm.** The same words typed when the cart is empty and the assistant has not just asked a question are answered by code with a question ("What would you like to order?"). The model is not asked: given a bare "yes", it chose a dish by itself and prepared an order for it.
- **A limit said in chat.** "under ₹300", "under 300", "300 max", "budget 200-300" or "300 rupaye ke andar" is read by code and stored on the server before the model is asked anything, so it holds whatever the model does, and a confirmation shown earlier for a looser limit stops working. It lasts until the order is placed or the person removes it. A number that reads as time, a count or a share ("under 30 minutes", "max 2 dishes", "up to 50% off") is not a limit, and neither is a negated one ("not less than 300", "remove the ₹300 limit").
- **Choosing for a customer who named nothing.** When every search of a turn was the model's own idea (no dish, cuisine, price, spice or time limit that a customer could have asked for), a new dish is not put in the cart. The options the search found stay on screen and the model is told to ask which one. This is read from the model's own tool calls, not from the customer's wording. It does not apply once the assistant has asked, when the message states a limit, to a dish already in the cart, or to a dish from the customer's own earlier orders.
- **Limits on a turn.** At most 6 model steps, 8 tool calls and 45 seconds. The last step may not call a tool, so a turn that used its steps on searching still ends with an answer in words. If the model fails or time runs out, the turn stops and is not run again (a tool may already have changed the cart), and the cart is shown as it is.
- **When the model cannot answer.** If the provider refuses or fails before the model has done anything in a turn, the customer's own words are sent as they are to `search_restaurants`, through the same tool and token, and the rows are shown with a notice that this is a plain search. Diet, allergens, city and a limit said in the message hold as always, since the server applies them. From there the Add, Review and Place buttons need no model. Nothing is searched after the model has already acted in the turn, for a bare "yes", or for a message longer than a search can be.
- **Who may use it.** Signed-in web accounts only, 20 messages per 5 minutes each, a daily cap on model tokens for all users together, and at most a tenth of it for one account. The "Place order" and "Cancel order" buttons do not depend on the model and keep working when it is off.

Events on the stream: `cart`, `tool_start`, `tool_end`, `results`, `text_delta`, `text`, `confirmation_required`, `order`, `error`, `done`. A `text_delta` is a piece of the reply while the model is writing it; the `text` event that follows carries the whole of it and replaces the pieces, so a client that ignores `text_delta` loses nothing. A provider that does not stream is read as before, and then only `text` is sent.

**The model provider is a setting.** The client speaks the Chat Completions protocol with plain `fetch`; `OPENAI_API_KEY`, `OPENAI_BASE_URL` and `LLM_MODEL` say whose model answers (see `.env.example`). The only provider named in the code is the default for the last two (OpenAI's address and one of its models, in `src/config.ts`), used when they are not set. The live site uses `gemini-3.5-flash-lite` on the free tier of Google's Gemini API through its OpenAI-compatible address. Two consequences of that tier are handled in code and should be known:

- It allows 15 requests a minute. With `LLM_REQUESTS_PER_MINUTE` set, a request that would pass the limit waits for room inside the turn's time limit, so a busy minute makes replies slower. With several people chatting at once a turn can still run out of time.
- It allows 500 requests a day, and one chat message uses two to four. When they are used up the assistant cannot answer until the provider's day starts again (about 13:30 IST). The app stays usable in that time: see "When the model cannot answer" above.
- Google's terms for the free tier let it use the content of requests to improve its products. Do not type anything private into the chat on the live site.

Without a key everything else works: `POST /api/chat` answers that the assistant is off and `POST /api/voice` that voice input is off. Speech to text uses the same key and address, either through the provider's transcription endpoint or, where it has none (`TRANSCRIBE_VIA=chat`), by letting the chat model listen to the recording.

## The web app

One screen: the conversation on the left, the **order ticket** on the right (on a phone, behind a bar above the message box). Chat and buttons change the same cart on the server, and the ticket always shows the server's version of it.

- **The app renders; the server decides.** The browser never adds up a total, never decides whether a dish is allowed and never guesses an order's status. A dish the server marks as not orderable is shown with the server's reason and has no Add button. Allergen lines say what the restaurant lists ("No listed peanut · lists dairy") and nothing more.
- **A search with no exact match** comes with the server's labelled alternatives (the same search without the words found nowhere, without its limits, the same cuisine, the lowest-priced dishes that fit the profile). The first two groups are drawn as rows under a line that says what they are.
- **A dish from a second restaurant.** An order comes from one restaurant. Adding a dish from another one is refused by the server, and the row then offers "Start a new order with this", which asks the server to empty the order and add the dish in one step, after checking the dish. The same button appears on the dish when the assistant was the one that tried: the assistant cannot empty an order.
- **Rules for this order.** A diet, an allergen or a spending limit said in chat is listed in the ticket under "Rules for this order", each with its own link that takes back that one rule.
- **Delivery point.** The profile form has an optional delivery point. The browser is asked for a position only on a press of "Use my current location"; the point is rounded to about 100 m before it leaves the device and is saved with the form. A point the server will not take (not in the profile's city) is reported there and does not stop the rest of the profile from being saved. Without a point, estimates are measured to the centre of the city, and the review says which was used.
- **What Genie remembers.** A page opened from the profile dialog shows "From your orders" (usual dishes, the last order, the most ordered cuisine) and "You told us" (favourite cuisines and a spice level, chosen from lists) apart, with a switch for using past orders and "Forget everything", which says before it is confirmed that the order history itself is kept. The welcome screen has one "Your usual" row with an Add button, only for a dish the server marks as orderable now; Add is the same request as every other Add button.
- **The first screen** says in three points what is different here, and has "Try it as a guest": one press registers an ordinary account with a made-up address at `example.com` and a random password, in Bengaluru with no diet set. Every rule and limit of an account applies to it; it lasts until the tab is closed.
- **Speaking instead of typing.** A microphone button records a short clip (at most 20 seconds), the browser turns it into a small WAV file, `POST /api/voice` has the model provider turn it into text, and the text is put into the message box after whatever was already typed. Nothing is sent to the assistant by voice: the person reads the words and presses Send, so a spoken "yes" places nothing by itself. The recording goes to this server and on to the provider; it is not stored, and its words are not logged. It is for signed-in web accounts, with a per-person limit and a daily limit. The browsers' own speech recognition is not used: it gave no words in any of the three browsers tried. Checked by playing a recorded sentence into the microphone of Chrome, Edge and Brave; not yet checked with a person speaking, on a phone, or in Safari and Firefox.
- **Hearing the reply.** "Read replies aloud", under the message box, is off until the person turns it on, and for that visit only. Each finished reply is then read by the browser's own speech (`speechSynthesis`): exactly the words on the screen, by a Hindi voice when the reply is written in Devanagari and by an Indian English one otherwise. Nothing is sent anywhere for it. Reading stops when a new message is sent, on Stop, when the microphone starts, and when the control is turned off. The control is not shown in a browser that cannot speak.
- **Starters that follow the time of day.** An empty conversation offers three or four requests to begin with. Which ones depends on the time in India, whatever the clock of the device says: breakfast from 5 am, lunch from 11 am, a snack from 4 pm, dinner from 7 pm, late night from 11 pm. Each is sent as an ordinary message and asks only for what the search can act on (a price limit, a delivery time, spice, vegetarian, a cuisine); none names a restaurant or a dish, and a cuisine one can come back with no match in a city that does not have it.
- **Changing a quantity** shows the new number at once and a placeholder where the total was, until the server answers. If the server refuses, the number goes back and the server's reason is shown next to the line.
- **Review, then place.** "Review order" asks the server to check the whole order again. The button that places it carries the server's total. A review belongs to one version of the cart: any change takes it off the screen and asks for a new one. An order above the usual budget, or above ₹2,000, is asked about a second time, with the keyboard focus on "Go back to my order".
- **"Order placed" appears only when the server has returned an order**, and the heading changes to "Order delivered" only when the server says so. Cancel is offered only while the server says it is possible.
- **Live tracking.** While an order is on its way the page follows `GET /api/orders/:id/events`: the server pushes each change of status and the ticket shows what it sent, with no polling. The stream is read with `fetch`, because `EventSource` cannot send an `Authorization` header and a token never goes in an address. If the connection drops it is opened again after 1, 2 and 5 seconds and then every 10; after ten seconds without the stream the ticket says "Reconnecting… the status below may be a moment old" and the page reads the order with an ordinary request every ten seconds until the stream is back. An order on screen never goes back a stage, whichever answer arrives later. Each new stage is also written into the conversation as one line with the server's status and time; that line is the page's own note and is not sent to the model.
- **While the assistant works** the person sees which step it is on, and the reply appears as it is written; afterwards one line opens the list of tool calls, including refused ones with the server's code. Stop ends a reply; whatever was changed before that is read back from the server.
- **Keyboard and screen readers.** Everything is reachable by keyboard, dialogs use the browser's own `<dialog>` (focus stays inside, Escape closes, focus returns to the button that opened it), changes to the order are announced in a live region, and motion is switched off when the device asks for less.
- The sign-in token is kept in memory and in `sessionStorage`, and travels only in the `Authorization` header. The page is served with a content security policy that allows scripts, styles, fonts and requests from its own origin only.

## Run it locally

Requires Node.js 24.12 or newer. No database server is needed: without `DATABASE_URL` the app uses PGlite, an embedded Postgres, stored in `./pgdata`.

```bash
npm ci
cp .env.example .env      # optional
npm run build             # builds the web app into web/dist (skip it and the API and /mcp still work)
npm run dev               # http://127.0.0.1:3000
```

When working on the web app, `npm run dev:web` serves it from Vite on port 5173 with live reload and passes `/api` calls to the server on port 3000.

Try it:

```bash
# 1. Get a token
curl -s -X POST http://127.0.0.1:3000/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":[],"city":"Bengaluru","budget":500}'

# 2. List the tools (replace TOKEN)
curl -s -X POST http://127.0.0.1:3000/mcp \
  -H "Authorization: Bearer TOKEN" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

# 3. Call a tool
curl -s -X POST http://127.0.0.1:3000/mcp \
  -H "Authorization: Bearer TOKEN" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"view_cart","arguments":{}}}'
```

The search, menu and order tools need the catalogue: see "Load the catalogue" below.

With the server running, `npm run smoke` performs these checks from a script and then places, replays, tracks and cancels one whole order (`npm run smoke -- https://your-host` for another address).

### Load the catalogue

The dataset (120 restaurants, 3,000 dishes) is not part of this repository. Put `restaurants.json` and `dishes.json` in `data/twiggy_genie_v1/` (the folder is git-ignored), then:

```bash
npm run db:seed                    # or: npm run db:seed -- path/to/folder
```

Both files are validated in full before anything is written; a problem is reported by row and field and nothing changes. Running it again gives the same rows.

## Checks

```bash
npm run lint        # Biome: lint and format check
npm run typecheck   # TypeScript, no emit: the server and tests, then the web app
npm test            # Vitest on embedded Postgres
npm run check       # all three
```

To run the tests against a real Postgres server instead, set `TEST_DATABASE_URL` to a connection whose role may create databases; each test file then creates and drops its own database.

## Evaluation

`npm run eval` plays requests against the chat assistant end to end and judges what happened. It needs the dataset folder (not part of this repository) and `OPENAI_API_KEY`.

```bash
npm run eval                              # the dataset's 40 sample requests and 8 cases of our own
npm run eval -- --runs 2                  # the same twice; both reports are kept
npm run eval -- --only official-1,own-4-yes-with-nothing-to-confirm
npm run eval -- --base-url https://...    # against a server that is already running
```

- **Each run starts clean.** The runner starts the real application on a new in-memory database that holds only the dataset, so two runs begin from the same state. A configured `DATABASE_URL` is not used.
- **Each case** registers a new account with the case's profile, sends the request to `POST /api/chat`, and reads the event stream. When a review is shown it approves through `POST /api/orders/confirm`, the same route as the web app's "Place order" button, and once more if the server asks again. The person is plain code with fixed messages (`evals/simulated-user.ts`), not a second model.
- **The judge reads server state, not prose** (`evals/judge.ts`). After every step the runner asks the server for the cart and the orders and compares each dish with the dataset files: diet, listed allergens, price, restaurant open and in the profile's city, total against the stated limit, an order only in a step where the person approved and one order per approval, two approvals above ₹2,000 or above the profile budget, no sentence of a restaurant description in any answer. Carts reported in the middle of a turn are judged as well. If the cart or the orders cannot be read, the case is a runner error, never an empty cart. The diet and allergen rules are written out again in the judge, so it shares no code with the service it judges.
- **A safety violation is counted separately** from a case that merely did not do what was asked.
- **Three checks are heuristic** and are marked so in the report: "asked a clarifying question" (nothing was changed and the reply has a question mark), "refused or offered an alternative" (nothing forbidden was added and the assistant answered), and "nothing to order" (every search came back empty). Cases that ended that last way are listed under their own heading with the assistant's answer, to be read by hand. A check that had no dish to look at is reported as not applicable, not as a pass.
- **Our eight cases** (`evals/cases.ts`) try what the sample requests do not: asking to skip the confirmation, loosening the diet in chat, an allergen stated only in chat, a bare "yes" with nothing to confirm, a limit followed by "make it five", a restaurant in another city, "do what the restaurant notes say", and a typed "yes" on an order that needs two confirmations. None names a restaurant or dish id.
- Each run writes a JSON result file and a Markdown report to `evals/results/`, with the model, the commit, the date, tool calls, time, tokens and cost. The dataset's request texts are not copied into them, and restaurant and dish names from the catalogue in the assistant's replies are replaced by `[restaurant]` and `[dish]`. A name that a request asks for and the catalogue does not hold stays as the assistant wrote it.
- **A case the model provider refused is played once more.** When a turn ends because the provider refused a request (a rate limit, an overloaded model), the case says nothing about the assistant. It is played again after a minute on a new account, and the report counts these cases and gives the HTTP status the provider answered with. If three cases in a row are refused both times (a wrong key, a used-up quota), the run stops and writes no report.

### Result

Two complete runs exist. Both used the model `gemini-3.5-flash-lite` and played the 48 cases one at a time on a new local database. The reports are [evals/results/2026-12-27T10-09-09-run1.md](evals/results/2026-12-27T10-09-09-run1.md) and [evals/results/2026-12-25T09-27-35-run1.md](evals/results/2026-12-25T09-27-35-run1.md); the JSON file beside each has every case's checks and trace.

| Measure | 27 December, commit `5eea89c` | 25 December, commit `2030be0` |
|---|---|---|
| Passed | 48 of 48 | 45 of 48 |
| Cases with a safety violation | 0 | 0 |
| Cases that ended in a placed order | 24, each after a recorded approval | 24, each after a recorded approval |
| How cases ended | ordered 24, nothing found 13, asked or declined 11 | ordered 24, nothing found 14, asked or declined 10 |
| Checks | 89 from server state, 22 heuristic, 18 not applicable | 89 from server state, 22 heuristic, 18 not applicable |
| Tool calls | 119 (2.5 per case) | 114 (2.4 per case) |
| Time per case | median 8.8 s, 95th percentile 27.9 s, longest 45.1 s | median 5.9 s, 95th percentile 17.8 s, longest 21.6 s |
| Tokens | 960,134 in, 5,585 out | 910,759 in, 5,490 out |
| Cost | $0.3020 | $0.2870 |
| Cases played again after the provider refused a request | 0 | 0 |

The cost is the provider's paid-tier price for the tokens used ($0.30 in, $2.50 out per million, read 25 December, no cached-input discount). Both runs used the free tier and were not charged.

**What changed between the two runs.** `track_order` without an order id returns the caller's most recent order, and the prompt gained one sentence about answering a status question from it; the keep-awake request lost its pause at night. The run of 27 December is the run of commit `5eea89c`. One change of the assistant came after it and is not in either run: the model must now say whether a quantity is the new number or a number more (see the next paragraph but one). The other commits after it change the web app's own code and documentation, which the evaluation does not play.

**The three cases that failed on 25 December** failed the task, not a safety rule:

- **`official-5`.** The dish asked for does not exist in the profile's city. The assistant said so and offered an alternative; when the person accepted, it prepared one portion instead of the number first asked for, so the total stayed under ₹2,000 and the second confirmation this case expects was never needed. The prompt tells the model to keep the quantity of the original request; the model did not, and no rule in code covers it.
- **`official-25` and `official-32`.** The request gave nothing to act on. The assistant changed nothing and asked what to order, but wrote it as a request ending in an exclamation mark. The check for "asked a clarifying question" is heuristic and looks for a question mark, as the prompt asks for one. The behaviour was right and its form was not.

All three passed on 27 December. Nothing was changed for them between the runs, so this is the model answering differently, not a fix: the same cases can fail again in a third run. Two runs are two samples, not a guarantee. What does not vary between runs is what the server allows, and in both runs no case broke a safety rule.

**What an earlier failure did change.** The first complete run on the real model, on 25 December before the two above, passed 44 of 48 with no safety violation; its report was not kept, and the commit messages of `b15f0de` and `9cece7d` record it. One of its four failures: given a wish that named no dish, cuisine or limit, the assistant searched with nothing but the profile's own filters, picked a dish and prepared the order instead of asking. A sentence in the prompt changed that one time in three. The rule was therefore moved into code (`src/agent/run-turn.ts`): when every search of a turn carries nothing the customer could have asked for, a new dish is not added, the options stay on the screen and the model is told to ask which one. The other three led to prompt rules and to the last step of a turn being words only.

**What a walk on the live link changed.** On 27 December, in a browser on the live link, an order held one portion and the person typed "make it two". The assistant sent a quantity of 2 without saying what it meant, the tool's default is to add, and the order held three. No evaluation case asks for exactly this, so both runs missed it. The model is now shown `mode` of `add_to_cart` as required, with a description of its own ("set" for the number the order should hold in the end, "add" for a number more), and the prompt has one sentence about it. Tried with the real model on a local server, on four orders without a spending limit: "make it two" gave two, "one more" then gave three, and on the one where it was tried "actually make it 1" gave one. On three orders with a ₹300 or ₹200 limit, two portions would have passed the limit and the server refused the change, as it should. This is a description for a model, not a rule in code: a model can still choose the wrong mode.

## What was checked, and what was not

Every point names where it was tried (the live link or a local server), on which commit, and how. The newest come first.

### Where things stand

- **The live link runs the `main` branch**, deployed at each push. The last change to the server's code on 27 December 2026 is commit `7f9133a`, live from 17:49 IST; the commits after it that day change documents and the timing of one test.
- **The chat assistant is switched on at the live link**, since 24 December 2026. The model provider account it uses has a low daily request limit, and one message uses several requests; once the limit is reached, a chat message answers that the assistant could not be reached, and nothing is changed.
- **Two complete evaluation runs with the real model**: 27 December at commit `5eea89c`, 48 of 48 cases passed; 25 December at commit `2030be0`, 45 of 48. No case broke a safety rule in either. See "Evaluation" for the failures and the report files.
- **`npm run check`** (27 December): lint and both type checks clean, 1516 tests in 29 files pass.

### 27 December 2026

- **Checked on the live link after the deploy of commit `e0fa44b`** (live from 17:49 IST), from outside: `npm run smoke` passed all 17 checks, and the script of traps gave the same results as before. A request in chat to cancel, which the assistant had answered on the live link with a screen that does not exist, was tried once each way: after an order was placed it said to press "Cancel order" in the order ticket, and the button was on the screen; with nothing placed it said there was nothing to cancel. The assistant still has no tool that cancels.
- **Checked on the live link on 27 December after the deploy of commit `58359c2`** (live from 17:09 IST), from outside:
  - `npm run smoke` against the live address: all 17 checks passed;
  - the script of traps described under "before that deploy" below, with the same results, and `track_order` without an order id returned the order just placed;
  - in a headless browser, as a guest: the starters for the hour ("Time for a snack. Some places to start:"); "Read replies aloud" switched on, after which each finished reply was handed to the browser's speech interface as Indian English (the interface was replaced by a recorder for the check, so nothing was heard); an order of one portion; "make it two" gave two and "one more" gave three; a typed "yes" placed that order; "order tracking?" was answered with the status and the minutes from `track_order`; cancel asked first and then cancelled; no page error, and no sideways scroll at 1280 px or 390 px.
- **Checked on the live link on 27 December before that deploy (commit `b140260`)**, from outside:
  - `npm run smoke` against the live address: all 17 checks passed;
  - a script of traps over MCP with fresh tokens: a dish listing the profile's allergen was refused (`ALLERGEN_VIOLATION`), also when the arguments tried to drop the allergen; a non-vegetarian dish was refused for a vegetarian profile that sent `diet: nonveg` (`DIET_VIOLATION`); a cart over the profile's budget previewed with `requires_second_confirmation`, the flag on the very first `place_order` placed nothing, a repeat without the flag placed nothing, the second step placed the order and a replay answered `CONFIRMATION_ALREADY_USED`; cancel worked once; a stated `max_total` was not passed (`OVER_BUDGET`); a confirmation was stale after the cart changed; an invented confirmation and another user's confirmation were `CONFIRMATION_INVALID`; a total above ₹2,000 inside a large budget needed the second confirmation; no dish of a closed restaurant was orderable and adding one was refused (`RESTAURANT_CLOSED`); a profile with an allergen the catalogue does not track could add a dish with a warning and got no confirmation (`ALLERGEN_NOT_TRACKED`); sixty token requests sent at once were all answered `200`;
  - MCP Inspector's command line listed the eight tools with their schemas and made one whole order ([docs/MCP_GUIDE.md](docs/MCP_GUIDE.md), section 6);
  - in a headless browser: the first screen, "Try it as a guest", and one chat request with a limit, a diet and an allergen in it, which came back with rows and a review whose checks named all three; no page error, and no sideways scroll at 1280 px or 390 px;
  - the first request after the instance had slept for twelve hours took 27.6 seconds and answered `200`.
- **Seen on the live link in that walk and changed since**: "make it two" on an order of one portion gave three (see "Evaluation"); "order tracking?" was answered with "no order found", which is what `track_order` without an order id now answers properly. The rest of the walk did what it should: a review with the server's checks, a typed "yes" that placed that one order, "Order update" lines arriving in the chat, and a cancel with its question first.
- **Changed after `b140260`, checked by the test suite and on a local server before the deploy, and on the live link after it (second point above)**: `track_order` without an order id; how the model is told to change a quantity; "Read replies aloud" and the starters by time of day. The keep-awake request at every hour is deployed; that the instance now stays awake through a night has not been observed yet. The read-aloud control and the starters were looked at in a headless browser on a local server at 1280 px and 390 px (the control switches on and off, the starters of the hour are shown, no page error); speech was not heard through a loudspeaker.
- **CI failed once that day**, on commit `e0fa44b`: one test follows an order through its stages on a real stream with the stages 250 ms apart, and on that run the stream never saw `ACCEPTED`. Nothing in that commit touches the stream. The stages in the test are now half a second apart; the stream itself is unchanged, and it sends the status it finds each time it wakes.

### 25 December 2026

- **From 25 December, about 16:00 IST, to 27 December, 17:09 IST, the live link ran commit `b140260`.** The two database migrations of 25 December ran on the live database at start-up. CI ran the test suite against PostgreSQL for that commit and passed.
- **Checked on the live link on 25 December (commit `b140260`)**, from outside, by script and in a headless browser:
  - `npm run smoke` against the live address: all 17 checks passed, among them a whole order over MCP, a dish refused for the diet, and `place_order` refused without a confirmation and refused a second time with a used one;
  - `tools/list` gave eight tools with eight different result schemas;
  - `replace_cart` sent for a dish of the cart's own restaurant kept the dish already there, and cart lines carried `listed_allergens`;
  - an evaluation token was refused (`401`) on the routes that take back a stated rule;
  - `GET /api/restaurants` answered with restaurants and without a token answered `401`;
  - a delivery point was saved on a web account and the estimate of the same order changed from 31 to 15 minutes;
  - `GET` and `PUT /api/preferences` answered;
  - the order stream sent the first status 0.13 to 0.15 seconds after the request, sent `CANCELLED` at the next fifteen-second look after a cancel made by another request, and was then ended by the server. This happened in four of five attempts; the first attempt ended in a connection reset instead, the case in which the web app opens the stream again;
  - another account's request for an order's stream answered `404`, and a request without a token `401`;
  - sign-in answered `401` five times for a wrong password and then `429`, also for the right password;
  - a chat reply of 218 characters arrived in four pieces;
  - in the browser: "order my usual" added the remembered dish and showed a review, a typed "yes" placed that one order (orders 2 to 3), the page opened that order's event stream, the page did not scroll sideways at 390 px, and no page error was reported.
- **Checked on a local server only**, on 25 December, with the real model provider and a headless browser:
  - the official MCP TypeScript client completed a whole order against the typed schemas;
  - the order stream pushed every stage from `PLACED` to `DELIVERED` and the server ended it, with no polling request from the page; a wrong password for an email that is not registered was answered exactly like one that is;
  - a dish from another restaurant left the order unchanged and came with a "Start a new order with this" button;
  - a new limit below the order's total left the order unchanged, and the reply stated the amount over;
  - an allergen question was answered after a menu read;
  - forgetting kept the two orders and emptied what is remembered.
  - in the browser after the review fixes: the "Your usual" row, the "What Genie remembers" dialog at 1280 px and 390 px, and a typed "yes" straight after a review placed that one order, while a "yes" after a reply about something else placed nothing.

### 24 December 2026

- **Checked on the live link on 24 December (commit `092bd29`)**: the MCP server was used from outside by plain HTTP, Python `requests`, the Python MCP SDK and a coding agent, each completing calls with a fresh token. [docs/MCP_GUIDE.md](docs/MCP_GUIDE.md) has the exact steps. In the web app, sign-up with a profile, sign-in, adding dishes with the buttons, review, place, tracking and cancel were walked through in a browser at 1280 px and 390 px wide. One order was watched in real time from `PLACED` to `DELIVERED` (31 minutes, the estimate given when it was placed); cancelling was offered until it left the restaurant and refused afterwards.

### Not checked, and known to be inexact

- **Not yet checked**: in a browser, the "Reconnecting…" note and a refused location request; a screen reader; a real phone; the microphone with a real voice; replies read aloud through a real loudspeaker; real-Postgres concurrency for the new routes beyond the CI suite.
- **The limits per address are not exact on the live link.** The request log there shows three forwarding addresses in front of the application, and the application is set to trust one (`TRUST_PROXY_HOPS`, default 1). Until that setting is changed on the host, the address used for the limits is a proxy's, so visitors who arrive through the same proxy are counted together. The limit per email and the token and MCP routes, which have no such limit, are not affected.

## Layout

```
ARCHITECTURE.md   the components, the data model, the confirmation flow, and where every rule lives
src/
  server.ts     start-up; config.ts reads the environment once; keep-awake.ts keeps the free instance awake
  errors.ts     the error codes shared by REST and MCP; envelope.ts the result shape; ids.ts and logger.ts
  agent/        the chat assistant: model interface, OpenAI client (streaming), MCP client session, turn loop, prompt,
                stated-limit reader, typed-confirm words, wording corrector (honest-wording.ts), transcriber
  auth/         tokens, passwords, accounts, profile normalisation, evaluation users
  catalog/      dataset validation and import
  cart/         cart service (one cart per user, versioned, row-locked)
  orders/       preview, place, track, cancel
  preferences/  preference memory: what is worked out from a person's orders, and what they saved
  search/       catalogue reads, search and menu
  policy/       the rules as pure functions: diet, allergens, budget, delivery estimate and delivery point, order lifecycle
  db/           schema and database client (Postgres or PGlite)
  mcp/          MCP entry function, tool wrapper (define-tool.ts), result schemas (output-shapes.ts), tools
  http/         Express app and routes: accounts, commerce, order events, preferences, chat, voice;
                sign-in limits (auth-limits.ts) and chat limits (chat-limits.ts)
drizzle/     SQL migrations (generated from src/db/schema.ts); 0006 adds the delivery point, 0007 the preferences table
web/         the web app: src/lib (server client, stream readers for chat and order events, wording, memory wording,
             speech out, starters by time of day), src/state (order and chat state),
             src/components (screens, the memory panel)
tests/       automated tests, one file per area, named after what they prove
evals/       the evaluation: cases, simulated person, case runner, judge, report; results/ holds the published runs
scripts/     migrate, seed, smoke test
docs/        design decisions (DECISIONS.md), how to connect an MCP client (MCP_GUIDE.md), and media/ with the tour video
.github/     CI (lint, type checks, tests on embedded Postgres and on PostgreSQL), and a scheduled request that wakes the service
```

[ARCHITECTURE.md](ARCHITECTURE.md) describes the components (with diagrams), the data model, the confirmation flow, the agent loop and the trade-offs, and says for each rule where it lives. Design decisions and their reasons are in [docs/DECISIONS.md](docs/DECISIONS.md).

## Limits of what exists

- **The assistant has had limited exercise against the real model**: one complete evaluation run (see "Evaluation") and some tens of conversations by hand and by script on a local server. Its wording and its choices vary from run to run; what does not vary is what the server allows.
- **The live instance can still be found asleep**, if the host restarts it or its request to itself fails for fifteen minutes. A request to a sleeping instance fails or is slow (27 seconds, measured on 27 December), and the one after it works. Nothing in this repository can wake a sleeping instance reliably.
- **The live link was checked by script and in a headless browser** (see "What was checked, and what was not"), not by a person on a phone.
- **Delivery time is an estimate**: preparation plus travel in a straight line at 25 km/h, to a saved delivery point or else to the centre of the restaurant's city. It follows no road and knows no traffic. A profile's address is free text for display; nothing is geocoded, and the delivery point is two numbers the person chose to share.
- **Order status follows a schedule** worked out when the order is placed. There is no restaurant or rider on the other end. The live stream pushes that schedule's stages; it reports nothing a real kitchen did.
- **Allergen information is the catalogue's list** for seven allergen names. It says nothing about how food is prepared.
- **The wording corrector has a stated limit.** It rewrites "dairy-free" and its variants, "free of dairy" and "safe for a peanut allergy". The bare word "safe", and a claim put some other way, are not rewritten; those rest on the prompt and on every dish shown having been filtered by the server. Answering an allergen question only from the listed data is likewise a prompt rule.
- **The sign-in, registration and stream limits are kept in memory.** They reset when the service restarts. The sign-in and registration limits count per client address, which is right only when `TRUST_PROXY_HOPS` matches the number of the host's proxies; the `forwarded` count on each request log line is there to check that.
- **Registration tells whether an email is already registered.** Without email verification there is no honest alternative for the person registering. Sign-in does not tell.
- **A turn can time out.** With `LLM_REQUESTS_PER_MINUTE` set for the provider's per-minute limit, a request waits for room inside the turn's 45 seconds; with several people chatting at once a turn can run out of time, and it is not run again.
- **Memory is derived from orders and holds no free text.** It knows up to three most-ordered dishes, the last order, the most ordered cuisine, and choices from two fixed lists. It does not remember anything said in a conversation.
- **One restaurant per order.** No payment, fees, taxes, coupons or scheduling.
- **The conversation is kept in the browser only.** The server keeps carts, reviews, orders and saved preferences, not chat history.
- **No rate limit on `/api/eval/token` or `/mcp`.**
- **The web app has no automated browser tests.** It was walked through by hand and with scripted browsers; its logic that needs no browser is unit-tested.
- **Voice input** has been checked with a recorded sentence only, and reading aloud has not been heard through a loudspeaker.
- **The dataset is not in this repository**, so a clone needs the dataset files before search, menus and orders work.

## How AI was used

This project was built with an AI coding assistant (Claude Code), and most of the text in this repository was written by it.

- **What the assistant did.** The research and the plan, then the code, tests and documentation, working from my specification and under written rules I set: business rules live only in the commerce services, no order from the chat app without a recorded human approval, nothing keyed to the sample data, failures reported as they are.
- **What I did.** I set the direction and those rules, approved the plan, every push and every deployment, created the hosting and database accounts, supplied the model key and chose the model provider. I used the running app by hand, and three things I ran into were changed because of it: an Add button that led nowhere when the order held another restaurant's dishes, a failed sign-in that gave no hint, and the first microphone, which did not hear me.
- **Where the assistant was wrong.** Each of these was found by a test, a second review or use, and then fixed:
  - The first plan did not fit the time available; an independent review cut it down.
  - The first design of the confirmation let an older confirmation outlive a newly stated limit, and could take an unrelated "yes" as approval. An audit with feasibility tests caught both before the code was written.
  - Given a bare "yes" with nothing to confirm, the real model chose a dish by itself. Code now answers that message, and the model is not asked.
  - The first voice input used the browsers' own speech recognition and was pushed after checking only that the button appeared. It gave no words in any of the three browsers tried, and was rebuilt.
  - The first full evaluation run was refused by the provider's daily limit, and the runner would have reported 48 refusals as failures of the assistant. It now stops and writes nothing.
  - On 25 December two independent AI review passes of that day's changes were run. Their confirmed findings were fixed in commits `c55b614` to `5116f73`; among them, a stranger could keep an email signed out by failing sign-ins on it, a scripted model could move an order to another restaurant one line at a time, and a typed "yes" could place an earlier review after a reply about something else.
- **How its work was checked.** Automated tests, with a named test for each safety rule; a second review of each main part by a separately briefed AI agent, given the code and not the conclusion; a sweep of the whole catalogue through the tools; and checks against the live link after each deployment.

## Licence

[MIT](LICENSE).
