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

## Operations

| Decision | Why |
|---|---|
| `/healthz` does not touch the database; `/readyz` does | A slow database must not make the hosting platform restart a healthy process. |
| Migrations are applied at start-up, before the port opens | A request never meets an old schema, and there is no separate deploy step to forget. |
| Logs are JSON with a request id on every line; only the path is logged | Lines from one request can be correlated. Query strings, headers and bodies are never logged, so tokens cannot leak into logs. |
| The Postgres pool has error listeners and a 10-second connection timeout | Node treats an unhandled `error` event as fatal: without a listener, one connection dropped by the database would stop the whole service. |
| In production the server refuses to start without `DATABASE_URL` | Otherwise a misconfigured deployment would run on an empty embedded database and lose its data on restart. |
| Database errors are logged without the query and its parameters | The driver puts both in the error message; parameters can include a token hash or profile data. |
| Any origin may call the API (CORS `*`) | Authentication is a bearer header the caller must already hold; there are no cookies for a hostile page to reuse. |

## Catalogue data

| Decision | Why |
|---|---|
| The dataset is loaded by a script and is not committed | Its redistribution terms are not confirmed, so the repository carries only the code that loads it. |
| Both files are validated in full before a single row is written, and the import is one transaction | A damaged or wrong file is refused as a whole; a failure cannot leave half a catalogue. |
| Rows are upserted by id and never deleted | Running the script twice gives identical rows, a corrected file updates them, and orders that point at a dish stay valid. The dataset's ids are kept exactly. |
| Every rule the data must obey is also a database CHECK constraint | Id patterns, the city and allergen vocabularies, whole positive prices and "a Jain-friendly dish is vegetarian" hold even if the import code has a bug. |
| Dataset text is treated as untrusted input | Restaurant and dish names may contain only plain characters; markup, quotes and line breaks are refused. A validation message names the row and field and never repeats a value from the file. |
| Tests use a small hand-written catalogue with ids outside the dataset's ranges | The tests run anywhere without the dataset, and no test can pass by knowing a real row. One extra test checks the real files where they are present. |

