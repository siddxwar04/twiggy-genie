function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Reads a request body as an object without trusting the Content-Type header.
 * A test script may post JSON as text/plain, or a form instead of JSON; both describe the
 * same object, so both are accepted. Returns null when the body is not an object at all.
 */
export function parseLooseBody(raw: string): Record<string, unknown> | null {
  const text = raw.trim();
  if (text === '') return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    // Broken JSON must not be mistaken for a form just because it contains "=".
    if (/^[[{"]/.test(text) || !text.includes('=')) return null;
    // No prototype, so a field named "__proto__" is stored like any other.
    const form: Record<string, unknown> = Object.create(null);
    for (const [key, value] of new URLSearchParams(text)) {
      const existing = form[key];
      if (existing === undefined) form[key] = value;
      else form[key] = Array.isArray(existing) ? [...existing, value] : [existing, value];
    }
    return form;
  }
}
