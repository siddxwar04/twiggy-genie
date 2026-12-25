import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { importDataset } from '../src/catalog/import.ts';
import { FIXTURE, fixtureCopy } from './fixtures/catalogue.ts';
import { type Json, startTestApp, type TestApp } from './helpers/test-app.ts';

// What the web app needs from the server beyond the chat: the page itself, and the two
// buttons that work without the assistant ("View menu" and "Review order").

const PAGE =
  '<!doctype html><html><head><title>Twiggy Genie</title></head><body><div id="root"></div></body></html>';

let app: TestApp;
let webDir: string;
beforeAll(async () => {
  webDir = mkdtempSync(path.join(os.tmpdir(), 'twiggy-web-'));
  mkdirSync(path.join(webDir, 'assets'));
  writeFileSync(path.join(webDir, 'index.html'), PAGE);
  writeFileSync(path.join(webDir, 'assets', 'app-abc123.js'), 'console.log("app")');
  app = await startTestApp({ webDir });
  await importDataset(app.database.db, fixtureCopy());
});
afterAll(async () => {
  await app.close();
  rmSync(webDir, { recursive: true, force: true });
});

let people = 0;
async function person(profile: Json = { diet: 'veg', city: 'Bengaluru' }) {
  people += 1;
  const registered = await fetch(`${app.baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: `web${people}@example.test`,
      password: 'correct horse battery',
      ...profile,
    }),
  });
  const token = ((await registered.json()) as Json).token as string;
  const call = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(`${app.baseUrl}/api${route}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Json };
  };
  return { token, call };
}

describe('the page', () => {
  it.each(['/', '/orders', '/some/deep/link'])(
    'GET %s answers with the app page, never cached',
    async (route) => {
      const response = await fetch(`${app.baseUrl}${route}`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/html');
      expect(response.headers.get('cache-control')).toBe('no-cache');
      expect(await response.text()).toBe(PAGE);
    },
  );

  it('HEAD answers like GET without a body, so a link checker finds the page', async () => {
    const response = await fetch(`${app.baseUrl}/`, { method: 'HEAD' });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(response.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(await response.text()).toBe('');
    // The API is not answered with the page for HEAD either.
    expect((await fetch(`${app.baseUrl}/api/nothing-here`, { method: 'HEAD' })).status).toBe(404);
  });

  it('carries a content security policy that allows this server only and forbids framing', async () => {
    const response = await fetch(`${app.baseUrl}/`);
    const policy = response.headers.get('content-security-policy') ?? '';
    expect(policy).toContain("default-src 'self'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).not.toContain('unsafe-eval');
    expect(policy).not.toContain('unsafe-inline');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('serves a hashed asset with a long cache life, and a missing asset as 404, not as the page', async () => {
    const asset = await fetch(`${app.baseUrl}/assets/app-abc123.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get('cache-control')).toContain('immutable');
    const missing = await fetch(`${app.baseUrl}/assets/gone.js`);
    expect(missing.status).toBe(404);
  });

  it('does not answer API or MCP addresses with the page', async () => {
    const api = await fetch(`${app.baseUrl}/api/nothing-here`);
    expect(api.status).toBe(404);
    expect(((await api.json()) as Json).error.code).toBe('NOT_FOUND');
    const mcp = await fetch(`${app.baseUrl}/mcp`);
    expect(mcp.headers.get('content-type') ?? '').not.toContain('text/html');
    const health = await fetch(`${app.baseUrl}/healthz`);
    expect(await health.json()).toEqual({ status: 'ok' });
  });
});

describe('the buttons that work without the assistant', () => {
  it('"View menu" needs a token', async () => {
    const response = await fetch(`${app.baseUrl}/api/restaurants/R901/menu`);
    expect(response.status).toBe(401);
  });

  it('"View menu" lists every dish with the server’s verdict, and never the description (invariant 13)', async () => {
    const user = await person({ diet: 'veg', city: 'Bengaluru', allergens: ['peanut'] });
    const menu = await user.call('GET', '/restaurants/R901/menu');
    expect(menu.status).toBe(200);
    const dishes = menu.body.dishes as Json[];
    expect(dishes).toHaveLength(5);
    const byId = Object.fromEntries(dishes.map((dish) => [dish.id, dish]));
    expect(byId.D9001).toMatchObject({ orderable: true, blocked_reasons: [] });
    expect(byId.D9003.orderable).toBe(false);
    expect(byId.D9004.orderable).toBe(false);
    const text = JSON.stringify(menu.body);
    for (const restaurant of FIXTURE.restaurants) expect(text).not.toContain(restaurant.description);
  });

  it('an unknown restaurant is NOT_FOUND', async () => {
    const user = await person();
    const menu = await user.call('GET', '/restaurants/R000/menu');
    expect(menu.status).toBe(404);
    expect(menu.body.error.code).toBe('NOT_FOUND');
  });

  it('add, review and confirm by buttons alone place one order with a recorded approval (invariant 12)', async () => {
    const user = await person();
    const added = await user.call('POST', '/cart/items', { dish_id: 'D9001', quantity: 2 });
    expect(added.body).toMatchObject({ ok: true, total: 180 });

    const review = await user.call('POST', '/orders/preview');
    expect(review.status).toBe(200);
    expect(review.body).toMatchObject({ ok: true, total: 180, requires_second_confirmation: false });
    expect(review.body.confirmation_id).toMatch(/^cf_/);

    const placed = await user.call('POST', '/orders/confirm', {
      confirmation_id: review.body.confirmation_id,
    });
    expect(placed.status).toBe(200);
    expect(placed.body).toMatchObject({ ok: true, status: 'PLACED', total: 180, channel: 'genie_click' });

    const orders = await user.call('GET', '/orders');
    expect(orders.body.orders).toHaveLength(1);
  });

  it('reviewing an empty order is refused with CART_EMPTY', async () => {
    const user = await person();
    const review = await user.call('POST', '/orders/preview');
    expect(review.status).toBe(409);
    expect(review.body.error.code).toBe('CART_EMPTY');
  });

  it('an evaluation token may read a menu and review, like any signed-in caller', async () => {
    const token = await app.mintToken();
    const response = await fetch(`${app.baseUrl}/api/restaurants/R901/menu`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(200);
  });
});

describe('without a built web app', () => {
  it('GET / is a plain NOT_FOUND from the API', async () => {
    const bare = await startTestApp();
    try {
      const response = await fetch(`${bare.baseUrl}/`);
      expect(response.status).toBe(404);
      expect(((await response.json()) as Json).error.code).toBe('NOT_FOUND');
    } finally {
      await bare.close();
    }
  });
});
