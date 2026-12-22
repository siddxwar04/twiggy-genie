# Twiggy Genie

A food-ordering backend with a remote MCP server and (later) a chat assistant, built so that diet, allergen and budget rules are enforced by code rather than by a prompt.

> **Status: early development.** This README describes only what is in the repository today. It is updated with each milestone.

## What exists today

- `POST /api/eval/token` — creates a fresh user from `{diet, allergens, city, budget}` and returns exactly `{"token": "..."}`. Unusual input is normalised, never rejected.
- `POST /mcp` — a remote MCP server (Streamable HTTP, stateless, JSON responses) behind a bearer token. It serves the current protocol revision and older clients that start with `initialize`. One tool is implemented so far: `view_cart`.
- `GET /healthz` and `GET /readyz` — liveness (no database) and readiness (with database).
- A Postgres schema for users, hashed tokens and carts, with migrations.
- Automated tests for the token contract, the bearer gate, both protocol eras and the tool wrapper.

Searching restaurants, building a cart, placing and tracking orders, the chat assistant and the web app are not implemented yet.

## Run it locally

Requires Node.js 24.12 or newer. No database server is needed: without `DATABASE_URL` the app uses PGlite, an embedded Postgres, stored in `./pgdata`.

```bash
npm ci
cp .env.example .env      # optional
npm run dev               # http://127.0.0.1:3000
```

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

With the server running, `npm run smoke` performs the same checks from a script (`npm run smoke -- https://your-host` for another address).

## Checks

```bash
npm run lint        # Biome: lint and format check
npm run typecheck   # TypeScript, no emit
npm test            # Vitest on embedded Postgres
npm run check       # all three
```

To run the tests against a real Postgres server instead, set `TEST_DATABASE_URL` to a connection whose role may create databases; each test file then creates and drops its own database.

## Layout

```
src/
  auth/      tokens, profile normalisation, evaluation users
  cart/      cart service
  policy/    vocabularies and warnings (pure functions)
  db/        schema and database client (Postgres or PGlite)
  mcp/       MCP entry function, tool wrapper, tools
  http/      Express app
drizzle/     SQL migrations (generated from src/db/schema.ts)
tests/       automated tests
scripts/     migrate, smoke test
docs/        design decisions
```

Design decisions and their reasons are in [docs/DECISIONS.md](docs/DECISIONS.md).

## How AI was used

This project is built with an AI coding assistant (Claude Code). So far the assistant has done the research and planning and has written the code, tests and documentation in this repository, working from my specification and under rules I set. I approve the plan, every push and every deployment. This section will say in more detail where AI helped, where it was wrong, and what I changed, as the project progresses.
