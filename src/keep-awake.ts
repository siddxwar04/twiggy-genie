// A free hosting instance is put to sleep after 15 minutes without a request from outside,
// and the first request to a sleeping instance fails. While the service is running it
// therefore asks for its own health endpoint at its public address every ten minutes: that
// request arrives from outside like any other. It cannot wake itself; once asleep, the next
// request from someone else does that.
//
// It stays quiet for three hours a night, so the instance sleeps then. The free plan gives
// a workspace 750 instance hours a month, shared by all its free services, and a service
// that never slept would use 744 of them in a 31-day month.

import type { Logger } from 'pino';

export const KEEP_AWAKE_EVERY_MS = 10 * 60 * 1000;
/** The quiet hours are 21:00 to 24:00 UTC, which is 02:30 to 05:30 IST. */
export const QUIET_FROM_UTC_HOUR = 21;
export const QUIET_UNTIL_UTC_HOUR = 24;
const REQUEST_TIME_LIMIT_MS = 10_000;

export function isQuietHour(now: Date): boolean {
  const hour = now.getUTCHours();
  return hour >= QUIET_FROM_UTC_HOUR && hour < QUIET_UNTIL_UTC_HOUR;
}

export interface KeepAwakeOptions {
  /** The address the service is reached at from outside, without a path. */
  publicUrl: string;
  logger: Pick<Logger, 'warn'>;
  now?: () => Date;
  fetch?: typeof fetch;
  everyMs?: number;
}

/** Starts the repeated request and returns the function that stops it. */
export function startKeepAwake(options: KeepAwakeOptions): () => void {
  const now = options.now ?? (() => new Date());
  const send = options.fetch ?? fetch;
  const address = `${options.publicUrl.replace(/\/+$/, '')}/healthz`;

  const ask = async () => {
    if (isQuietHour(now())) return;
    try {
      const response = await send(address, { signal: AbortSignal.timeout(REQUEST_TIME_LIMIT_MS) });
      if (!response.ok) options.logger.warn({ status: response.status }, 'keep-awake request was refused');
    } catch (error) {
      // A failed request must never disturb the service it is meant to keep running.
      options.logger.warn(
        { reason: error instanceof Error ? error.name : 'unknown' },
        'keep-awake request failed',
      );
    }
  };

  const timer = setInterval(() => void ask(), options.everyMs ?? KEEP_AWAKE_EVERY_MS);
  // The timer alone must not keep the process from ending.
  timer.unref();
  return () => clearInterval(timer);
}
