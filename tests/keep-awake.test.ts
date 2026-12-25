import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isQuietHour, KEEP_AWAKE_EVERY_MS, startKeepAwake } from '../src/keep-awake.ts';

const at = (iso: string) => new Date(iso);

describe('the quiet hours of the keep-awake request', () => {
  it('are 21:00 to 24:00 UTC and nothing else', () => {
    expect(isQuietHour(at('2026-12-25T20:59:59Z'))).toBe(false);
    expect(isQuietHour(at('2026-12-25T21:00:00Z'))).toBe(true);
    expect(isQuietHour(at('2026-12-25T23:59:59Z'))).toBe(true);
    expect(isQuietHour(at('2026-12-26T00:00:00Z'))).toBe(false);
    expect(isQuietHour(at('2026-12-26T12:00:00Z'))).toBe(false);
  });
});

describe('the keep-awake request', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function start(options: { now: string; answer?: () => Promise<Response> }) {
    const asked: string[] = [];
    const warnings: unknown[][] = [];
    const stop = startKeepAwake({
      publicUrl: 'https://service.example/',
      logger: { warn: (...line: unknown[]) => void warnings.push(line) } as never,
      now: () => at(options.now),
      fetch: (async (address: string | URL | Request) => {
        asked.push(String(address));
        return options.answer ? options.answer() : new Response('{"status":"ok"}');
      }) as typeof fetch,
    });
    return { asked, warnings, stop };
  }

  it('asks for the health endpoint at the public address once every ten minutes', async () => {
    const { asked, warnings, stop } = start({ now: '2026-12-25T10:00:00Z' });
    expect(asked).toEqual([]);
    await vi.advanceTimersByTimeAsync(KEEP_AWAKE_EVERY_MS * 3);
    expect(asked).toEqual(Array(3).fill('https://service.example/healthz'));
    expect(warnings).toEqual([]);
    stop();
  });

  it('asks nothing in the quiet hours, so the instance can sleep', async () => {
    const { asked, stop } = start({ now: '2026-12-25T22:30:00Z' });
    await vi.advanceTimersByTimeAsync(KEEP_AWAKE_EVERY_MS * 3);
    expect(asked).toEqual([]);
    stop();
  });

  it('stops asking when it is stopped', async () => {
    const { asked, stop } = start({ now: '2026-12-25T10:00:00Z' });
    await vi.advanceTimersByTimeAsync(KEEP_AWAKE_EVERY_MS);
    stop();
    await vi.advanceTimersByTimeAsync(KEEP_AWAKE_EVERY_MS * 3);
    expect(asked).toHaveLength(1);
  });

  it('goes on after a request that fails or is refused, and says so in the log without the address', async () => {
    let call = 0;
    const { asked, warnings, stop } = start({
      now: '2026-12-25T10:00:00Z',
      answer: async () => {
        call += 1;
        if (call === 1) throw new TypeError('fetch failed for https://service.example/healthz');
        if (call === 2) return new Response('bad gateway', { status: 502 });
        return new Response('{"status":"ok"}');
      },
    });
    await vi.advanceTimersByTimeAsync(KEEP_AWAKE_EVERY_MS * 3);
    expect(asked).toHaveLength(3);
    expect(warnings).toEqual([
      [{ reason: 'TypeError' }, 'keep-awake request failed'],
      [{ status: 502 }, 'keep-awake request was refused'],
    ]);
    stop();
  });
});
