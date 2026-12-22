// Smoke test for a RUNNING server, written the way an outside script would call it:
// plain fetch, no MCP SDK. Usage:
//   node scripts/smoke.ts                      (defaults to http://127.0.0.1:3000)
//   node scripts/smoke.ts https://example.com
// Exits with code 1 if any check fails.

const baseUrl = (process.argv[2] ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
let failures = 0;

function check(label: string, passed: boolean, detail = ''): void {
  if (!passed) failures += 1;
  console.log(`${passed ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
}

async function timed<T>(work: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const started = performance.now();
  const value = await work();
  return { value, ms: Math.round(performance.now() - started) };
}

function mcp(token: string | null, body: unknown): Promise<Response> {
  return fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

console.log(`Smoke test against ${baseUrl}\n`);

const health = await timed(() => fetch(`${baseUrl}/healthz`));
check('GET /healthz answers 200', health.value.status === 200, `${health.ms} ms`);

const ready = await timed(() => fetch(`${baseUrl}/readyz`));
const readyBody = (await ready.value.json()) as { database?: string };
check(
  'GET /readyz answers 200',
  ready.value.status === 200,
  `${ready.ms} ms, database: ${readyBody.database}`,
);

const refused = await mcp(null, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
check(
  'POST /mcp without a token answers 401 with a Bearer challenge',
  refused.status === 401 && (refused.headers.get('www-authenticate') ?? '').startsWith('Bearer'),
  `status ${refused.status}`,
);

const minted = await timed(() =>
  fetch(`${baseUrl}/api/eval/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 }),
  }),
);
const mintedBody = (await minted.value.json()) as Record<string, unknown>;
const token = typeof mintedBody.token === 'string' ? mintedBody.token : '';
check(
  'POST /api/eval/token answers exactly {"token": "..."}',
  minted.value.status === 200 && Object.keys(mintedBody).join() === 'token' && token.startsWith('tg_'),
  `${minted.ms} ms, keys: ${Object.keys(mintedBody).join()}`,
);

const listed = await timed(() => mcp(token, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }));
const listedBody = (await listed.value.json()) as { result?: { tools?: { name: string }[] } };
const toolNames = (listedBody.result?.tools ?? []).map((tool) => tool.name);
check(
  'tools/list with the token answers JSON with at least one tool',
  listed.value.status === 200 && toolNames.length > 0,
  `${listed.ms} ms, tools: ${toolNames.join(', ')}`,
);

const called = await timed(() =>
  mcp(token, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'view_cart', arguments: {} } }),
);
const calledBody = (await called.value.json()) as {
  result?: { structuredContent?: { ok?: boolean; profile?: { diet?: string; budget?: number } } };
};
const cart = calledBody.result?.structuredContent;
check(
  'tools/call view_cart returns the caller’s cart and profile',
  cart?.ok === true && cart.profile?.diet === 'veg' && cart.profile?.budget === 500,
  `${called.ms} ms`,
);

const initialised = await mcp(token, {
  jsonrpc: '2.0',
  id: 4,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } },
});
check(
  'older initialize handshake is answered in plain JSON',
  initialised.status === 200 && (initialised.headers.get('content-type') ?? '').includes('application/json'),
  `status ${initialised.status}`,
);

console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
