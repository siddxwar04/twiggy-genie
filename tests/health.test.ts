import { describe, expect, it } from 'vitest';

import { hashToken } from '../src/auth/tokens.ts';
import { loadConfig } from '../src/config.ts';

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
