import { describe, expect, it } from 'vitest';

import { hashToken } from '../src/auth/tokens.ts';
import { loadConfig } from '../src/config.ts';
import { forwardedCount } from '../src/http/app.ts';
import { createAuthLimits } from '../src/http/auth-limits.ts';

import { startTestApp } from './helpers/test-app.ts';

describe('health and fallbacks', () => {
  it('reports liveness without the database and readiness with it', async () => {
    const app = await startTestApp();
    try {
      const health = await fetch(`${app.baseUrl}/healthz`);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ status: 'ok' });
      expect(health.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);

      const ready = await fetch(`${app.baseUrl}/readyz`);
      expect(ready.status).toBe(200);
      expect(await ready.json()).toMatchObject({ status: 'ready' });

      // With the database gone the process is still alive, but not ready.
      const token = await app.mintToken();
      await app.database.close();
      expect((await fetch(`${app.baseUrl}/healthz`)).status).toBe(200);
      expect((await fetch(`${app.baseUrl}/readyz`)).status).toBe(503);

      // A request that needs the database fails cleanly, and the error log holds neither
      // the token nor its hash (database errors carry the query parameters in their message).
      const failed = await fetch(`${app.baseUrl}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
      });
      expect(failed.status).toBe(500);
      const logs = app.logLines.join('');
      expect(logs).toContain('mcp request failed');
      expect(logs).not.toContain(token);
      expect(logs).not.toContain(hashToken(token));
    } finally {
      await app.close().catch(() => undefined);
    }
  });

  it('answers an unknown route with 404 in the standard error shape', async () => {
    const app = await startTestApp();
    try {
      const response = await fetch(`${app.baseUrl}/api/nope`);
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    } finally {
      await app.close();
    }
  });

  it('refuses to start in production without a real database', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(/DATABASE_URL/);
    expect(loadConfig({ NODE_ENV: 'production', DATABASE_URL: 'postgres://example/db' }).host).toBe(
      '0.0.0.0',
    );
    expect(loadConfig({}).host).toBe('127.0.0.1');
  });
});

describe('the visitor address behind the hosting platform', () => {
  it('counts the addresses of X-Forwarded-For without keeping any of them', () => {
    expect(forwardedCount(undefined)).toBe(0);
    expect(forwardedCount('')).toBe(0);
    expect(forwardedCount('203.0.113.7')).toBe(1);
    expect(forwardedCount('203.0.113.7, 10.0.0.1 ,10.0.0.2')).toBe(3);
    expect(forwardedCount(['203.0.113.7', '10.0.0.1'])).toBe(2);
  });

  it('invariant 15: the request log line carries the count, never an address', async () => {
    const app = await startTestApp();
    try {
      await fetch(`${app.baseUrl}/healthz`, { headers: { 'x-forwarded-for': '203.0.113.7, 198.51.100.9' } });
      const line = app.logLines.map((entry) => JSON.parse(entry)).find((entry) => entry.msg === 'request');
      expect(line.forwarded).toBe(2);
      expect(app.logLines.join('')).not.toContain('203.0.113.7');
      expect(app.logLines.join('')).not.toContain('198.51.100.9');
    } finally {
      await app.close();
    }
  });

  /** Fails sign-in once per call, from a visitor whose address the platform's proxies report. */
  const wrongPassword = (baseUrl: string, email: string, forwardedFor: string) =>
    fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': forwardedFor },
      body: JSON.stringify({ email, password: 'not the password, whatever it is' }),
    }).then((response) => response.status);
  const limits = () =>
    createAuthLimits({
      loginFailuresPerEmail: 100,
      loginFailuresPerAddress: 2,
      registrationsPerAddress: 100,
      windowMs: 60_000,
    });

  it('with the right number of proxies, each visitor has an address of their own', async () => {
    // Two proxies in front: the header ends with "<visitor>, <first proxy>".
    const app = await startTestApp({ authLimits: limits(), trustProxyHops: 2 });
    try {
      const first = '203.0.113.7, 10.0.0.1';
      expect(await wrongPassword(app.baseUrl, 'a@example.test', first)).toBe(401);
      expect(await wrongPassword(app.baseUrl, 'b@example.test', first)).toBe(401);
      expect(await wrongPassword(app.baseUrl, 'c@example.test', first)).toBe(429);
      // Another visitor behind the same proxies is not held up by the first one.
      expect(await wrongPassword(app.baseUrl, 'd@example.test', '198.51.100.9, 10.0.0.1')).toBe(401);
      // An address the visitor writes in front of the header does not give them a new allowance.
      expect(await wrongPassword(app.baseUrl, 'e@example.test', `192.0.2.44, ${first}`)).toBe(429);
    } finally {
      await app.close();
    }
  });

  it('with too small a number, every visitor shares the proxy address (why the number must be measured)', async () => {
    const app = await startTestApp({ authLimits: limits(), trustProxyHops: 1 });
    try {
      expect(await wrongPassword(app.baseUrl, 'a@example.test', '203.0.113.7, 10.0.0.1')).toBe(401);
      expect(await wrongPassword(app.baseUrl, 'b@example.test', '203.0.113.7, 10.0.0.1')).toBe(401);
      expect(await wrongPassword(app.baseUrl, 'c@example.test', '198.51.100.9, 10.0.0.1')).toBe(429);
    } finally {
      await app.close();
    }
  });

  it('reads the number of proxies from the environment, 1 by default', () => {
    expect(loadConfig({}).trustProxyHops).toBe(1);
    expect(loadConfig({ TRUST_PROXY_HOPS: '3' }).trustProxyHops).toBe(3);
    expect(() => loadConfig({ TRUST_PROXY_HOPS: 'many' })).toThrow();
  });
});
