// A spending limit the person states in chat ("under ₹300") is a hard rule for the order.
// It is read here, by code, and stored on the server by the agent loop before the model
// runs, so keeping it never depends on the model noticing it or remembering it.
//
// A number counts as a limit only with a money context: a currency mark next to it, or the
// word "budget" in front of it. "Under 30 minutes" and "2 dosas" are never read as a limit.

/** Only this much of a message is read; the chat endpoint accepts no longer message anyway. */
const CHARS_READ = 1000;

// An amount and the currency marks that may touch it: "₹300", "rs. 1,500", "300 rupees",
// "1.5k". Every gap is at most two characters wide, so the time to match grows in a straight
// line with the length of the text.
const AMOUNT =
  /(₹|\brs\.?|\binr)?[ \t]{0,2}(\d{1,3}(?:,\d{2,3})+|\d+(?:\.\d+)?)(k\b)?[ \t]{0,2}(rupees?\b|rupaye\b|rupay\b|rs\b\.?|inr\b|₹|\/-)?/g;

// The words that make an amount a limit, directly before it or directly after it.
const WORD_BEFORE =
  /[^a-z](under|below|within|upto|up to|at most|max(?:imum)?(?: of)?|less than|not more than|no more than|not over|budget(?: of| is|:)?)[ \t]{0,2}$/;
const WORD_AFTER = /^[ \t]{0,2}(budget|max(?:imum)?|limit|ke andar|se kam|tak)\b/;
const LOOK_BACK = 40;
const LOOK_AHEAD = 16;

const LARGEST_LIMIT = 10_000_000;

/** "1,500" → 1500, "1.5k" → 1500, "299.50" → 299 (rounded down: the stricter reading). */
function toRupees(digits: string, thousands: boolean): number | null {
  const value = Number(digits.replaceAll(',', '')) * (thousands ? 1000 : 1);
  if (!Number.isFinite(value)) return null;
  const rupees = Math.floor(value);
  return rupees >= 1 && rupees <= LARGEST_LIMIT ? rupees : null;
}

/** The limit stated in one message, in whole rupees, or null. Of several, the lowest. */
export function statedLimit(message: string): number | null {
  const text = message.slice(0, CHARS_READ).toLowerCase();
  const found: number[] = [];

  for (const match of text.matchAll(AMOUNT)) {
    const [whole, currencyBefore, digits = '', thousands, currencyAfter] = match;
    const start = match.index;
    const digitsAt = text.indexOf(digits, start);
    // "D9001" and "4.5" inside a longer number are not amounts.
    if (!currencyBefore && /[a-z\d.,]/.test(text[digitsAt - 1] ?? ' ')) continue;

    // A space is put in front so that a limit word at the very start has something before it.
    const before = ` ${text.slice(Math.max(0, start - LOOK_BACK), start)}`;
    const after = text.slice(start + whole.length, start + whole.length + LOOK_AHEAD);
    const wordBefore = WORD_BEFORE.exec(before)?.[1];
    const wordAfter = WORD_AFTER.exec(after)?.[1];
    const hasCurrency = Boolean(currencyBefore) || Boolean(currencyAfter);

    // "under ₹300", "below 300 rupees", "budget 300"; or "₹300 budget", "300 rupaye ke andar".
    // Without a currency mark only "budget <amount>" counts: "max 2 dishes" is a count.
    const isLimit =
      (wordBefore !== undefined && (hasCurrency || wordBefore.startsWith('budget'))) ||
      (wordAfter !== undefined && hasCurrency);
    if (!isLimit) continue;

    const rupees = toRupees(digits, thousands !== undefined);
    if (rupees !== null) found.push(rupees);
  }
  return found.length > 0 ? Math.min(...found) : null;
}
