import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

import type { McpEntry } from '../mcp/entry.ts';
import type { ToolDefinition } from './model.ts';

// How the chat agent reaches the shop: through the same MCP entry function that outside
// clients reach at POST /mcp, with the signed-in person's own bearer token. The entry
// authenticates that token again on every call, so the agent can do exactly what that
// person could do with any MCP client, and nothing more. There is no other path from
// src/agent into the cart or the orders.

/** A tool's answer: the same flat JSON an outside client receives. */
export interface ToolOutcome {
  ok: boolean;
  body: Record<string, unknown>;
}

export interface McpSession {
  listTools(): Promise<ToolDefinition[]>;
  call(name: string, args: Record<string, unknown>): Promise<ToolOutcome>;
  close(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Opens a client for one request. It is never kept or shared between requests, so one
 * person's token cannot end up on another person's call.
 */
export async function openMcpSession(entry: McpEntry, token: string): Promise<McpSession> {
  const client = new Client({ name: 'genie', version: '0.1.0' }, { versionNegotiation: { mode: 'auto' } });
  // The address is never dialled: `fetch` below hands the request straight to the entry function.
  const transport = new StreamableHTTPClientTransport(new URL('http://genie.internal/mcp'), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: (url, init) => entry.fetch(new Request(url, init)),
  });
  await client.connect(transport);

  return {
    async listTools() {
      const { tools } = await client.listTools();
      return tools.map((tool) => ({
        name: tool.name,
        description: tool.description ?? '',
        parameters: tool.inputSchema as Record<string, unknown>,
      }));
    },

    async call(name, args) {
      const result = await client.callTool({ name, arguments: args });
      const body = isRecord(result.structuredContent) ? result.structuredContent : {};
      return { ok: result.isError !== true && body.ok === true, body };
    },

    close: () => client.close(),
  };
}
