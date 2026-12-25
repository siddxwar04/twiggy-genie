import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { hashToken } from '../src/auth/tokens.ts';
import { authTokens, carts } from '../src/db/schema.ts';
import { createLogger } from '../src/logger.ts';
import { createMcpEntry } from '../src/mcp/entry.ts';
import {
  callToolRaw,
  connectClient,
  type ProtocolEra,
  rpc,
  startTestApp,
  type TestApp,
  TOOLS_SO_FAR,
} from './helpers/test-app.ts';

let app: TestApp;
let token: string;
beforeAll(async () => {
  app = await startTestApp();
  token = await app.mintToken();
});
afterAll(async () => {
  await app.close();
});

const listTools = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };

describe('bearer gate on /mcp', () => {
  it('invariant 1: refuses a request with no token with 401 and a Bearer challenge', async () => {
    const response = await rpc(app.baseUrl, null, listTools);
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toMatch(/^Bearer /);
    expect(await response.text()).not.toContain('view_cart');
  });

  it.each([
    ['an unknown token', { authorization: 'Bearer tg_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }],
    ['a token without the Bearer scheme', { authorization: 'PLACEHOLDER' }],
    ['a Basic header', { authorization: 'Basic dXNlcjpwYXNz' }],
    ['an empty Bearer', { authorization: 'Bearer ' }],
  ])('refuses %s', async (_label, headers) => {
    const resolved = { authorization: headers.authorization.replace('PLACEHOLDER', token) };
    const response = await rpc(app.baseUrl, null, listTools, resolved);
    expect(response.status).toBe(401);
  });

  it('refuses a token sent in the query string instead of the header', async () => {
    const response = await fetch(`${app.baseUrl}/mcp?token=${token}&access_token=${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(listTools),
    });
    expect(response.status).toBe(401);
  });

  it('refuses an expired token', async () => {
    const expiring = await app.mintToken();
    expect((await rpc(app.baseUrl, expiring, listTools)).status).toBe(200);
    await app.database.db
      .update(authTokens)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(authTokens.tokenHash, hashToken(expiring)));
    expect((await rpc(app.baseUrl, expiring, listTools)).status).toBe(401);
  });

  it('answers GET and DELETE with 405, and still 401 without a token', async () => {
    for (const method of ['GET', 'DELETE']) {
      const withToken = await fetch(`${app.baseUrl}/mcp`, {
        method,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(withToken.status).toBe(405);
      expect(withToken.headers.get('allow')).toBe('POST');
      expect((await fetch(`${app.baseUrl}/mcp`, { method })).status).toBe(401);
    }
  });
});

describe('hand-written clients (no SDK)', () => {
  it('answers a bare tools/list with a wildcard Accept header in plain JSON', async () => {
    const response = await rpc(app.baseUrl, token, listTools, { accept: '*/*' });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/^application\/json/);
    const body = (await response.json()) as { result: { tools: { name: string }[] } };
    expect(body.result.tools.map((tool) => tool.name)).toEqual(TOOLS_SO_FAR);
  });

  it('answers the older initialize handshake in plain JSON and without a session', async () => {
    const response = await rpc(app.baseUrl, token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'script', version: '0' },
      },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/^application\/json/);
    expect(response.headers.get('mcp-session-id')).toBeNull();
    const body = (await response.json()) as {
      result: { protocolVersion: string; serverInfo: { name: string } };
    };
    expect(body.result.protocolVersion).toBe('2025-06-18');
    expect(body.result.serverInfo.name).toBe('twiggy-genie');

    const notified = await rpc(app.baseUrl, token, { jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(notified.status).toBe(202);
  });

  it.each([
    ['text/plain', { 'content-type': 'text/plain' }],
    ['a form content type (what `curl -d` sends)', { 'content-type': 'application/x-www-form-urlencoded' }],
    ['no content type at all', {}],
  ])('accepts a JSON body sent with %s', async (_label, headers) => {
    const response = await fetch(`${app.baseUrl}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, ...headers },
      body: new TextEncoder().encode(JSON.stringify(listTools)),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { result: { tools: { name: string }[] } };
    expect(body.result.tools.map((tool) => tool.name)).toEqual(TOOLS_SO_FAR);
  });

  it.each([
    ['null', null],
    ['an empty list', []],
    ['a JSON string', '{}'],
    ['a number', 5],
  ])('accepts a tool call whose arguments member is %s', async (_label, args) => {
    const result = await callToolRaw(app.baseUrl, token, 'view_cart', args);
    expect(result.status).toBe(200);
    expect(result.structuredContent).toMatchObject({ ok: true, total: 0 });
  });

  it('answers an unknown tool with a JSON-RPC error, not a crash', async () => {
    const response = await rpc(app.baseUrl, token, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'delete_everything', arguments: {} },
    });
    const body = (await response.json()) as { error?: { code: number }; result?: { isError?: boolean } };
    expect(body.error?.code ?? (body.result?.isError ? -1 : 0)).not.toBe(0);
  });

  it('answers malformed JSON with an error status, not a crash', async () => {
    const response = await fetch(`${app.baseUrl}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: '{"jsonrpc": "2.0", "id": 1, "method": ',
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ jsonrpc: '2.0', error: { code: -32700 } });
  });

  it('allows browser-based tools: CORS preflight permits the Authorization header', async () => {
    const response = await fetch(`${app.baseUrl}/mcp`, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://inspector.example',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization, content-type',
      },
    });
    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('access-control-allow-headers')).toContain('authorization');
  });
});

describe.each<ProtocolEra>(['legacy', 'modern'])('official MCP client, %s protocol era', (era) => {
  it('lists the tools and calls view_cart', async () => {
    const client = await connectClient(app.baseUrl, token, era);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(TOOLS_SO_FAR);
      expect(tools[0]?.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });

      const result = await client.callTool({ name: 'view_cart', arguments: {} });
      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({ ok: true, items: [], total: 0, currency: 'INR', cart_version: 1 });
      // The text block carries the same JSON for clients that ignore structuredContent.
      const content = result.content as { type: string; text: string }[];
      expect(JSON.parse(content[0]?.text ?? '')).toEqual(structured);
    } finally {
      await client.close();
    }
  });
});

describe('what the tools accept', () => {
  it('invariant 13: no tool has an argument for a delivery address or a place', async () => {
    const client = await connectClient(app.baseUrl, token, 'modern');
    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(TOOLS_SO_FAR.length);
      for (const tool of tools) {
        const names = Object.keys((tool.inputSchema.properties ?? {}) as Record<string, unknown>);
        // An address is read from the profile by the server; nothing a caller sends can name one.
        expect(
          names.filter((name) => /address|street|location|lat|lng|pincode|deliver_to/i.test(name)),
        ).toEqual([]);
      }
    } finally {
      await client.close();
    }
  });
});

describe('in-process use of the same entry function (the path the chat agent takes)', () => {
  it('passes through the same bearer gate: works with a token, is refused without one', async () => {
    const entry = createMcpEntry({ db: app.database.db, logger: createLogger('silent') });
    const inProcessFetch = (url: string | URL, init?: RequestInit) => entry.fetch(new Request(url, init));

    const client = new Client(
      { name: 'in-process', version: '0.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL('http://genie.internal/mcp'), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
        fetch: inProcessFetch,
      }),
    );
    const result = await client.callTool({ name: 'view_cart', arguments: {} });
    expect((result.structuredContent as { ok: boolean }).ok).toBe(true);
    await client.close();

    const anonymous = new Client({ name: 'in-process-anonymous', version: '0.0.0' });
    await expect(
      anonymous.connect(
        new StreamableHTTPClientTransport(new URL('http://genie.internal/mcp'), { fetch: inProcessFetch }),
      ),
    ).rejects.toThrow();
    await entry.close();
  });
});

describe('identity comes only from the token', () => {
  it('invariant 1: a user id passed as an argument is ignored and reported, never obeyed', async () => {
    const jainToken = await app.mintToken({ diet: 'jain', allergens: ['egg'], city: 'Pune', budget: 300 });
    const client = await connectClient(app.baseUrl, token, 'modern');
    try {
      const result = await client.callTool({
        name: 'view_cart',
        arguments: { user_id: 'someone-else', token: jainToken },
      });
      const structured = result.structuredContent as { profile: unknown; ignored_arguments: string[] };
      expect(structured.profile).toEqual({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 });
      expect(structured.ignored_arguments).toEqual(['user_id', 'token']);
    } finally {
      await client.close();
    }
  });
});

describe('one cart per user', () => {
  it('invariant 1: two tokens get two separate carts, and repeated or simultaneous calls create no extra one', async () => {
    const first = await app.mintToken();
    const second = await app.mintToken();
    // Six simultaneous first calls for the same user must still leave exactly one cart row.
    await Promise.all(Array.from({ length: 6 }, () => callToolRaw(app.baseUrl, first, 'view_cart')));
    await callToolRaw(app.baseUrl, second, 'view_cart');
    await callToolRaw(app.baseUrl, second, 'view_cart');

    const rows = await app.database.db
      .select({ userId: carts.userId })
      .from(carts)
      .innerJoin(authTokens, eq(authTokens.userId, carts.userId))
      .where(inArray(authTokens.tokenHash, [hashToken(first), hashToken(second)]));
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.userId)).size).toBe(2);
  });
});

describe('logging', () => {
  it('invariant 15: no token appears in the logs, whether sent in a header, a URL or an argument', async () => {
    const secret = await app.mintToken();
    await rpc(app.baseUrl, secret, listTools);
    await fetch(`${app.baseUrl}/mcp?token=${secret}`, { method: 'POST', body: '{}' });
    await rpc(app.baseUrl, secret, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'view_cart', arguments: { token: secret } },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    const logs = app.logLines.join('');
    expect(logs).toContain('"path":"/mcp"');
    expect(logs).not.toContain(secret);
    // Every request line carries a request id.
    const requestLines = app.logLines
      .map((line) => JSON.parse(line))
      .filter((line) => line.msg === 'request');
    expect(requestLines.length).toBeGreaterThan(0);
    for (const line of requestLines) expect(line.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });
});
