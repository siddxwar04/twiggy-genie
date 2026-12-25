# Connecting to the MCP server

Everything on this page was run against the live server on 24 December 2026, with the clients and versions named in each section.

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

## The order of calls

| Step | Tool | Notes |
|---|---|---|
| 1 | `search_restaurants` | Restaurants with at least one dish the user may order, in the profile's city unless `city` is given. With no match it says why and lists labelled alternatives. |
| 2 | `get_menu` | Every dish with `orderable` and, when it is not, `blocked_reasons`. |
| 3 | `add_to_cart` | `{dish_id, quantity?, mode?}`. `mode: "set"` with `quantity: 0` removes a dish. A dish that breaks a rule is refused with the reason. |
| 4 | `view_cart` | The cart with prices and total from the database. |
| 5 | `preview_order` | Returns `confirmation_id`, `total` and `requires_second_confirmation`. Valid ten minutes, for exactly this cart. |
| 6 | `place_order` | `{confirmation_id}`. When a second confirmation is required the first call answers `SECOND_CONFIRMATION_REQUIRED`; ask the person again, then call with `second_confirmation: true`. A repeated call answers `CONFIRMATION_ALREADY_USED` with the id of the order that exists and makes no second one. |
| 7 | `track_order` | `{order_id}`: status, stages reached, minutes remaining. |
| 8 | `cancel_order` | `{order_id}`: possible until the order is out for delivery. |

Restaurant ids look like `R001`, dish ids like `D0001`. No tool accepts a delivery address, and no tool returns a restaurant's free-text description.

## Result schemas

Each tool publishes its own `outputSchema` in `tools/list`: the fields of its result with their types and, where the meaning is not obvious, a description. This section and the next are checked by the automated tests named in them; they were added after the live run of 24 December described above.

| Tool | Fields of a success |
|---|---|
| `search_restaurants` | `restaurants` (each with `matching_dishes`), `total_count`, `city`, `constraints_applied`, `eta_basis`, and `ignored_query_words` when words of the query were set aside; when nothing matched also `reasons`, `alternatives`, `suggestions`, `available_cuisines`, `unmatched_query_words` |
| `get_menu` | `restaurant`, `dishes` (each with `orderable` and `blocked_reasons`), `dish_count`, `orderable_count`, `constraints_applied`, `eta_basis` |
| `add_to_cart`, `view_cart` | `restaurant`, `items`, `total`, `currency`, `cart_version`, `constraints`, `within_profile_budget`, `within_stated_limit`, and `removed_items` when a tightened constraint took dishes out |
| `preview_order` | `confirmation_id`, `expires_at`, `restaurant`, `items`, `total`, `currency`, `eta_minutes`, `eta_basis`, `cart_version`, `checks`, `requires_second_confirmation`, `second_confirmation_reasons` |
| `place_order`, `track_order`, `cancel_order` | `order_id`, `status`, `total`, `currency`, `restaurant`, `items`, `placed_at`, `estimated_delivery_at`, `eta_minutes`, `timeline`, `can_cancel`, `channel`, and `cancelled_at` once cancelled |

Every schema also describes what all results share: `ok`, `warnings`, `profile`, `ignored_arguments` and, for a refusal, `error` with `code`, `message`, `retryable`, `details` and `next_step`.

How to read them:

- Money (`price`, `unit_price`, `line_total`, `total`, `max_total`, `budget`) is an integer number of rupees. Times (`expires_at`, `placed_at`, `estimated_delivery_at`, `cancelled_at`, `timeline[].at`) are ISO 8601 strings in UTC.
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
