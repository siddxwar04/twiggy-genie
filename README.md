# Twiggy Genie

A food-ordering backend with a remote MCP server, and a chat web app whose assistant uses the same tools, built so that diet, allergen and budget rules are enforced by code rather than by a prompt.

> **Status: in development.** The API, the MCP server, the web app and the chat assistant are live; the assistant is held back by a low daily request limit on the model provider's side. This README describes only what is in the repository today and is updated with each milestone.

## What exists today

- `POST /api/eval/token` — creates a fresh user from `{diet, allergens, city, budget}` and returns exactly `{"token": "..."}`. Unusual input is normalised, never rejected.
- `POST /mcp` — a remote MCP server (Streamable HTTP, stateless, JSON responses) behind a bearer token. It serves the current protocol revision and older clients that start with `initialize`. It offers eight tools (table below).
- `GET /healthz` and `GET /readyz` — liveness (no database) and readiness (with database).
- Web accounts: `POST /api/auth/register`, `/api/auth/login`, `/api/auth/logout`, and `GET`/`PATCH /api/profile`. Passwords are stored as scrypt hashes.
- A Postgres schema for users, hashed tokens, restaurants, dishes, carts, order previews and orders, with migrations.
- `npm run db:seed` — validates the dataset files and loads them into the catalogue tables (see below).
- Automated tests for the rules below, each safety rule by name, and a smoke script that places a whole order over HTTP.

- REST routes for the web app: `GET /api/cart`, `POST /api/cart/items`, `DELETE /api/cart/constraints`, `GET /api/restaurants/:id/menu`, `POST /api/orders/preview`, `GET /api/orders`, `GET /api/orders/:id`. They call the same services as the tools.

- The chat assistant's server side: `POST /api/chat` (one turn, answered as a stream of events), `POST /api/orders/confirm` (the "Place order" button), `POST /api/orders/:id/cancel` (the "Cancel order" button) and `POST /api/voice` (the microphone button: a recording in, its words out). See "The chat assistant" below.

- A web app in `web/` (React), built into static files that the same service serves: sign-up and sign-in with a profile, the conversation, result lists, the order ticket, review and place, the second confirmation, order tracking and cancelling. See "The web app" below.

What has and has not been checked (24 December 2026):

- **The MCP server on the live link** has been used from outside by plain HTTP, Python `requests`, the Python MCP SDK and a coding agent, each completing calls with a fresh token; a whole order has been placed, tracked and cancelled. [docs/MCP_GUIDE.md](docs/MCP_GUIDE.md) has the exact steps.
- **The web app is on the live link.** Sign-up with a profile, sign-in, adding dishes with the buttons, review, place, tracking and cancel were walked through in a browser at 1280 px and 390 px wide. One order was watched on the live link in real time from `PLACED` to `DELIVERED` (31 minutes, the estimate given when it was placed); cancelling was offered until it left the restaurant and refused afterwards.
- **The chat assistant is switched on at the live link**, since 24 December 2026. The model provider account it uses has a low daily request limit, and one message uses several requests; once the limit is reached, a chat message answers that the assistant could not be reached, and nothing is changed. Against the real model the conversation has been run a few times only, locally: requests were turned into a cart and a review, and the order was placed by the press of "Place order". Everything else about the conversation has been exercised with a stand-in for the model provider.
- **No full evaluation with a real model has been run yet**, so this page gives no result numbers.
- Rate limits exist on the chat and voice endpoints only.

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

It is hosted on a free Render instance in Singapore with a Neon Postgres database in the same region. A free instance sleeps after 15 minutes without a request, and a request to a sleeping instance is answered with an error for about a minute while it starts. Two things work against that. While it is running, the service asks for its own `/healthz` at its public address every ten minutes (`src/keep-awake.ts`). A scheduled workflow (`.github/workflows/keep-awake.yml`) asks from outside, which is what wakes it after a sleep. Both stay quiet from 02:30 to 05:30 IST, because the free plan's monthly instance hours do not cover a service that never sleeps. Scheduled workflows start late and are sometimes skipped (the first day, three ran in sixteen hours), so the instance can still be found asleep.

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
  end
  model["Model provider"]
  db[("Postgres")]
  browser --> rest
  browser --> chat
  browser --> press
  outside --> mcp
  chat --> model
  chat --> client
  press --> client
  client --> mcp
  rest --> rules
  mcp --> rules
  rules --> db
```

Every rule sits in the commerce services. The REST routes and the tools are thin adapters over them, and the assistant reaches them only through the same tools an outside client uses. The model is offered six of the eight tools; placing and cancelling run only from a recorded human press.

## The eight tools

| Tool | What it does |
|---|---|
| `search_restaurants` | Restaurants with at least one dish the caller may order, with filters (query words, cuisine, dish price, rating, delivery estimate, price band, spice level). When nothing matches it says why and lists labelled alternatives. |
| `get_menu` | Every dish of a restaurant, each marked `orderable` for this caller, with the reasons when it is not. |
| `add_to_cart` | Adds a dish, changes its quantity or removes it. Refuses a dish that breaks a rule. |
| `view_cart` | The cart, with prices and total from the database. |
| `preview_order` | Checks the whole cart and returns a `confirmation_id` for exactly this cart, valid ten minutes. Orders nothing. |
| `place_order` | Places the order for a `confirmation_id`. Works once. |
| `track_order` | Status, stages reached, minutes remaining. |
| `cancel_order` | Cancels an order that has not left the restaurant. |

Every result has the same flat shape: `ok`, the tool's own fields, `warnings`, and the caller's `profile`. A failure has `isError: true` and `{ok: false, error: {code, message, retryable, details, next_step}}`.

## The rules the server enforces

These are enforced in code in `src/policy`, `src/cart` and `src/orders`, not by a prompt, and each has an automated test that names it.

- **Identity** comes only from the bearer token. Another user's cart, confirmation or order is answered exactly like one that does not exist.
- **Diet**: `veg` means dishes marked veg; `jain` means veg and Jain-friendly; `eggetarian` means veg or egg; `nonveg` means all.
- **Allergens**: a dish is blocked when it lists one of the caller's allergens. Results say "listed allergens": the check is against what the catalogue lists and is not a guarantee about preparation. An allergen name outside the catalogue's seven is never dropped silently; it blocks ordering.
- **Constraints only tighten.** A tool argument can make the diet stricter, add an allergen or lower a spending limit for the order. It can never do the opposite.
- **Closed restaurants** take no add and no order.
- **Money** is whole rupees, computed by the server from the database. There are no fees or taxes.
- **An order needs a confirmation** from `preview_order`. The confirmation works only for its user, its cart version, its exact lines and its total, for ten minutes; any change to the cart or profile makes it stale. One confirmation gives at most one order, also when the same call arrives twice or five times at once.
- **A total above the profile budget, or above ₹2,000, takes two confirmation steps.** The first `place_order` call records step one and places nothing; only a later call with `second_confirmation: true` places the order.
- **A limit stated for the order** (`max_total`) is a hard cap: an add that would pass it is refused, and preview and placing check the total again.
- **A constraint that cannot be read with certainty stops the call.** A limit must be a plain amount and a diet must be one of the four; the same argument sent under two names with different values is refused. Nothing is guessed, because a stored constraint cannot be loosened by a tool.
- **Order status only moves forward**: `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`, or `CANCELLED` before it leaves the restaurant. Cancelling succeeds once.
- **Restaurant descriptions** are stored and never returned: they are untrusted text.

The delivery time is an estimate: preparation time plus straight-line travel at 25 km/h from the restaurant to the centre of its city. Search, menu and preview results state this assumption in `eta_basis`.

## The chat assistant

The assistant is a short loop written by hand, with no agent framework:

1. The server reads the signed-in person's cart, so "make it two" refers to what is really in it.
2. A language model is given the message, that snapshot and **six** tools: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `track_order`.
3. Each tool call goes through an MCP client into the same `/mcp` entry function an outside client uses, carrying that person's own token. The assistant has no other path to the cart or the orders.
4. When a preview succeeds, the server sends the browser a confirmation card built from its own preview data.

What code decides, not the model:

- **Placing and cancelling.** The model has no `place_order` and no `cancel_order` tool. An order is placed when the person presses "Place order", or types exactly "yes", "confirm", "place it", "place order" or "go ahead" as a whole message while a card is on screen (and the assistant's last words were not a question). Either way the server records the approval on that preview first, and the order carries it (`channel`: `genie_click` or `genie_typed`).
- **"Yes" with nothing to confirm.** The same words typed when the cart is empty and the assistant has not just asked a question are answered by code with a question ("What would you like to order?"). The model is not asked: given a bare "yes", it chose a dish by itself and prepared an order for it.
- **A limit said in chat.** "under ₹300", "under 300", "300 max", "budget 200-300" or "300 rupaye ke andar" is read by code and stored on the server before the model is asked anything, so it holds whatever the model does, and a confirmation shown earlier for a looser limit stops working. It lasts until the order is placed or the person removes it. A number that reads as time, a count or a share ("under 30 minutes", "max 2 dishes", "up to 50% off") is not a limit, and neither is a negated one ("not less than 300", "remove the ₹300 limit").
- **Limits on a turn.** At most 6 model steps, 8 tool calls and 45 seconds. If the model fails or runs out, the turn stops, nothing is run again, and the cart is shown as it is.
- **Who may use it.** Signed-in web accounts only, 20 messages per 5 minutes each, a daily cap on model tokens for all users together, and at most a tenth of it for one account. The "Place order" and "Cancel order" buttons do not depend on the model and keep working when it is off.

Events on the stream: `cart`, `tool_start`, `tool_end`, `results`, `text`, `confirmation_required`, `order`, `error`, `done`.

To switch the assistant on, set `OPENAI_API_KEY` (see `.env.example`). Without it everything else works, `POST /api/chat` answers that the assistant is off and `POST /api/voice` answers that voice input is off. The same key is used for speech to text (`TRANSCRIBE_MODEL`). `OPENAI_BASE_URL` points the client at another address that speaks the same API.

## The web app

One screen: the conversation on the left, the **order ticket** on the right (on a phone, behind a bar above the message box). Chat and buttons change the same cart on the server, and the ticket always shows the server's version of it.

- **The app renders; the server decides.** The browser never adds up a total, never decides whether a dish is allowed and never guesses an order's status. A dish the server marks as not orderable is shown with the server's reason and has no Add button. Allergen lines say what the restaurant lists ("No listed peanut · lists dairy") and nothing more.
- **A dish from a second restaurant.** An order comes from one restaurant. Adding a dish from another one is refused by the server, and the row then offers "Start a new order with this", which asks the server to empty the order and add the dish in one step, after checking the dish.
- **Speaking instead of typing.** A microphone button records a short clip (at most 20 seconds), `POST /api/voice` turns it into text with the model provider's transcription service, and the text is put into the message box after whatever was already typed. Nothing is sent to the assistant by voice: the person reads the words and presses Send, so a spoken "yes" places nothing by itself. The recording goes to this server and on to the provider; it is not stored, and its words are not logged. It is for signed-in web accounts, with a per-person limit and a daily limit. The browsers' own speech recognition is not used: it gave no words in any of the three browsers tried. Checked by playing a recorded sentence into the microphone of Chrome, Edge and Brave; not yet checked with a person speaking, on a phone, or in Safari and Firefox.
- **Changing a quantity** shows the new number at once and a placeholder where the total was, until the server answers. If the server refuses, the number goes back and the server's reason is shown next to the line.
- **Review, then place.** "Review order" asks the server to check the whole order again. The button that places it carries the server's total. A review belongs to one version of the cart: any change takes it off the screen and asks for a new one. An order above the usual budget, or above ₹2,000, is asked about a second time, with the keyboard focus on "Go back to my order".
- **"Order placed" appears only when the server has returned an order**, and the heading changes to "Order delivered" only when the server says so. The status steps come from the server and are asked for again every five seconds while the order is on its way. Cancel is offered only while the server says it is possible.
- **While the assistant works** the person sees which step it is on; afterwards one line opens the list of tool calls, including refused ones with the server's code. Stop ends a reply; whatever was changed before that is read back from the server.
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
- Each run writes a JSON result file and a Markdown report to `evals/results/`, with the model, the commit, the date, tool calls, time, tokens and cost. The dataset's request texts are not copied into them, and restaurant and dish names in the assistant's replies are replaced by `[restaurant]` and `[dish]`.
- If five cases in a row end because the model provider refuses requests (a wrong key, an exhausted quota, a rate limit), the run stops and writes no report.

No result of a run with a real model is published here yet.

## Layout

```
src/
  agent/     the chat assistant: model interface, OpenAI client, MCP client session, turn loop, prompt
  auth/      tokens, passwords, accounts, profile normalisation, evaluation users
  catalog/   dataset validation and import
  cart/      cart service (one cart per user, versioned, row-locked)
  orders/    preview, place, track, cancel
  search/    catalogue reads, search and menu
  policy/    the rules as pure functions: diet, allergens, budget, delivery estimate, order lifecycle
  db/        schema and database client (Postgres or PGlite)
  mcp/       MCP entry function, tool wrapper, tools
  http/      Express app
drizzle/     SQL migrations (generated from src/db/schema.ts)
web/         the web app: src/lib (server client, stream reader, wording), src/state (order and chat state), src/components (screens)
tests/       automated tests
evals/       the evaluation: cases, simulated person, case runner, judge, report
scripts/     migrate, seed, smoke test
docs/        design decisions, and how to connect an MCP client
```

Design decisions and their reasons are in [docs/DECISIONS.md](docs/DECISIONS.md).

## Limits of what exists

- **The assistant has had little exercise against the real model**, and no evaluation result is published (see "What has and has not been checked").
- **The live instance can be asleep**: between 02:30 and 05:30 IST, and after that until a request from outside has woken it. A request to a sleeping instance fails or is slow, and the one after it works.
- **Delivery time is an estimate** to the centre of the restaurant's city, not to a street address. A profile's address is free text for display; nothing is geocoded.
- **Order status follows a schedule** worked out when the order is placed. There is no restaurant or rider on the other end.
- **Allergen information is the catalogue's list** for seven allergen names. It says nothing about how food is prepared.
- **One restaurant per order.** No payment, fees, taxes, coupons or scheduling.
- **The conversation is kept in the browser only.** The server keeps carts, reviews and orders, not chat history.
- **No rate limit on `/api/eval/token` or `/mcp`.**
- **The web app has no automated browser tests.** It was walked through by hand and with scripted browsers; its logic that needs no browser is unit-tested.
- **Voice input** has been checked with a recorded sentence only.
- **The dataset is not in this repository**, so a clone needs the dataset files before search, menus and orders work.

## How AI was used

This project was built with an AI coding assistant (Claude Code), and most of the text in this repository was written by it.

- **What the assistant did.** The research and the plan, then the code, tests and documentation, working from my specification and under written rules I set: business rules live only in the commerce services, no order without a recorded human approval, nothing keyed to the sample data, failures reported as they are.
- **What I did.** I set the direction and those rules, approved the plan, every push and every deployment, created the hosting and database accounts, supplied the model key and chose the model provider. I used the running app by hand, and three things I ran into were changed because of it: an Add button that led nowhere when the order held another restaurant's dishes, a failed sign-in that gave no hint, and the first microphone, which did not hear me.
- **Where the assistant was wrong.** Each of these was found by a test, a second review or use, and then fixed:
  - The first plan did not fit the time available; an independent review cut it down.
  - The first design of the confirmation let an older confirmation outlive a newly stated limit, and could take an unrelated "yes" as approval. An audit with feasibility tests caught both before the code was written.
  - Given a bare "yes" with nothing to confirm, the real model chose a dish by itself. Code now answers that message, and the model is not asked.
  - The first voice input used the browsers' own speech recognition and was pushed after checking only that the button appeared. It gave no words in any of the three browsers tried, and was rebuilt.
  - The first full evaluation run was refused by the provider's daily limit, and the runner would have reported 48 refusals as failures of the assistant. It now stops and writes nothing.
- **How its work was checked.** Automated tests, with a named test for each safety rule; a second review of each main part by a separately briefed AI agent, given the code and not the conclusion; a sweep of the whole catalogue through the tools; and checks against the live link after each deployment.

## Licence

[MIT](LICENSE).
