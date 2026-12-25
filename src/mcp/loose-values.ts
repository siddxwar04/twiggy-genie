// Loose reading of simple argument values: "2" is 2, "true" is true. Callers of a tool
// are scripts and language models, and both send numbers and flags as text now and then.
// Anything that is not clearly a number or a flag is left for the schema to refuse.

export const asNumber = (value: unknown): unknown =>
  typeof value === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(value) ? Number(value) : value;

export const asBoolean = (value: unknown): unknown => {
  if (value === 1) return true;
  if (value === 0) return false;
  if (typeof value !== 'string') return value;
  const text = value.trim().toLowerCase();
  if (text === 'true' || text === 'yes' || text === '1') return true;
  if (text === 'false' || text === 'no' || text === '0') return false;
  return value;
};

export const asLowerCase = (value: unknown): unknown =>
  typeof value === 'string' ? value.trim().toLowerCase() : value;
