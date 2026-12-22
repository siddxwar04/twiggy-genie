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
const EIGHT_TOOLS = [
  'search_restaurants',
  'get_menu',
  'add_to_cart',
  'view_cart',
  'preview_order',
  'place_order',
  'track_order',
  'cancel_order',
];
check(
  'tools/list with the token lists exactly the eight tools',
  listed.value.status === 200 && [...toolNames].sort().join() === [...EIGHT_TOOLS].sort().join(),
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

// ---------------------------------------------------------------- one whole order
// Needs the catalogue to be loaded (npm run db:seed). Nothing here names a restaurant or a
// dish: the script orders whatever the search returns for the example profile.

// biome-ignore lint/suspicious/noExplicitAny: the script reads loosely typed JSON results
type Result = Record<string, any>;
let callId = 10;

async function tool(
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ result: Result; ms: number }> {
  const response = await timed(() =>
    mcp(token, { jsonrpc: '2.0', id: callId++, method: 'tools/call', params: { name, arguments: args } }),
  );
  const body = (await response.value.json()) as { result?: { structuredContent?: Result } };
  return { result: body.result?.structuredContent ?? {}, ms: response.ms };
}

console.log('\nOne whole order:');
const found = await tool('search_restaurants');
const restaurant = found.result.restaurants?.[0];
check(
  'search_restaurants finds open restaurants for the example profile',
  found.result.ok === true && Boolean(restaurant),
  `${found.ms} ms, ${found.result.total_count ?? 0} restaurants in ${found.result.city}`,
);

if (!restaurant) {
  console.log('SKIP  the order steps: the catalogue is empty. Run "npm run db:seed" first.');
} else {
  const menu = await tool('get_menu', { restaurant_id: restaurant.id });
  const dishes: Result[] = menu.result.dishes ?? [];
  const orderable = dishes.find((dish) => dish.orderable);
  const blocked = dishes.find((dish) => !dish.orderable);
  check(
    'get_menu returns the whole menu with an orderable flag on every dish',
    menu.result.ok === true &&
      dishes.length > 0 &&
      dishes.every((dish) => typeof dish.orderable === 'boolean'),
    `${menu.ms} ms, ${dishes.length} dishes, ${menu.result.orderable_count} orderable`,
  );

  if (blocked) {
    const refusedAdd = await tool('add_to_cart', { dish_id: blocked.id });
    check(
      'add_to_cart refuses a dish the profile may not have',
      refusedAdd.result.ok === false,
      `${refusedAdd.ms} ms, ${refusedAdd.result.error?.code}`,
    );
  }

  const added = await tool('add_to_cart', { dish_id: orderable?.id });
  check(
    'add_to_cart adds an orderable dish at the menu price',
    added.result.ok === true && added.result.total === orderable?.price,
    `${added.ms} ms, total ${added.result.total}`,
  );

  const noConfirmation = await tool('place_order');
  check(
    'place_order without a confirmation is refused',
    noConfirmation.result.error?.code === 'CONFIRMATION_REQUIRED',
    `${noConfirmation.ms} ms, ${noConfirmation.result.error?.code}`,
  );

  const preview = await tool('preview_order');
  check(
    'preview_order returns a confirmation and the same total',
    typeof preview.result.confirmation_id === 'string' && preview.result.total === added.result.total,
    `${preview.ms} ms, estimate ${preview.result.eta_minutes} min`,
  );

  const placed = await tool('place_order', { confirmation_id: preview.result.confirmation_id });
  check(
    'place_order places the order',
    placed.result.status === 'PLACED' && typeof placed.result.order_id === 'string',
    `${placed.ms} ms`,
  );

  const replay = await tool('place_order', { confirmation_id: preview.result.confirmation_id });
  check(
    'a second place_order with the same confirmation makes no second order',
    replay.result.error?.code === 'CONFIRMATION_ALREADY_USED' &&
      replay.result.order_id === placed.result.order_id,
    `${replay.ms} ms, ${replay.result.error?.code}`,
  );

  const tracked = await tool('track_order', { order_id: placed.result.order_id });
  check(
    'track_order reports the order',
    ['PLACED', 'ACCEPTED', 'PREPARING'].includes(tracked.result.status) &&
      tracked.result.total === placed.result.total,
    `${tracked.ms} ms, ${tracked.result.status}`,
  );

  // The smoke test leaves nothing behind: its order is cancelled again.
  const cancelled = await tool('cancel_order', { order_id: placed.result.order_id });
  check('cancel_order cancels it', cancelled.result.status === 'CANCELLED', `${cancelled.ms} ms`);
}

console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
