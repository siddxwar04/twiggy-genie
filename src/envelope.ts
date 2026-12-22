import type { AuthUser } from './auth/tokens.ts';
import { type AppError, toErrorBody } from './errors.ts';
import { profileWarnings, type Warning } from './policy/warnings.ts';

// The response shape shared by MCP tool results and the REST routes that mirror them.
// Results are flat: the payload's fields sit at the top level next to `ok`, `warnings`
// and `profile`, so a script can read `result.total` without unwrapping anything.

function profileEcho(user: AuthUser) {
  return { diet: user.diet, allergens: user.allergens, city: user.city, budget: user.budget };
}

export function successBody(user: AuthUser, payload: object): Record<string, unknown> {
  // `ok` and `profile` are taken out of the payload so that it can never overwrite ours.
  const {
    warnings = [],
    ok: _ok,
    profile: _profile,
    ...fields
  } = payload as { warnings?: Warning[]; ok?: unknown; profile?: unknown };
  return {
    ok: true,
    ...fields,
    warnings: [...profileWarnings(user), ...warnings],
    profile: profileEcho(user),
  };
}

export function failureBody(user: AuthUser, error: AppError): Record<string, unknown> {
  return {
    ...toErrorBody(error),
    warnings: profileWarnings(user),
    profile: profileEcho(user),
  };
}
