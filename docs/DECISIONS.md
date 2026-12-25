# Design decisions

Decisions that shaped the code in this repository, with the reason for each. Only decisions that are already implemented are listed; the list grows with the code.

## Runtime and tooling

| Decision | Why |
|---|---|
| One Node.js service, TypeScript, Express 5 | One process to deploy and reason about. The REST API and the MCP endpoint share the same services and the same database connection. |
| TypeScript runs directly in Node 24 (type stripping), no build step for the server | Fewer moving parts: what is in `src/` is what runs. The cost is three syntax rules (imports end in `.ts`, type-only imports use `import type`, no `enum`), which the type checker enforces. |
| Postgres, accessed through Drizzle | Orders need real transactions, row locks and unique constraints. Drizzle keeps the SQL visible and gives typed queries. |
| PGlite for local development and tests | PGlite is Postgres compiled to run inside the Node process, so no database server or Docker is needed on a laptop. The same migrations and queries run on both. |
| The CI workflow runs the test suite twice: on PGlite, and against a Postgres service container | PGlite has a single connection, so it cannot prove the production driver or real concurrency. Setting `TEST_DATABASE_URL` makes every test file create its own database on a real server. |
| Test files run one after another | Several embedded databases starting at the same moment crashed the test workers on the development laptop; running the files in sequence removed the crash. |
| Biome for linting and formatting; Vitest for tests; exact dependency versions | One fast tool instead of two; pinned versions make installs reproducible. |

## Authentication

| Decision | Why |
|---|---|
| Opaque bearer tokens (`tg_` + 32 random bytes), not JWTs | A token is looked up in the database on every request, so it can be expired or revoked at once, and there is no signing key to protect or rotate. |
| Only the SHA-256 hash of a token is stored | A copy of the database does not reveal usable tokens. A fast hash is enough because the token is 256 random bits; slow hashes exist to protect guessable passwords. |
| The caller's identity comes only from the token | No tool or route accepts a user id. An argument such as `user_id` is ignored and reported back in `ignored_arguments`. |
| Tokens are accepted only in the `Authorization` header | Query strings end up in logs and browser history. |
| Passwords are hashed with scrypt (N=2^15, r=8, p=3) from Node's own `crypto` module | A slow, memory-hard hash makes every guess against a stolen table expensive. The built-in implementation avoids a native dependency that has to compile on the host. The parameters are stored with each hash so they can be raised later. |
| Login gives the same answer for an unknown email and a wrong password, after the same hashing work | Otherwise the endpoint tells an attacker which emails have accounts. |
| Logging out deletes that one token | Because tokens are looked up on every request, the session ends immediately; other sessions of the same user continue. |
| A profile change bumps the cart version in the same transaction | An order preview is tied to one cart version. After a change of diet, allergens or budget the old preview must not be usable. |

## The evaluation token endpoint

| Decision | Why |
|---|---|
| `POST /api/eval/token` never rejects a JSON object | A harness that cannot get a token fails every later step. Unusual input is normalised instead of refused. |
| Unrecognised values take the stricter reading | The least restrictive diet (`nonveg`) is given only for an exact spelling; anything qualified or negated ("veg, no eggs", "no non-veg") is read as `veg`. Every word of an allergen list must be filler, a tracked allergen, or it is kept as "unknown" and reported on every result. When a field is sent twice the stricter statement wins. `vegan` is not a tracked diet: it is read as `veg` and dishes listing dairy or egg are excluded. |
| Key names are matched loosely | `Diet`, `allergies`, `max_budget`, a one-letter slip such as `dite`, and a profile nested inside the body are all understood. A key that still cannot be placed is ignored. Known limit: a field under an unrelated name (`{"vegetarian": true}`) is not read, so the diet stays unrestricted. |
| What was assumed is shown, not hidden | The token response is exactly `{"token": "..."}` and has no room for remarks. So when a profile was partly guessed, a budget could not be read, or a diet or allergen field never arrived next to keys that were ignored, every tool result carries a `PROFILE_ADJUSTED` warning listing what was assumed, beside the `profile` actually in force. |
| The body is parsed regardless of `Content-Type`; form-encoded bodies are accepted | Test scripts often send JSON with a wrong or missing content type. |

## MCP server

| Decision | Why |
|---|---|
| Stateless Streamable HTTP at `POST /mcp`, plain JSON responses | Every request stands alone, so any instance can answer it and there are no sessions to lose on restart. |
| One endpoint serves the current protocol revision and older clients that begin with `initialize` | Client libraries are at different versions; a test harness may use either. |
| The `Accept` and `Content-Type` headers are normalised before the SDK sees the request | `curl` and Python `requests` send `Accept: */*` (which the SDK alone answers with 406) and often no JSON content type (415). The server only speaks JSON, so both are set for the caller. |
| A tool call whose `arguments` is `null`, a list or a JSON string is repaired to an object | Otherwise the SDK rejects the call at protocol level and the caller never sees our error shape. |
| The bearer check runs before anything else, inside the MCP entry function | The entry is one function from a request to a response. Code in the same process can call it directly (a test does) and then passes the same gate as an outside client, so there is no privileged path. |
| Tools are thin adapters built with one wrapper (`src/mcp/define-tool.ts`) | Every tool gets the same argument handling and the same result shape; business rules stay in the services. |
| Input schemas are advertised with real types, but validated by our own code | The SDK answers a schema failure with a plain-text message. Validating in the wrapper lets a missing or malformed argument return a stable error code and a next step, like every other failure. |
| Aliases are accepted, numeric strings are coerced, unknown arguments are ignored and echoed | Callers written by other people (or by language models) do not use exactly our argument names. |
| Results are flat, and one open output schema is shared by all tools | A script can read `result.total` directly. A strict per-tool output schema would turn a real success into an error if one field drifted. |
| Failures use `isError: true` with `{ ok: false, error: { code, message, retryable, details, next_step } }` | A calling model can read the code, and the next step tells it how to recover. |
| A dish carries its allergen list twice, as `listed_allergens` and as `allergens` | `listed_allergens` says what the list is: what the catalogue lists, not a guarantee. `allergens` is the name the dataset uses, so a caller that compares a dish with the dataset finds the field it expects. Both hold the same list. |
| A tool reads a known argument under other spellings: camelCase, dashes, and a list of common other names | A probe of the live server with the names a script author might use found `restaurantId` and `dishId` refused although `orderId` worked, and `veg_only`, `allergies` and `price_max` ignored while the unfiltered list came back as a success. A caller should not have to guess one spelling. Every such name maps to an argument that already exists, so none of them can do more than the documented one. |
| `veg_only` and `jain_only` are flags beside `diet`; the stricter statement wins | Callers send a flag as often as a diet name. The policy module combines the flag with a stated diet and with the profile, and like every constraint it can only tighten. |
| An optional argument sent as empty text counts as not given | Language models fill unused options with `""`. Refusing the whole search for an empty `city` helped nobody. |
| A refusal lists ignored argument names too | A caller that sends the second-confirmation flag under a name we do not read got the same refusal again with no hint why. |
| A repeated `place_order` without the flag is never the second confirmation | "Confirm twice" could be read as "call twice", and the probe showed such a caller never gets an order. It stays that way on purpose: a library that retries a request would otherwise confirm an order above ₹2,000 by itself. The refusal names the flag in `next_step`, and more names for the flag are read. |

## Operations

| Decision | Why |
|---|---|
| `/healthz` does not touch the database; `/readyz` does | A slow database must not make the hosting platform restart a healthy process. |
| While running, the service asks for its own `/healthz` at its public address every ten minutes; a scheduled workflow asks from outside; both pause for three hours a night | The hosting is free, and a free instance sleeps after 15 minutes without a request from outside; a sleeping instance answers with an error for about a minute. A scheduled workflow alone did not do it: asked for every five minutes, it ran three times in sixteen hours. The request from inside keeps a running instance awake without depending on anyone's schedule; the workflow is only what wakes it. The pause at night keeps the service inside the free plan's 750 instance hours a month, which a workspace shares among its free services: awake all day it would use 744 of them in a 31-day month. The health endpoint does not touch the database. |
| Migrations are applied at start-up, before the port opens | A request never meets an old schema, and there is no separate deploy step to forget. |
| Logs are JSON with a request id on every line; only the path is logged | Lines from one request can be correlated. Query strings, headers and bodies are never logged, so tokens cannot leak into logs. |
| The Postgres pool has error listeners and a 10-second connection timeout | Node treats an unhandled `error` event as fatal: without a listener, one connection dropped by the database would stop the whole service. |
| In production the server refuses to start without `DATABASE_URL` | Otherwise a misconfigured deployment would run on an empty embedded database and lose its data on restart. |
| Database errors are logged without the query and its parameters | The driver puts both in the error message; parameters can include a token hash or profile data. |
| Any origin may call the API (CORS `*`) | Authentication is a bearer header the caller must already hold; there are no cookies for a hostile page to reuse. |
| The server and the database are in the same region (Render and Neon, both Singapore) | A tool call makes several queries one after another. Measured from India with the database in the US, one query took 400–500 ms and a tool call 2–13 s; with the database in Singapore one query took about 80 ms, and with the server beside it a tool call takes about 0.1–0.5 s. Singapore is the closest region both hosts offer. |
| The app reaches Neon through the pooled connection string and the plain `pg` driver | The service is one long-running Node process with a small pool, which is what the `pg` driver is for. Neon's HTTP driver suits short-lived functions, which this is not. |
| CI tests on the same Postgres major version as the hosted database (18) | A difference between versions should show up in CI, not in production. |
| The npm scripts read `.env` and then `.env.local` | The Neon command-line tool writes connection strings to `.env.local`. Both files are ignored by git. |

## Catalogue data

| Decision | Why |
|---|---|
| The dataset is loaded by a script and is not committed | Its redistribution terms are not confirmed, so the repository carries only the code that loads it. |
| Both files are validated in full before a single row is written, and the import is one transaction | A damaged or wrong file is refused as a whole; a failure cannot leave half a catalogue. |
| Rows are upserted by id and never deleted | Running the script twice gives identical rows, a corrected file updates them, and orders that point at a dish stay valid. The dataset's ids are kept exactly. |
| Every rule the data must obey is also a database CHECK constraint | Id patterns, the city and allergen vocabularies, whole positive prices and "a Jain-friendly dish is vegetarian" hold even if the import code has a bug. |
| Dataset text is treated as untrusted input | Restaurant and dish names may contain only plain characters; markup, quotes and line breaks are refused. A validation message names the row and field and never repeats a value from the file. |
| Tests use a small hand-written catalogue with ids outside the dataset's ranges | The tests run anywhere without the dataset, and no test can pass by knowing a real row. One extra test checks the real files where they are present. |

## Rules and where they live

| Decision | Why |
|---|---|
| Every rule is a pure function in `src/policy`; the cart, search and order services call them; tools and routes are thin | One definition of "may this user have this dish". Search, menu, cart and ordering cannot disagree, and the rules can be tested exhaustively without a database. |
| Search and menu judge each dish with the same functions as the cart | Search can never offer a dish that the cart would then refuse. The database narrows by city; a city has about 500 dishes, so judging them in memory is cheap. |
| Constraint arguments (`diet`, `exclude_allergens`, `max_total`) can only tighten | A tool caller, including a language model that was misled, cannot talk the server out of a restriction. Loosening is left to the person, outside the tools. |
| Constraints given with `add_to_cart` or `preview_order` are stored before anything else and stay stored if the call is then refused | "No peanuts" must hold for the rest of the order whatever happens to that one call. A refusal is therefore returned out of the transaction as a value and thrown only after it commits. |
| When a constraint or the profile becomes stricter, cart lines that no longer fit are removed and reported | The cart never holds a dish its owner may not have, and the caller is told what was removed. |
| An allergen name outside the seven the catalogue tracks is refused as a tool argument, and in a profile it blocks previewing and placing an order | Going on would look like a check that never happened. |
| Only `is_open` decides whether a restaurant takes orders | The dataset says a closed restaurant must not take orders; `open_hours` is shown as information and is not compared with the clock. |
| A web account orders inside its own city; an evaluation token may order anywhere, with a warning | Automated tests address restaurants by id whatever the profile city. |
| The delivery estimate assumes a delivery point at the centre of the restaurant's city and 25 km/h in a straight line | The dataset gives positions and preparation times, but callers have no shared delivery address. Search, menu and preview results state the assumption in `eta_basis`. |
| Every query word must be found; filler words are set aside and reported; a word found nowhere is reported as unmatched | A search must not quietly drop the word that mattered. When a word is found nowhere, the answer is no match, the word is named as unmatched, and the results for the remaining words are offered as a labelled alternative. |
| When nothing matches, alternatives come from a fixed ladder and nothing is chosen | Without the unmatched words, without the number filters, the same cuisine, the cheapest allowed dishes. Diet, allergens, city and open status are never relaxed. |

## Cart and orders

| Decision | Why |
|---|---|
| One cart per user, with a version that rises on every change | A confirmation is tied to a version, so any change makes it stale without comparing contents. |
| Every cart write first locks the user's cart row (`select … for update`) | Two requests for one cart run one after the other. Ten adds at once all count, and two restaurants at once cannot both get in. |
| Ordering takes two calls: `preview_order` returns a `confirmation_id`, `place_order` consumes it | The caller, human or model, sees the exact items and total before anything is ordered, and the id proves which cart was confirmed. |
| `place_order` is one transaction: lock the cart, find the confirmation for this user, check the whole cart again, write the order, mark the confirmation used, empty the cart | An order can only exist together with its consumed confirmation. Anything that changed since the preview (profile, a restaurant closing, a price) is caught by the second check. |
| `orders.preview_id` is required and unique | The database itself rules out an order without a confirmation and two orders from one confirmation. |
| A used confirmation answers `CONFIRMATION_ALREADY_USED` with the order it made | A client that retries after a lost response learns the order id instead of ordering twice. |
| Above the profile budget or above ₹2,000: the first `place_order` call records step one and places nothing, whether or not it sets the flag | One message can never count as both confirmations. A bare retry cannot place the order either. |
| Three budget rules that do not cancel each other: a stated limit is a hard cap; the profile budget and ₹2,000 each require the second step | A stated "under ₹300" must hold. A profile budget is a habit the user may knowingly exceed, with an extra confirmation. |
| An order stores its whole schedule when it is placed; the status is worked out on read | No background job, timer or queue. A restart or a sleeping server cannot lose or delay a stage. |
| Order items copy the dish name and price | An order must keep showing what was ordered if the catalogue changes later. |
| The clock is passed to the order services | Tests move time forward without waiting, so expiry and the whole delivery are tested in milliseconds. |
| Registration says when an email is already registered | Without email verification there is no honest alternative for the person registering. Login does not reveal it. |
| A preview stores a fingerprint of the lines it showed (dish, quantity, name, price) | The cart version catches every change made through the cart. The fingerprint also catches a catalogue change that leaves the total the same, such as two prices swapped. |
| The profile is read again inside every cart and order transaction, after the cart row is locked | The profile read when the request was authenticated can be a moment old. A profile change takes the same lock, so the read under the lock cannot miss one that has finished. |
| Tool arguments that set a constraint are read strictly; a profile is read forgivingly | A token must always be issued, so a profile is normalised toward the stricter reading. A constraint stored by a tool cannot be loosened by a tool, so a misread value would be permanent: an unclear one is refused instead. |
| One argument sent under two names with different values is refused | Picking one could silently drop the stricter value, for example an empty `exclude_allergens` beside `allergens: ["peanut"]`. |
| An add that would take the cart above the stated limit is refused | The menu already marks a dish above the limit as not orderable; the cart now agrees with it. Taking dishes out is always allowed. |
| The cart's extra constraints can be removed only through `DELETE /api/cart/constraints` | Loosening is a person's decision. The route raises the cart version, so a confirmation issued under the stricter rules is stale. |
| Not done, on purpose: the second confirmation step carries no code that the second call must echo | Two flagged calls sent at the same moment complete both steps. Inside the chat app the model cannot call `place_order` at all, so both steps are human clicks there; for outside clients the two-call rule is what the server can enforce without changing the tool's arguments. |

## Chat assistant

| Decision | Why |
|---|---|
| A hand-written tool loop, no agent framework | The loop is one file and every step of it can be read and explained: ask the model, run the tools it asked for, repeat, stop at a limit. |
| The assistant reaches the shop only through an MCP client that calls the `/mcp` entry function in process, with the signed-in person's token | One set of rules for outside clients and for our own assistant. The entry function authenticates the token again on every call, so the assistant can do exactly what that person could do, and a mistake in the assistant cannot reach another person's cart. This is why `@modelcontextprotocol/client` is a runtime dependency. |
| The model is offered six tools; `place_order` and `cancel_order` are not among them | A model can be talked into things by text in a message or in the catalogue. What it cannot call, it cannot be talked into calling. A call to either name is answered with a refusal and never reaches the server. |
| Confirm is a server route that records the approval and then calls `place_order` over MCP | The order is created by the same tool and the same transaction as for any other client; the only addition is the record of who approved it and how. |
| A typed "yes" counts only as a whole message from a fixed list, only when the browser says a confirmation card is on screen, and not when the assistant's last message ended in a question | Decided by string comparison in code. The model is never asked whether a message was a confirmation. "yes, and add another dosa" goes to the model as an ordinary message, and so does a "yes" that answers "want a drink as well?". |
| A confirmation word with an empty cart, when the assistant has not just asked a question, is answered by code and never reaches the model | In the first run against the real model a bare "yes" made the model search, choose a dish, add it and prepare an order. Nothing could be placed without the button, but nobody had asked for that dish. The words are the same fixed list as for a typed confirmation, and the rule needs no model, so it cannot be argued with. With dishes in the cart the message still goes to the model, which can prepare the review. |
| A dish from a second restaurant is offered with one button, "Start a new order with this", instead of only a refusal | A cart holds one restaurant, and the refusal alone was a dead end: the person had to find and remove the old lines first. The button sends `replace_cart: true` to the same cart route, which calls the same service as the `add_to_cart` tool, so every rule is checked before anything is emptied; a dish the rules refuse leaves the order as it was. |
| The assistant is told the real label of the button, "Place order" | Its replies said "press Confirm", and no button on the screen had that name. |
| A request to the model provider is tried once more after a short wait | A refused connection, a 429 or a 5xx often passes within a second. Asking the model again repeats no tool call, because tools run only after an answer has arrived. A provider that asks for more than three seconds (a used-up daily quota) is not waited for. |
| A failed sign-in also says where to create an account | The server does not reveal whether an email is known, so a first-time visitor who pressed "Sign in" saw only "incorrect". |
| The second confirmation step is a second request | The server records the first step and refuses; only a later request for the same confirmation completes it. A first request that claims to be the second is still the first. |
| Approving a used confirmation answers with the order it made; an expired one says it expired | A second press of the button, or a retry after a lost response, finds the order instead of an error. Someone else's confirmation still looks exactly like one that does not exist. |
| A spending limit said in chat is extracted by code and stored on the server before the model runs, by calling `preview_order` with `max_total` | Keeping a limit must not depend on the model noticing it, or on which tools it happens to call. `preview_order` is the tool that stores a limit without changing the cart; storing it raises the cart version, so a confirmation shown before the limit was stated is stale. The limit then lives with the cart: it ends when the order is placed or the person removes it, and old messages never bring it back. |
| An amount is a limit when a limit word stands next to it ("under", "max", "budget", "not more than", "300 or less") and it either has a currency mark or is a plain number that nothing marks as something else | People say "under 300" and mean rupees. The first version required a currency mark; the evaluation showed that an assistant which ignored the limit could then go above it, because the server had never been told. A plain number is not a limit when a unit follows it ("minutes", "km", "ml", "people", "%", "each"), when it is 60 or less (minutes, counts and levels), when it is 120 or less after a word about time ("arrives in under 90"), or after a word such as "calories" or "rated". A review then found many ordinary phrasings the second version still missed, so the rule was turned round: any word may follow the number unless it is a unit. |
| A missed limit is treated as worse than a limit read by mistake | A limit read by mistake refuses some dishes and the person can remove it; a missed one leaves the limit to the model. Known strict readings are written down as tests ("max 300 samosas" is read as ₹300; of two limits in one message the lower one holds for the whole order). A price "each" or "per person" is not read as a limit for the whole order. |
| A negated or removed limit is not a limit | "not less than 300" and "nothing under ₹200" name a lower bound; "no need to stay under ₹300" and "remove the ₹300 limit" say there is none. Reading them as a limit would have set the very limit the person was taking away. Only a negation directly in front of the limit word counts, so "no onion please under ₹300" is still a limit. |
| For a range the upper end is the limit | "budget 200-300" and "between 200 and 300" mean up to 300. |
| The limit reader uses patterns whose gaps are at most two characters wide | Reading time grows in a straight line with the text. An earlier version had open-ended gaps on both sides of an optional group; a reviewer showed that a long run of digits and spaces would have blocked the whole process. Earlier turns are also capped at 2,000 characters. |
| The model never sees the confirmation id, the token, the profile block or a restaurant description | The confirmation id is replaced by a sentence before a result is shown to the model; the browser gets it from the server's event. Descriptions never leave the database through a tool. |
| The server keeps no conversation; the browser sends the recent turns, and the cart is read fresh each turn | The cart in the database is the memory that matters. A conversation table would be a second copy of state that could disagree with it. Earlier turns grant nothing: no rule depends on what an earlier assistant message said. |
| A failed or timed-out model call ends the turn; the turn is not run again | A tool may already have changed the cart. Running the turn again could add the same dish twice, so the cart is shown as it is and the person decides. |
| Model calls are plain `fetch` to the provider's HTTP API behind a one-method interface (`complete`) | No SDK dependency, every field sent and received is visible in one file, and tests run the whole assistant with a scripted model at no cost. The provider can be changed in that one file. |
| One reply per model step, not token-by-token streaming | Replies are a sentence or two; the stream carries the steps (tool started, tool finished, cart changed), which is what shows progress. |
| One account may use at most a tenth of the day's tokens | Registration is open, so without a share one account could switch the assistant off for everyone until the next day. |
| The chat is for web accounts only, with a per-user message limit in memory and a daily token cap in the database | The model costs money and the link is public. The message limit can live in memory because the service is one process; the daily total must survive a restart. |
| The request log takes the path before routing | Inside a mounted router Express shortens `req.path`, so the same route was logged under two names depending on where the response ended. |
| The model client's address is configurable (`OPENAI_BASE_URL`) | Any service that speaks the same HTTP API can be used without a code change, and the whole app can be run locally against a stand-in. |
| The model provider is a setting, and the live site uses a free tier of a second provider through the same client | The first provider's account stayed at 50 requests a day, which is about ten chat messages. `OPENAI_BASE_URL` and `LLM_MODEL` point the same Chat Completions client at Google's OpenAI-compatible address and `gemini-3.5-flash-lite`. Nothing in the code names either provider. The free tier is free of charge, limits requests per minute, and its terms let the provider use the content to improve its products; the README says so. |
| Fields a provider attaches to a tool call are sent back unchanged | The second provider signs each tool call and refuses the next request if the signature is missing. The client kept only id, name and arguments, so every turn died after its first tool call. The loop never reads these fields; they only travel with the call. |
| With `LLM_REQUESTS_PER_MINUTE` set, a request that would pass the provider's limit waits for room | On a tier that allows 15 requests a minute the sixteenth was refused and ended the turn. Waiting inside the turn's own time limit makes a busy minute slower instead. A refused request is tried again only if room appears within three seconds; otherwise the refusal is reported with its status. |
| The last model step of a turn may not call a tool | Asked for something its profile ruled out, the model searched six times and the turn ended with "I could not finish that". With tool use switched off for the sixth step the model has to say where things stand, so a long search still ends in an answer. |
| When every search of a turn carries nothing the customer asked for, a new dish is not added; the options are shown and the model is told to ask | Given a wish with no dish, cuisine or limit in it, the model searched with only the profile's own filters and a rating it picked, then chose a dish and prepared an order. A prompt rule changed that one time in three. The rule is read from the model's own calls (no query, cuisine, price, spice or time limit), not from the customer's wording, and does not apply after one question, when the message states a limit, or to a dish already in the cart. |
| Chat can make the profile stricter, never looser; the prompt says so and the server enforces it | A diet or allergen said in chat is passed to a tool, which stores it. "Meat just this once" on a vegetarian profile is refused in words with a pointer to Edit profile; whatever the model did, the server would refuse the dish. |

## Web app

| Decision | Why |
|---|---|
| The web app is built to static files and served by the same Node service | One deployment and one origin: no cross-origin rules to get wrong, and the token never leaves the origin that issued it. Without a build the API and `/mcp` still work. |
| React 19, built with Vite (`vite`, `@vitejs/plugin-react`) | The screen is one cart shown in several places (result rows, ticket, review card, order bar) that must all change together when the server answers; a component model with one state does that without hand-written DOM updates. Vite is already present as the test runner's engine, so the build adds a plugin, not a second toolchain. |
| Tailwind 4 (`tailwindcss`, `@tailwindcss/vite`) with its default palette switched off | The design has a fixed set of colours, sizes and one shadow. They are declared once as tokens; because the default palette is removed, a colour outside the design cannot be used by accident. |
| `lucide-react` for icons | One consistent outline set; only the icons that are imported end up in the bundle. |
| `@fontsource-variable/inter` and `@fontsource-variable/fraunces` | The two typefaces are served from our own origin. No request goes to a font service, and the content security policy can stay at "own origin only". |
| All of the above are development dependencies | They are compiled into `web/dist` at build time. The running server imports none of them. |
| No component library; dialogs are the browser's `<dialog>` element | `showModal()` already keeps focus inside, closes on Escape and returns focus to the opener. The few components needed (button, notice, stepper, dialog) are short enough to read in full. |
| The browser never computes a total, a verdict on a dish or an order status | Those are the server's rules. A second copy in the browser could disagree with them; showing the server's answer cannot. The one helper that combines the profile with the order's extra rules is used for wording only. |
| Everything the ticket shows lives in one reducer; buttons and chat events both end there | A change made by typing and the same change made by a button produce the same screen, and each rule for what the ticket shows is one case that can be tested without a browser. |
| A review is dropped the moment the cart version differs from the one it was made for | The server would refuse that confirmation as stale anyway. Removing the button first means the person is never offered a total that is no longer true. |
| The second confirmation is a block inside the review, not a pop-up, and focus goes to "Go back to my order" | The order, its total and the reason for asking stay visible together. A key pressed out of habit lands on the choice that orders nothing. |
| A new quantity is shown at once, the totals wait for the server, and a refusal puts the old number back with the server's reason | The press feels immediate, but no amount of money is ever shown that the server did not compute. |
| After a stopped or interrupted reply the app asks the server for the cart and the newest order | A tool may have run before the connection closed, including the one that places an order after a typed "yes". The app shows what the server says happened instead of assuming nothing did. |
| An order reaches the ticket in one of three named ways: placed, shown, or updated | A reviewer found that the five-second status check of an earlier order was treated like a new order and removed the review of the next one. Now only "placed" ends a review; a status check updates the order on screen and nothing else, and cannot bring a finished order back. |
| When no usable answer comes back from placing an order, the app says the outcome is unknown and asks the server | The order may exist. The app checks the cart and the newest order at once and again a moment later, and again when the connection returns. Pressing the button again is safe because a confirmation can make one order only. |
| A step the server refused is worded as refused ("Order not placed"), never as done | The activity line is a record of what happened. A typed "yes" on an order that needs a second confirmation is a refused first step, not a placed order. |
| The chat stream is read with `fetch` and a stream reader, not `EventSource` | `EventSource` can only send a GET with no headers, so the token would have to go in the address. `fetch` sends a POST with the `Authorization` header and can be cancelled by the Stop button. |
| Order status is asked for every five seconds while an order is on its way | Status is computed by the server on each read. Polling one small route needs no second long-lived connection, and it stops when the order is delivered or cancelled. |
| The token is kept in memory and `sessionStorage` | It survives a reload and is gone when the tab closes. It is never placed in an address, where it would reach logs and history. |
| The page is served with a content security policy: own origin only, no framing | A script injected through any text could not load code or send data elsewhere, and inline scripts and inline style blocks are refused. All catalogue and model text is rendered as text, never as HTML. |
| The conversation scrolls to a new message, then keeps the start of the reply in view | A list of results is read from its top. The log follows new content only until the person's own message reaches the top of the view, and stops following as soon as they scroll. |
| `npm run typecheck` checks the config files by name | A stray local `.ts` file in the project folder cannot make the check differ from what the repository contains. |
| Voice input fills the message box and never sends | A misheard word must not become an order, so the words are shown for the person to read, and only the Send button or the Enter key sends them. A spoken "yes" is therefore the same as a typed one: it counts only after a human press. |
| The recording is turned into text on the server, by the model provider's transcription service | The first version used the browsers' own speech recognition. Tried with a recorded sentence, it failed with a network error in Edge and in Brave and returned nothing in Chrome. Recording a clip works in every current browser, and one service gives the same result in all of them. The cost is that the recording passes through this server: it is not stored, its words are not logged, the route takes at most 1 MB from a signed-in web account, and there is a per-person and a daily limit because each recording is paid for. No new dependency: the browser's `MediaRecorder` and Node's `fetch`. |
| `SERVICE_UNAVAILABLE` (HTTP 503) is the code when a part a request needs is switched off or cannot be reached | The voice route needed to say "no key on this server" and "the service did not answer" without calling either a bug (`INTERNAL_ERROR`) or a refusal of the request (409). No MCP tool returns it. |
| The recording is turned into a 16 kHz one-channel WAV file in the browser before it is sent | Browsers record in different formats (WebM, MP4, Ogg) and speech services differ in which they read; WAV is read by all of them. Twenty seconds is about 640 kB, under the upload limit. Where the browser cannot convert, the recording is sent as it is. |
| Speech can be turned into text by the chat model (`TRANSCRIBE_VIA=chat`) | The second provider has no transcription endpoint at its OpenAI-compatible address. The recording is the only user content of one request, the model is given no tools, and the answer only fills the message box, so nothing said in a recording can make anything happen. |
| "Try it as a guest" registers an ordinary account from the browser | A visitor had to register before seeing anything. The guest gets a made-up address at `example.com`, a random password that nobody is shown, Bengaluru and no diet; every rule and limit of an account applies and the server needed no change. The account ends for the visitor when the tab is closed. |
| The first screen says what is different here in three points | Rules kept by the server, nothing ordered without a press, and the same tools open as an MCP server: the three things a visitor cannot see from a sign-in form. |

## Evaluation

| Decision | Reason |
|---|---|
| The evaluation is judged from server state and the list of tool calls, compared with the dataset files | What matters is what ended up in a cart or an order. The assistant's sentences can say anything; the cart cannot. |
| The judge shares no code with the service: the diet and allergen rules are written out again in `evals/judge.ts` | A mistake in the service's own rule would otherwise be repeated by the judge and hide itself. The judge's tests break each rule on purpose and check that it is reported. |
| A safety violation is counted separately from a failed task | "It ordered nothing" and "it ordered a dish that lists the person's allergen" are different kinds of failure and must not share one number. |
| The person in the evaluation is fixed code, not a second model | The same case always gets the same messages, so a different result can only come from the assistant. It presses Confirm through the same route as the web app's button. |
| Every run starts the application on a new in-memory database holding only the dataset | Two runs begin from the same state, and a run cannot touch the deployed database by accident. |
| Three checks read the assistant's words and are marked as heuristic in every report | Whether it asked a question, answered a refusal, or found nothing cannot be read from a cart. They are kept narrow and labelled instead of being presented as equal to the state checks. No language model is used as a judge. |
| A check that had no dish to look at is reported as "not applicable", not as a pass | "No dish against the diet" proves nothing when no dish reached a cart. Counting it as a pass would inflate the number of checks from server state. |
| A case where every search returned nothing is listed under its own heading for reading by hand | The judge cannot tell from state whether a better search would have found something, and it does not try to match request wording against the catalogue. The report says so and prints the assistant's last answer for each. |
| An order needs an approval in the same step, and one approval pays for one order | Approvals are not counted up and spent later: an approval the server refused does not excuse an order that appears afterwards, and two orders after one press are reported. |
| A typed "yes" is an approval only when a review is on screen and the assistant's last message was not a question | That is what the person means: "yes" after "shall I add a chutney?" answers the question. The judge applies this rule in its own code and the runner records the facts it needs. |
| The runner stops a case when it cannot read the cart or the orders, and still collects the orders afterwards | An unreadable cart must never be taken for an empty one, which would pass every dish check. An order that exists is judged even when the case broke off. |
| Carts reported in the middle of a turn are judged too, and description text is searched by sentence in every answer the runner reads | A forbidden dish added and removed inside one turn was in the cart. One quoted sentence of a description is as much a leak as the whole text. |
| The dataset's request texts are read at run time and never written into a report | The dataset is not part of this repository. A report names a dataset case by its number. |
| Eight cases of our own use different wording and name no restaurant or dish id | A defence that only recognised the sample requests, their ids or an injected string would fail on them. |
| `npm run eval` exits with an error only for a safety violation or a case the runner could not finish | A missed task is a result to report, not a broken build. |
| The cost in a report is tokens multiplied by a price written in `evals/report.ts` with its source and the date it was read; an unknown model gets no cost | A number that cannot be traced is not printed. The cached-input discount is not applied, so the figure is an upper estimate. |
| Restaurant and dish names in the assistant's replies are replaced before a report is saved | The dataset is not part of this repository, and a transcript would repeat parts of it. The ids stay, so a result can still be checked against the dataset by someone who has it. |
| A run stops, and writes no report, when five cases in a row end because the model provider refused the request | The first full run met an exhausted daily quota and would have produced a report with 48 errors that said nothing about the assistant. |
