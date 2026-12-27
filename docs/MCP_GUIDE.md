# Connecting to the MCP server

The client walk-throughs on this page were run against the live server on 24 December 2026, and the one with MCP Inspector on 27 December, with the clients and versions named in each section.

**Added on 25 December 2026 and live since that day (commit `b140260`):** the typed result schemas, `GET /api/restaurants`, the delivery point (`lat`/`lng` on the token request, `location` on the profile), the order event stream, `/api/preferences`, `listed_allergens` on cart lines and the `REPLACE_CART_NOT_APPLIED` warning. They were checked on the live server that day with plain HTTP requests from a script, not again with each client named below; the automated tests named in their sections cover them.

- **Server:** `https://twiggy-genie-5m8v.onrender.com`
- **MCP endpoint:** `POST https://twiggy-genie-5m8v.onrender.com/mcp` (Streamable HTTP, stateless, JSON responses)
- **Authentication:** `Authorization: Bearer TOKEN`. Without a token the answer is `401`.

The server runs on a free instance that sleeps when idle. The first request after a pause can take longer than ten seconds while it wakes; use a generous timeout for the first call, or call `GET /healthz` first.

## 1. Get a token

A token belongs to a new user with the profile you send. The diet and allergens in that profile are then enforced on every tool call. The city is where a search looks unless the call names another one; a token from this endpoint may order from a restaurant in any city and is told so in a warning, while a web account orders only in its own city.

```bash
curl -s -X POST https://twiggy-genie-5m8v.onrender.com/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# {"token":"..."}
```

| Field | Values |
|---|---|
| `diet` | `veg`, `jain`, `eggetarian`, `nonveg` |
| `allergens` | any of `peanut`, `tree_nut`, `dairy`, `gluten`, `soy`, `egg`, `shellfish` |
| `city` | a city of the catalogue, for example `Bengaluru`, `Mumbai`, `Delhi`, `Pune`, `Hyderabad`, `Chennai` |
| `budget` | rupees; an order above it needs a second confirmation |
| `lat`, `lng` (optional) | a delivery point for this user, also read as `latitude`/`longitude` or as `location: {lat, lng}`. It is kept, rounded to three decimals, when it lies within 60 km of the centre of the token's city; anything else is ignored. Delivery estimates for restaurants in that city are then measured to it, and `eta_basis` says so. Without it they are measured to the centre of the restaurant's city. |

Unusual spellings are normalised, never rejected. An allergen outside the seven names cannot be checked against the catalogue, so ordering is blocked for that user and the tools say why.

## 2. Plain HTTP

Each call is one JSON-RPC request. No session and no `initialize` step is required; clients that send `initialize` first are served too.

```bash
# List the tools
curl -s -X POST https://twiggy-genie-5m8v.onrender.com/mcp \
  -H "Authorization: Bearer TOKEN" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

# Call a tool
curl -s -X POST https://twiggy-genie-5m8v.onrender.com/mcp \
  -H "Authorization: Bearer TOKEN" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_menu","arguments":{"restaurant_id":"R001"}}}'
```

The result of a tool is in `result.structuredContent` (the same JSON is in `result.content[0].text`):

```json
{ "ok": true, "restaurant": { }, "dishes": [ ], "orderable_count": 0, "warnings": [], "profile": { } }
```

A refusal has `result.isError: true` and always this shape:

```json
{
  "ok": false,
  "error": {
    "code": "CONFIRMATION_INVALID",
    "message": "This confirmation_id is not valid.",
    "retryable": false,
    "details": {},
    "next_step": "Call preview_order to get a confirmation for the current cart."
  }
}
```

## 3. A whole order in Python (`requests` 2.34.2)

```python
import requests

BASE = "https://twiggy-genie-5m8v.onrender.com"

# 1. A token for a new user with this profile. The first request may take a while if the server was asleep.
token = requests.post(
    BASE + "/api/eval/token",
    json={"diet": "veg", "allergens": ["peanut"], "city": "Bengaluru", "budget": 500},
    timeout=90,
).json()["token"]
headers = {"Authorization": "Bearer " + token}


def tool(name, arguments=None):
    """Calls one tool and returns its result as a dictionary."""
    reply = requests.post(
        BASE + "/mcp",
        headers=headers,
        json={"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": arguments or {}}},
        timeout=30,
    ).json()
    return reply["result"]["structuredContent"]


# 2. Find a restaurant, read its menu, and take the first dish this user may order.
restaurant = tool("search_restaurants", {"query": "dosa"})["restaurants"][0]
menu = tool("get_menu", {"restaurant_id": restaurant["id"]})
dish = next(d for d in menu["dishes"] if d["orderable"])
print("dish:", dish["name"], dish["price"])

# 3. Cart, preview, order. Nothing is ordered until place_order gets the confirmation id.
cart = tool("add_to_cart", {"dish_id": dish["id"]})
preview = tool("preview_order")
print("total:", preview["total"], "second confirmation needed:", preview["requires_second_confirmation"])
order = tool("place_order", {"confirmation_id": preview["confirmation_id"]})
print("order status:", order["status"])

# 4. Track it, then cancel it.
print("tracked:", tool("track_order", {"order_id": order["order_id"]})["status"])
print("cancelled:", tool("cancel_order", {"order_id": order["order_id"]})["status"])
```

The run on 24 December 2026 printed the dish and its price, the same amount as the total with no second confirmation needed, and then `order status: PLACED`, `tracked: PLACED`, `cancelled: CANCELLED`.

## 4. The Python MCP SDK (`mcp` 2.4.0)

```python
import asyncio

import httpx2
import requests
from mcp import Client

BASE = "https://twiggy-genie-5m8v.onrender.com"


class Bearer(httpx2.Auth):
    def __init__(self, token):
        self.token = token

    def auth_flow(self, request):
        request.headers["Authorization"] = "Bearer " + self.token
        yield request


async def main():
    token = requests.post(BASE + "/api/eval/token", json={"diet": "veg", "city": "Pune"}, timeout=90).json()["token"]
    async with Client(BASE + "/mcp", auth=Bearer(token)) as client:
        tools = await client.list_tools()
        print([tool.name for tool in tools.tools])
        result = await client.call_tool("search_restaurants", {"query": "paneer"})
        print(len(result.structured_content["restaurants"]), "restaurants")


asyncio.run(main())
```

The SDK's `auto`, `legacy` and `2026-07-28` connection modes were each checked with a tool call.

## 5. An MCP client that takes a configuration file

A client that reads the common `mcpServers` configuration connects with a URL and one header. This was run with a coding agent as the client (Claude Code 2.1.358): given only this configuration, it searched, filled a cart, previewed and placed an order through the tools, and stopped to ask when a preview said a second confirmation was required.

```json
{
  "mcpServers": {
    "twiggy": {
      "type": "http",
      "url": "https://twiggy-genie-5m8v.onrender.com/mcp",
      "headers": { "Authorization": "Bearer TOKEN" }
    }
  }
}
```

## 6. MCP Inspector (`@modelcontextprotocol/inspector` 2.13.0)

The official inspector calls the server without any code. Its command-line mode takes the address, the transport and the header:

```bash
# The tools and their schemas
npx @modelcontextprotocol/inspector --cli https://twiggy-genie-5m8v.onrender.com/mcp \
  --transport http --header "Authorization: Bearer TOKEN" --method tools/list

# One tool call; repeat --tool-arg for each argument
npx @modelcontextprotocol/inspector --cli https://twiggy-genie-5m8v.onrender.com/mcp \
  --transport http --header "Authorization: Bearer TOKEN" \
  --method tools/call --tool-name add_to_cart --tool-arg dish_id=D0001 --tool-arg quantity=2
```

Run on 27 December 2026 against the live server, with a token for a vegetarian profile with a peanut allergen: `tools/list` returned the eight tools, each with an input schema and an output schema. One order was then made with `tools/call` alone: `search_restaurants` with `max_price=200`, `get_menu` for the first restaurant, `add_to_cart` with `quantity=2` (total 374), `preview_order` (no second confirmation needed), `place_order` without an id (refused, `CONFIRMATION_REQUIRED`), `place_order` with the `confirmation_id` (`PLACED`), `track_order` (`ACCEPTED`) and `cancel_order` (`CANCELLED`).

Without `--cli` the same package opens the inspector's page in a browser; there the transport is "Streamable HTTP" and the token goes into a header named `Authorization`. Only the command-line mode was run here.

## The order of calls

| Step | Tool | Notes |
|---|---|---|
| 1 | `search_restaurants` | Restaurants with at least one dish the user may order, in the profile's city unless `city` is given. With no match it says why and lists labelled alternatives. |
| 2 | `get_menu` | Every dish with `orderable` and, when it is not, `blocked_reasons`. |
| 3 | `add_to_cart` | `{dish_id, quantity?, mode?}`. `mode: "set"` with `quantity: 0` removes a dish. A dish that breaks a rule is refused with the reason. A cart holds one restaurant: a dish from another one is refused with `CART_RESTAURANT_MISMATCH`, and `replace_cart: true` then starts the order again at that dish's restaurant (ask the person first). For a dish of the restaurant already in the cart, and for a removal, `replace_cart` empties nothing: the other dishes stay and the result carries the warning `REPLACE_CART_NOT_APPLIED`. |
| 4 | `view_cart` | The cart with prices and total from the database. |
| 5 | `preview_order` | Returns `confirmation_id`, `total` and `requires_second_confirmation`. Valid ten minutes, for exactly this cart. |
| 6 | `place_order` | `{confirmation_id}`. When a second confirmation is required the first call answers `SECOND_CONFIRMATION_REQUIRED`; ask the person again, then call with `second_confirmation: true`. A repeated call answers `CONFIRMATION_ALREADY_USED` with the id of the order that exists and makes no second one. |
| 7 | `track_order` | `{order_id?}`: status, stages reached, minutes remaining. Without `order_id` it returns the caller's most recent order (or `NOT_FOUND` when they have none). An id that matches nothing is `NOT_FOUND`, never another order. |
| 8 | `cancel_order` | `{order_id}`: possible until the order is out for delivery. |

Restaurant ids look like `R001`, dish ids like `D0001`. No tool accepts a delivery address, and no tool returns a restaurant's free-text description.

## Result schemas

Each tool publishes its own `outputSchema` in `tools/list`: the fields of its result with their types and, where the meaning is not obvious, a description. This section and the next are checked by the automated tests named in them; they were added after the live run of 24 December described above.

| Tool | Fields of a success |
|---|---|
| `search_restaurants` | `restaurants` (each with `matching_dishes`), `total_count`, `city`, `constraints_applied`, `eta_basis`, and `ignored_query_words` when words of the query were set aside; when nothing matched also `reasons`, `alternatives`, `suggestions`, `available_cuisines`, `unmatched_query_words` |
| `get_menu` | `restaurant`, `dishes` (each with `orderable` and `blocked_reasons`), `dish_count`, `orderable_count`, `constraints_applied`, `eta_basis` |
| `add_to_cart`, `view_cart` | `restaurant`, `items` (each with `dish_id`, `name`, `unit_price`, `quantity`, `line_total`, `listed_allergens`), `total`, `currency`, `cart_version`, `constraints`, `within_profile_budget`, `within_stated_limit`, and `removed_items` when a tightened constraint took dishes out |
| `preview_order` | `confirmation_id`, `expires_at`, `restaurant`, `items`, `total`, `currency`, `eta_minutes`, `eta_basis`, `cart_version`, `checks`, `requires_second_confirmation`, `second_confirmation_reasons` |
| `place_order`, `track_order`, `cancel_order` | `order_id`, `status`, `total`, `currency`, `restaurant`, `items`, `placed_at`, `estimated_delivery_at`, `eta_minutes`, `timeline`, `can_cancel`, `channel`, and `cancelled_at` once cancelled |

Every schema also describes what all results share: `ok`, `warnings`, `profile`, `ignored_arguments` and, for a refusal, `error` with `code`, `message`, `retryable`, `details` and `next_step`.

How to read them:

- Money (`price`, `unit_price`, `line_total`, `total`, `max_total`, `budget`) is an integer number of rupees. Times (`expires_at`, `placed_at`, `estimated_delivery_at`, `cancelled_at`, `timeline[].at`) are ISO 8601 strings in UTC.
- `listed_allergens` on a cart line (in `add_to_cart` and `view_cart` results, and in `GET /api/cart`) holds the allergens the dish declares, as on a search or menu row. An empty list means no allergen is listed for the dish, not that none is present. The items of a preview and of an order do not carry it.
- `status` is one of `PLACED`, `ACCEPTED`, `PREPARING`, `OUT_FOR_DELIVERY`, `DELIVERED`, `CANCELLED`. Codes of errors, warnings and reasons are typed as strings, because new ones may be added.
- A result is either a success or a refusal, so only `ok` is required. Read `ok` first: when it is `true` the fields of the table are present; when it is `false`, `error` is.
- The schemas are open: every object allows fields that are not described. A client that validates results against the schema keeps working when a field is added.

The server itself only checks that a result is an object with a boolean `ok`. That each schema fits what its tool really returns is checked in `tests/mcp-output-schemas.test.ts`: real successes and refusals of the tools are validated against the published schemas, and a whole order is run through the official TypeScript client (`@modelcontextprotocol/client` 2.6.0), which validates every successful result against the schema by itself.

## Search over REST

`GET /api/restaurants` answers a search without the MCP envelope. It takes the arguments of `search_restaurants` in the query string and returns exactly the body that tool returns for them, because it calls the tool's own code; the other spellings described below are read the same way. It needs the same bearer token.

```bash
curl -s "https://twiggy-genie-5m8v.onrender.com/api/restaurants?query=dosa&veg_only=true&max_price=200&min_rating=4&max_eta_minutes=45" \
  -H "Authorization: Bearer TOKEN"
# {"ok":true,"restaurants":[...],"total_count":...,"city":"Bengaluru","constraints_applied":{...},"warnings":[],"profile":{...}}
```

- Filters: `query`, `city`, `cuisine`, `max_price`, `min_rating`, `max_eta_minutes`, `price_band`, `min_spice_level`, `max_spice_level`, `open_only`, `limit`, and the constraints `diet`, `veg_only`, `jain_only`, `exclude_allergens` (one comma-separated value, or the parameter repeated) and `max_total`.
- The profile's diet and allergens always apply. A constraint in the query string can only tighten them: `diet=nonveg` on a vegetarian profile changes nothing.
- A success answers `200`. A refusal has the error shape shown above with an HTTP status: `400` for an invalid value, `401` without a valid token.

Checked in `tests/commerce-routes.test.ts`.

## Following an order live

`GET /api/orders/{order_id}/events` sends the status of one order as server-sent events: once on connect, and again whenever it changes. It reads only; it is what the web app's order ticket follows. `track_order` and `GET /api/orders/{order_id}` answer the same order as a single response.

```bash
curl -N https://twiggy-genie-5m8v.onrender.com/api/orders/ORDER_ID/events \
  -H "Authorization: Bearer TOKEN"
```

```
id: PLACED:30
event: status
data: {"id":"PLACED:30","order":{"order_id":"...","status":"PLACED","eta_minutes":30,"timeline":[...],"can_cancel":true}}

: waiting

id: ACCEPTED:28
event: status
data: {"id":"ACCEPTED:28","order":{"order_id":"...","status":"ACCEPTED","eta_minutes":28,"timeline":[...],"can_cancel":true}}
```

(The order is shortened here and the numbers are an example.)

- **Authentication.** The same `Authorization: Bearer TOKEN` header as everywhere else; a token from `/api/eval/token` and a web account's token both work. The token is never put in the address, which is why the browser's `EventSource` cannot be used: read the stream with `fetch`, `curl -N` or any HTTP client that can set a header.
- **Before the stream starts** the answer is an ordinary JSON error: `401` without a valid token; `404` (`NOT_FOUND`) for an order id that does not exist and, identically, for another user's order; `429` (`RATE_LIMITED`) when too many streams are open (see below).
- **`status` event.** `data` is `{"id": ..., "order": {...}}`. `order` has the fields of a `track_order` result without the envelope: `order_id`, `status`, `total`, `currency`, `restaurant`, `items`, `placed_at`, `estimated_delivery_at`, `eta_minutes`, `timeline`, `can_cancel`, `channel`, and `cancelled_at` once cancelled. Every event carries the whole order, so a client needs no other request.
- **`id`.** The event's `id:` line and the `id` inside `data` are the same text: the status and the minutes remaining, for example `PREPARING:17`. Two events with the same id say the same thing. The server sends an event only when the id differs from the last one it sent on that connection, so a new event arrives when the status changes or the minutes remaining change.
- **Reconnecting.** Every connection starts with the order as it stands. The server does not read `Last-Event-ID`; a client that reconnects compares the id of the first event with the last one it applied and drops a repeat.
- **`error` event.** `data` is `{"code", "message", "retryable"}`, with no `id:` line, and the server ends the stream after it. `UNAUTHENTICATED` means the token no longer works: it is checked again each time the server looks at the order, so a stream stops after a log-out or when the token expires.
- **Keep-alive.** A comment line `: waiting` is written every 15 seconds. It is not an event; SSE clients ignore it. Treat much longer silence as a dead connection and open the stream again.
- **When it ends.** The server ends the stream after the event that says `DELIVERED` or `CANCELLED` (an order already finished gets that one event and then the end), after an `error` event, one minute past the estimated delivery, and in any case after two hours.
- **How status changes reach it.** No background job moves an order: its status is the stored stage times compared with the clock. The stream wakes at the next stored stage time and also looks every 15 seconds, which is how a cancellation made elsewhere (the `cancel_order` tool, another tab) arrives.
- **Limits.** One account may have 3 streams open at once, and all accounts together 200. One more is refused with `429`, `error.code` `RATE_LIMITED`, `retryable: true` and `details.max_open_streams` (3 or 200). A closed connection gives its place back at once. The counts are kept in memory and start from zero when the service restarts.

Checked in `tests/order-events.test.ts`.

## The profile and the delivery point over REST

`GET /api/profile` returns the profile of the bearer token:

```json
{ "ok": true, "profile": { "email": null, "address": null, "city": "Bengaluru", "diet": "veg", "allergens": ["peanut"], "budget": 500, "location": null } }
```

`location` is the delivery point, `{"lat": ..., "lng": ...}`, or `null`. With a point, delivery estimates for restaurants in the profile's city are measured to it; otherwise, and for a restaurant in another city, they are measured to the centre of the restaurant's city. `eta_basis` in search, menu and preview results says which was used. The estimate is still straight-line travel at 25 km/h plus preparation time. No address is geocoded, and no tool accepts an address or a point.

`PATCH /api/profile` changes the profile. It is for accounts signed in to the web app: a token from `/api/eval/token` is answered `401` (`UNAUTHENTICATED`) and keeps the profile it was created with, because this route can loosen a diet or an allergen list. A script that needs another profile, or a delivery point, asks for a new token (the `lat` and `lng` fields in section 1).

```bash
curl -s -X PATCH https://twiggy-genie-5m8v.onrender.com/api/profile \
  -H "Authorization: Bearer WEB_ACCOUNT_TOKEN" -H "Content-Type: application/json" \
  -d '{"location":{"lat":12.972,"lng":77.595}}'
# {"ok":true,"profile":{...,"location":{"lat":12.972,"lng":77.595}},"removed_from_cart":[],"delivery_point_removed":false}
```

- The body holds at least one of `address`, `city`, `diet`, `allergens`, `budget`, `location`. Values are exact here (a diet is one of the four names, a city one of the catalogue's); an invalid body is answered `400` (`VALIDATION_ERROR`).
- `location` is `{"lat": number, "lng": number}` to set the point, or `null` to remove it. It is stored rounded to three decimals (about 100 m). A point more than 60 km from the centre of the profile's city, or sent for a profile without a city, is refused with `400` and `details.field: "location"`.
- The answer has `profile`, `removed_from_cart` (cart lines taken out because the new diet or allergens no longer allow them) and `delivery_point_removed`: `true` when the city was changed, `location` was not sent, and the stored point is not in the new city, so the server removed it.
- Every profile change, the delivery point included, raises the cart version: a `confirmation_id` issued before it is stale.
- `POST /api/auth/register` accepts `location` with the same rule.

Checked in `tests/accounts.test.ts`, `tests/policy-eta.test.ts` and `tests/eval-token.test.ts`.

## What Genie remembers: `/api/preferences`

The chat assistant can be told "my usual". What it has to go on is readable and removable here. The routes take any valid bearer token; whose memory is read or changed comes from the token alone.

| Route | What it does |
|---|---|
| `GET /api/preferences` | Returns what is remembered. |
| `PUT /api/preferences` | Saves any of `favourite_cuisines`, `spice`, `memory_enabled`; fields that are not sent stay as they are. Returns the same body as `GET`. |
| `DELETE /api/preferences` | Forgets: clears the saved preferences and stops using orders placed up to now. Returns the same body plus `forgotten: true`, `order_history_kept: true` and a `message`. |

```json
{
  "ok": true,
  "memory_enabled": true,
  "explicit": { "favourite_cuisines": [], "spice": null },
  "inferred": {
    "based_on_orders": 0,
    "since": null,
    "usual_dishes": [],
    "last_order": null,
    "usual_cuisine": null
  },
  "available_cuisines": ["..."]
}
```

- `inferred` is worked out from the caller's own orders that were not cancelled, on every read; it is stored nowhere. `usual_dishes` holds at most three, each with `dish_id`, `name`, `restaurant_id`, `restaurant_name`, `times_ordered`, `last_ordered_at`, `orderable` and `blocked_reasons`. `orderable` is decided by the same policy function as the menu, against the profile as it is now. `last_order` has `order_id`, `placed_at`, `restaurant` and `items`; `usual_cuisine` has `cuisine` and `orders`. `since` is the time of the last "forget", or `null`.
- `explicit` is what the person saved. `favourite_cuisines` takes at most five names, each from `available_cuisines`; `spice` is `mild`, `medium`, `hot` or `null`. There is no free-text field. An unknown cuisine or a sixth one is refused with `400` (`VALIDATION_ERROR`), and so is a `PUT` that changes nothing.
- `memory_enabled: false` switches the memory off: `inferred` comes back empty and the chat assistant is given nothing. The saved preferences are still returned so they can be changed.
- `DELETE` does not delete orders. They stay in `GET /api/orders` and can still be tracked; they are only no longer read for `inferred`. An order placed afterwards is remembered again.
- Memory changes nothing a tool returns and loosens no rule. A remembered dish is added with `add_to_cart` like any other and is refused like any other.

Checked in `tests/preferences.test.ts`.

## How arguments are read

The names in `tools/list` are the ones to use. A caller that spells them another way is still understood where the meaning is certain:

- A name in camelCase or with dashes is read as its snake_case form: `restaurantId`, `dishId`, `orderId`, `confirmationId`, `maxPrice`.
- Common other names are read too, for example `id` for the id a tool needs, `qty` or `count` for `quantity`, `q` or `name` for `query`, `allergies` for `exclude_allergens`, `budget` for `max_total`, `vegetarian` or `is_veg` for `veg_only`.
- Numbers and flags may be sent as text (`"2"`, `"true"`, `"yes"`); a flag may be `1` or `0`. An optional argument sent as `null` or as empty text counts as not given.
- An argument that is not understood is ignored and its name is returned in `ignored_arguments`, on a success and on a refusal. Look there when a filter seems to have had no effect.
- The same argument sent under two names with different values is refused: choosing one could drop the stricter of the two.

None of this can loosen a rule. `diet`, `veg_only`, `jain_only`, `exclude_allergens` and `max_total` only ever tighten what the profile and the cart already hold, and `price`, `total` or `user_id` sent to a tool are ignored.

## The second confirmation

An order above ₹2,000, or above the profile's budget, takes two calls of `place_order`:

1. `place_order {confirmation_id}` answers `SECOND_CONFIRMATION_REQUIRED` with the reasons and the total. Step one is recorded; no order exists.
2. After the person has confirmed again: `place_order {confirmation_id, second_confirmation: true}` places the order.

Repeating the first call without the flag gives the same answer again, however often: a retry by a network library must not count as a person's second confirmation. Sending the flag on the very first call does not skip step one. `preview_order` says in advance whether two steps will be needed (`requires_second_confirmation`), and `add_to_cart` warns when a cart passes either line.

## What a confirmation proves, and what it does not

A `confirmation_id` proves that this exact cart, for this user, at this total, was previewed and has not changed since. `place_order` accepts it only from the user it was issued to, for the cart version, the lines and the total it was issued for, within ten minutes, and once: any change to the cart or the profile makes it stale, and a repeated call answers with the order that already exists.

It does not, by itself, prove that a person pressed or agreed to anything. An MCP client that calls `preview_order` and then `place_order` has both steps in its own hands, and the server cannot see who or what is behind that client. The same holds for the second confirmation: two calls prove two calls.

- An order placed through `/mcp` is saved with `channel: "mcp"` and no human approval. Showing the person the previewed items and total before calling `place_order`, and asking again when `SECOND_CONFIRMATION_REQUIRED` comes back, is the client's job.
- Only the chat web app records a human press. There the model has no `place_order` tool; the server records the approval on the preview (the press of "Place order", or one of five exact words typed for the review on screen) and then places the order, saved with `channel: "genie_click"` or `"genie_typed"`.
- `track_order`, `GET /api/orders/{order_id}` and the event stream return the `channel` of an order, so the two kinds can be told apart afterwards.
