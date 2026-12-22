import { AsyncLocalStorage } from 'node:async_hooks';

import { pino } from 'pino';

export type Logger = pino.Logger;

/** Carries the id of the HTTP request being served to every log line written while serving it. */
export const requestContext = new AsyncLocalStorage<{ requestId: string }>();

/**
 * What is safe to log about an error. Database errors carry the failed query and its
 * parameters in their message (a token hash, a profile); the underlying cause says what
 * went wrong without them.
 */
export function describeError(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { type: typeof error };
  const cause = error.cause instanceof Error ? error.cause : null;
  const code = (cause as { code?: unknown } | null)?.code ?? (error as { code?: unknown }).code;
  // Drizzle wraps a failed query as "Failed query: <sql>\nparams: <values>".
  if (error.message.startsWith('Failed query:')) {
    return { type: 'DatabaseQueryError', message: cause?.message ?? 'database query failed', code };
  }
  return { type: error.name, message: error.message, code, stack: error.stack };
}

/**
 * Structured JSON logs. Request bodies and headers are never passed to the logger;
 * the redact list is a second line of defence in case one slips through.
 */
export function createLogger(level: string, destination?: pino.DestinationStream): Logger {
  const options: pino.LoggerOptions = {
    level,
    mixin: () => ({ requestId: requestContext.getStore()?.requestId }),
    serializers: { err: describeError },
    redact: {
      paths: ['authorization', 'token', 'password', '*.authorization', '*.token', '*.password'],
      censor: '[redacted]',
    },
  };
  return destination ? pino(options, destination) : pino(options);
}
