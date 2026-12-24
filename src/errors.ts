// One error vocabulary for REST and MCP. Services throw AppError; the HTTP layer and the
// MCP layer turn it into the same JSON shape, so a client sees the same code on both.

export const ERROR_CODES = [
  'VALIDATION_ERROR',
  'UNAUTHENTICATED',
  'NOT_FOUND',
  'RESTAURANT_CLOSED',
  'DIET_VIOLATION',
  'ALLERGEN_VIOLATION',
  'ALLERGEN_NOT_TRACKED',
  'OUTSIDE_DELIVERY_CITY',
  'CART_RESTAURANT_MISMATCH',
  'QUANTITY_LIMIT_EXCEEDED',
  'CART_EMPTY',
  'OVER_BUDGET',
  'CONFIRMATION_REQUIRED',
  'CONFIRMATION_INVALID',
  'CONFIRMATION_EXPIRED',
  'CONFIRMATION_STALE',
  'CONFIRMATION_ALREADY_USED',
  'SECOND_CONFIRMATION_REQUIRED',
  'INVALID_STATE',
  'RATE_LIMITED',
  'SERVICE_UNAVAILABLE',
  'INTERNAL_ERROR',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export interface AppErrorOptions {
  /** Structured facts about the failure (ids, limits). Never secrets. */
  details?: Record<string, unknown>;
  /** One sentence telling the caller what to do next. */
  nextStep?: string;
  /** True when repeating the same call later may succeed. */
  retryable?: boolean;
  /** Extra top-level fields that help the caller recover (for example an existing order id). */
  recovery?: Record<string, unknown>;
}

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown>;
  readonly nextStep: string | null;
  readonly retryable: boolean;
  readonly recovery: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, options: AppErrorOptions = {}) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.details = options.details ?? {};
    this.nextStep = options.nextStep ?? null;
    this.retryable = options.retryable ?? false;
    this.recovery = options.recovery ?? {};
  }
}

export interface ErrorBody {
  ok: false;
  error: {
    code: ErrorCode;
    message: string;
    retryable: boolean;
    details: Record<string, unknown>;
    next_step: string | null;
  };
  [recoveryField: string]: unknown;
}

/** The wire shape of a failure, shared by REST responses and MCP tool results. */
export function toErrorBody(error: AppError): ErrorBody {
  return {
    ...error.recovery,
    ok: false,
    error: {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      details: error.details,
      next_step: error.nextStep,
    },
  };
}

/** Anything that is not an AppError is a bug: report it without leaking its text. */
export function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  return new AppError('INTERNAL_ERROR', 'Something went wrong on the server.', { retryable: true });
}

const HTTP_STATUS: Partial<Record<ErrorCode, number>> = {
  VALIDATION_ERROR: 400,
  UNAUTHENTICATED: 401,
  NOT_FOUND: 404,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
  SERVICE_UNAVAILABLE: 503,
};

/** REST status for an error code; business refusals are 409 (the request was understood). */
export function httpStatusFor(code: ErrorCode): number {
  return HTTP_STATUS[code] ?? 409;
}
