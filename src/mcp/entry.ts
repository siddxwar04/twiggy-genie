import type { AuthInfo, McpHandlerRequestOptions, McpRequestContext } from '@modelcontextprotocol/server';
import {
  createMcpHandler,
  isLegacyRequest,
  McpServer,
  WebStandardStreamableHTTPServerTransport,
} from '@modelcontextprotocol/server';

import { type AuthUser, authenticate, parseBearer } from '../auth/tokens.ts';
import type { Db } from '../db/client.ts';
import type { Logger } from '../logger.ts';
import type { Tool } from './define-tool.ts';
import { addToCartTool } from './tools/add-to-cart.ts';
import { cancelOrderTool } from './tools/cancel-order.ts';
import { getMenuTool } from './tools/get-menu.ts';
import { placeOrderTool } from './tools/place-order.ts';
import { previewOrderTool } from './tools/preview-order.ts';
import { searchRestaurantsTool } from './tools/search-restaurants.ts';
import { trackOrderTool } from './tools/track-order.ts';
import { viewCartTool } from './tools/view-cart.ts';

// The single way into the MCP server: one function from a web Request to a web Response.
// Express mounts it at POST /mcp for outside clients. Code inside this process can call the
// same function directly (tests/mcp-transport.test.ts does); it then passes the same bearer
// check and reaches the same tools, so there is no second, privileged way in.

export interface McpEntry {
  fetch(request: Request, options?: McpHandlerRequestOptions): Promise<Response>;
  close(): Promise<void>;
}

export interface McpEntryDeps {
  db: Db;
  logger: Logger;
  /** Replaced in tests that exercise the tool wrapper with a probe tool. */
  tools?: Tool[];
  lifecycleSpeed?: number;
  now?: () => Date;
}

// Exactly eight tools, in the order a first order uses them.
const productionTools: Tool[] = [
  searchRestaurantsTool,
  getMenuTool,
  addToCartTool,
  viewCartTool,
  previewOrderTool,
  placeOrderTool,
  trackOrderTool,
  cancelOrderTool,
];

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function unauthorized(): Response {
  return jsonResponse(
    401,
    {
      error: 'invalid_token',
      error_description: 'Send a valid token as "Authorization: Bearer <token>".',
    },
    { 'www-authenticate': 'Bearer realm="twiggy-genie", error="invalid_token"' },
  );
}

function rpcError(status: number, code: number, message: string, headers?: Record<string, string>): Response {
  return jsonResponse(status, { jsonrpc: '2.0', error: { code, message }, id: null }, headers);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A tool call's `arguments` must be an object, but callers also send null, an empty list
 * or the object as a JSON string. Those are repaired here so that the call reaches our tool
 * wrapper (and its error shape) instead of being rejected by the SDK's protocol check.
 */
function repairToolArguments(message: unknown): void {
  if (!isRecord(message) || message.method !== 'tools/call' || !isRecord(message.params)) return;
  const params = message.params;
  if (isRecord(params.arguments)) return;
  let repaired: unknown = {};
  if (typeof params.arguments === 'string') {
    try {
      repaired = JSON.parse(params.arguments);
    } catch {
      // not JSON: treated as no arguments
    }
  }
  params.arguments = isRecord(repaired) ? repaired : {};
}

/**
 * Rebuilds the request the way the SDK expects it, whatever the caller's headers were.
 * curl and Python `requests` send a wildcard Accept header (which the SDK answers with 406)
 * and often no JSON Content-Type (415). We only ever speak JSON, so both are set here.
 * Returns null when the body is not JSON at all.
 */
async function normaliseRequest(incoming: Request, parsedBody: unknown): Promise<Request | null> {
  let message = parsedBody;
  if (message === undefined) {
    try {
      message = JSON.parse(await incoming.text());
    } catch {
      return null;
    }
  }
  for (const item of Array.isArray(message) ? message : [message]) repairToolArguments(item);

  const headers = new Headers(incoming.headers);
  headers.set('accept', 'application/json, text/event-stream');
  headers.set('content-type', 'application/json');
  headers.delete('content-length');
  return new Request(incoming.url, { method: 'POST', headers, body: JSON.stringify(message) });
}

export function createMcpEntry(deps: McpEntryDeps): McpEntry {
  const tools = deps.tools ?? productionTools;
  const settings = { lifecycleSpeed: deps.lifecycleSpeed ?? 1, now: deps.now ?? (() => new Date()) };

  /** Runs once per request: a fresh server whose tools are bound to the authenticated caller. */
  function buildServer(context: McpRequestContext): McpServer {
    const user = context.authInfo?.extra?.user as AuthUser | undefined;
    if (!user) throw new Error('MCP server built without an authenticated user');
    const server = new McpServer({ name: 'twiggy-genie', version: '0.1.0' });
    for (const tool of tools) tool.register(server, { user, db: deps.db, logger: deps.logger, settings });
    return server;
  }

  const reportSdkError = (error: Error) => deps.logger.error({ err: error }, 'mcp sdk error');

  // Clients on the current protocol revision (2026-07-28): stateless, plain JSON responses.
  const handler = createMcpHandler(buildServer, {
    responseMode: 'json',
    onerror: reportSdkError,
    // The SDK's own diagnostics go to our structured log instead of the console.
    logger: {
      debug: (...parts: unknown[]) => deps.logger.debug(parts.map(String).join(' ')),
      warn: (...parts: unknown[]) => deps.logger.debug(parts.map(String).join(' ')),
    },
  });

  // Older clients start with `initialize`. The SDK's default for them is an event stream;
  // this leg answers plain JSON instead, with no session, so a simple script can use it.
  async function serveLegacy(request: Request, options: McpHandlerRequestOptions): Promise<Response> {
    const server = buildServer({ era: 'legacy', authInfo: options.authInfo, requestInfo: request });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(request, options);
    } finally {
      server.close().catch(reportSdkError);
    }
  }

  return {
    async fetch(incoming, options = {}) {
      try {
        // The gate comes first: without a valid token nothing else about the server is revealed.
        const user = await authenticate(deps.db, parseBearer(incoming.headers.get('authorization')));
        if (!user) return unauthorized();
        if (incoming.method !== 'POST') {
          return rpcError(405, -32000, 'Method not allowed. Use POST.', { allow: 'POST' });
        }

        const request = await normaliseRequest(incoming, options.parsedBody);
        if (!request) return rpcError(400, -32700, 'Parse error: the request body is not valid JSON.');

        // Tools need the caller, not the credential, so the token itself is not passed on.
        // Whatever a caller of this function put in `options` is replaced, never trusted.
        const authInfo: AuthInfo = { token: '', clientId: user.id, scopes: [], extra: { user } };
        const forwarded: McpHandlerRequestOptions = { authInfo };
        if (await isLegacyRequest(request)) return await serveLegacy(request, forwarded);
        return await handler.fetch(request, forwarded);
      } catch (error) {
        deps.logger.error({ err: error }, 'mcp request failed');
        return rpcError(500, -32603, 'Internal error.');
      }
    },
    close: () => handler.close(),
  };
}
