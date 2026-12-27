// A free hosting instance is put to sleep after 15 minutes without a request from outside,
// and a request to a sleeping instance fails. While the service is running it therefore
// asks for its own health endpoint at its public address every ten minutes: that request
// arrives from outside like any other. It cannot wake itself; once asleep, only a request
// from someone else does that.
//
// It asks at every hour of the day. An earlier version stayed quiet for three hours a night
// to save instance hours, and the instance then stayed asleep for twelve hours: the
// scheduled workflow that was meant to wake it ran twice in that time and got only errors.
// The cost is known: the free plan gives a workspace 750 instance hours a month, shared by
// all its free services, and a service that never sleeps uses 744 of them in a 31-day month.

import type { Logger } from 'pino';

export const KEEP_AWAKE_EVERY_MS = 10 * 60 * 1000;
const REQUEST_TIME_LIMIT_MS = 10_000;

export interface KeepAwakeOptions {
  /** The address the service is reached at from outside, without a path. */
  publicUrl: string;
  logger: Pick<Logger, 'warn'>;
  fetch?: typeof fetch;
  everyMs?: number;
}

/** Starts the repeated request and returns the function that stops it. */
export function startKeepAwake(options: KeepAwakeOptions): () => void {
  const send = options.fetch ?? fetch;
  const address = `${options.publicUrl.replace(/\/+$/, '')}/healthz`;

  const ask = async () => {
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
