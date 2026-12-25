import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import pg from 'pg';

import type { ChatModel } from '../../src/agent/model.ts';
import type { Transcriber } from '../../src/agent/transcriber.ts';
import { type Database, openDatabase } from '../../src/db/client.ts';
import { createApp } from '../../src/http/app.ts';
import type { AuthLimits } from '../../src/http/auth-limits.ts';
import { createLogger } from '../../src/logger.ts';
import type { Tool } from '../../src/mcp/define-tool.ts';

/** The profile used in the competition's own example request. */
export const EXAMPLE_PROFILE = { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 };

/** The eight tools of the contract, in the order the server lists them. */
export const TOOLS_SO_FAR = [
  'search_restaurants',
  'get_menu',
  'add_to_cart',
  'view_cart',
  'preview_order',
  'place_order',
  'track_order',
  'cancel_order',
];

/** A JSON result read loosely; used only inside test assertions. */
// biome-ignore lint/suspicious/noExplicitAny: assertions reach deep into JSON whose shape the test itself checks
export type Json = Record<string, any>;

export interface TestApp {
  baseUrl: string;
  database: Database;
  /** Everything the server logged, one JSON line per entry. */
  logLines: string[];
  mintToken(profile?: unknown): Promise<string>;
  close(): Promise<void>;
}

/**
 * A fresh, migrated database for one test file.
 * Default: PGlite in memory. With TEST_DATABASE_URL set: a new database on that real
 * Postgres server, dropped again afterwards — the same tests then prove the real driver.
 */
export async function openTestDatabase(): Promise<Database> {
  const adminUrl = process.env.TEST_DATABASE_URL;
  if (!adminUrl) {
    const database = openDatabase({});
    await database.migrate();
    return database;
  }

  const name = `tg_test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`create database ${name}`);
  await admin.end();

  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const database = openDatabase({ url: url.toString() });
  await database.migrate();
  return {
    ...database,
    close: async () => {
      await database.close();
      const cleanup = new pg.Client({ connectionString: adminUrl });
      await cleanup.connect();
      await cleanup.query(`drop database if exists ${name} with (force)`);
      await cleanup.end();
    },
  };
}

/**
 * No limit on sign-ins and registrations. Every test file talks to its server from one
 * address and many register dozens of accounts; the real limits are tested where a test
 * passes `authLimits` itself.
 */
const NO_AUTH_LIMITS: AuthLimits = {
  startLogin: () => 0,
  loginSucceeded: () => undefined,
  startRegistration: () => 0,
};

/** Starts the real Express app on a random local port, backed by a fresh database. */
export async function startTestApp(
  options: {
    tools?: Tool[];
    now?: () => Date;
    lifecycleSpeed?: number;
    model?: ChatModel | null;
    transcriber?: Transcriber | null;
    dailyTokenCap?: number;
    webDir?: string;
    authLimits?: AuthLimits;
    trustProxyHops?: number;
  } = {},
): Promise<TestApp> {
  const database = await openTestDatabase();
  const logLines: string[] = [];
  const sink = new Writable({
    write(chunk, _encoding, done) {
      logLines.push(String(chunk));
      done();
    },
  });
  const { app, close } = createApp({
    database,
    logger: createLogger('info', sink),
    tools: options.tools,
    now: options.now,
    lifecycleSpeed: options.lifecycleSpeed,
    model: options.model,
    transcriber: options.transcriber,
    dailyTokenCap: options.dailyTokenCap,
    webDir: options.webDir,
    authLimits: options.authLimits ?? NO_AUTH_LIMITS,
    trustProxyHops: options.trustProxyHops,
  });
  const listener = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => listener.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;

  return {
    baseUrl,
    database,
    logLines,
    async mintToken(profile: unknown = EXAMPLE_PROFILE) {
      const response = await fetch(`${baseUrl}/api/eval/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(profile),
      });
      const body = (await response.json()) as { token: string };
      return body.token;
    },
    async close() {
      listener.closeAllConnections();
      await new Promise((resolve) => listener.close(resolve));
      await close();
      await database.close();
    },
  };
}

/** A hand-written JSON-RPC call, the way a simple test script would make it. */
export async function rpc(
  baseUrl: string,
  token: string | null,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

/** A raw `tools/call` and its parsed structured result. */
export async function callToolRaw(baseUrl: string, token: string, name: string, args: unknown = {}) {
  const response = await rpc(baseUrl, token, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  const body = (await response.json()) as {
    result: { structuredContent: Json; content: { text: string }[]; isError?: boolean };
  };
  return { status: response.status, ...body.result };
}

export type ProtocolEra = 'legacy' | 'modern';

/**
 * The official MCP client over real HTTP. `legacy` opens with the older `initialize`
 * handshake; `modern` uses the stateless 2026-07-28 revision.
 */
export async function connectClient(baseUrl: string, token: string, era: ProtocolEra): Promise<Client> {
  const client = new Client(
    { name: 'test-client', version: '0.0.0' },
    era === 'modern' ? { versionNegotiation: { mode: 'auto' } } : {},
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}
