import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { KEEP_AWAKE_EVERY_MS, startKeepAwake } from '../src/keep-awake.ts';

describe('the keep-awake request', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function start(options: { answer?: () => Promise<Response> } = {}) {
    const asked: string[] = [];
    const warnings: unknown[][] = [];
    const stop = startKeepAwake({
      publicUrl: 'https://service.example/',
      logger: { warn: (...line: unknown[]) => void warnings.push(line) } as never,
      fetch: (async (address: string | URL | Request) => {
        asked.push(String(address));
        return options.answer ? options.answer() : new Response('{"status":"ok"}');
      }) as typeof fetch,
    });
    return { asked, warnings, stop };
  }

  it('asks for the health endpoint at the public address once every ten minutes', async () => {
    const { asked, warnings, stop } = start();
    expect(asked).toEqual([]);
    await vi.advanceTimersByTimeAsync(KEEP_AWAKE_EVERY_MS * 3);
    expect(asked).toEqual(Array(3).fill('https://service.example/healthz'));
    expect(warnings).toEqual([]);
    stop();
  });

  it('asks at every hour of the day, the night included', async () => {
    vi.setSystemTime(new Date('2026-12-25T21:00:00Z'));
    const { asked, stop } = start();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(asked).toHaveLength((24 * 60 * 60 * 1000) / KEEP_AWAKE_EVERY_MS);
    stop();
  });

  it('stops asking when it is stopped', async () => {
    const { asked, stop } = start();
    await vi.advanceTimersByTimeAsync(KEEP_AWAKE_EVERY_MS);
    stop();
    await vi.advanceTimersByTimeAsync(KEEP_AWAKE_EVERY_MS * 3);
    expect(asked).toHaveLength(1);
  });

  it('goes on after a request that fails or is refused, and says so in the log without the address', async () => {
    let call = 0;
    const { asked, warnings, stop } = start({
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
