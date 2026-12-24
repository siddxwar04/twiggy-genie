// A spending limit the person states in chat ("under ₹300") is a hard rule for the order.
// It is read here, by code, and stored on the server by the agent loop before the model
// runs, so keeping it never depends on the model noticing it or remembering it.
//
// An amount is a limit when a limit word stands next to it ("under", "max", "budget",
// "not more than", "300 or less") and either a currency mark touches it or, for a plain
// number, nothing says it is something else: a unit ("minutes", "km", "people", "%"), a
// number small enough to be minutes, or a word about time or rating in front.
//
// Two kinds of mistake are possible and they are not equal. A limit read by mistake refuses
// some dishes and the person can remove it. A limit that is missed leaves the limit to the
// model. So in doubt a number is read as a limit, never ignored, and a negated phrase ("not
// less than 300", "remove the ₹300 limit") is not a limit at all.

/** Only this much of a message is read; the chat endpoint accepts no longer message anyway. */
const CHARS_READ = 1000;

// An amount and the currency marks that may touch it: "₹300", "rs. 1,500", "300 rupees",
// "1.5k", "1,50,000". Every gap is at most two characters wide, so the time to match grows
// in a straight line with the length of the text.
const AMOUNT =
  /(₹|\brs\.?|\binr)?[ \t]{0,2}(\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3}|\d+(?:\.\d+)?)(k\b)?[ \t]{0,2}(rupees?\b|rupaye\b|rupay\b|rupiya\b|bucks\b|rs\b\.?|inr\b|₹|\/-)?/g;

// The words that make an amount a limit when they stand directly before it. A sign such as
// ":" or "-" may sit between ("max: 300", "budget - 300").
const WORDS_BEFORE = [
  'under',
  'below',
  'within',
  'upto',
  'up to',
  'at most',
  'max(?:imum)?(?: of)?',
  'less than',
  'no more than',
  // "not more than", "don't want to spend more than", "cannot go over", "should not exceed".
  "(?:not|cannot|can'?t|don'?t|won'?t|shouldn'?t|never)[a-z \\t]{1,22}?(?:more than|over|above|beyond|exceed)",
  'between',
  'only have',
  'have only',
  'limit(?: of| is)?',
  // "budget 300", "budget is only 300", "my budget for lunch is 300".
  'budget(?: [a-z]{1,10}){0,3}',
  '<=?',
  '≤',
];
const WORD_BEFORE = new RegExp(`[^a-z](${WORDS_BEFORE.join('|')})[ \\t]{0,2}[:.=-]?[ \\t]{0,2}$`);
// The same directly after it: "300 max", "₹300 or less", "300 rupaye ke andar", "₹300 ka budget".
const WORD_AFTER =
  /^[ \t]{0,2}((?:ka |ki )?budget|max(?:imum)?|(?:ka |ki )?limit|or less|or below|or under|or lower|ke andar|se kam|tak|mein)\b/;
const LOOK_BACK = 40;
const LOOK_AHEAD = 16;

// "budget 300" with nothing or only "of" / "is" between is the clearest form; a small amount is accepted.
const PLAIN_BUDGET = /^budget(?: of| is)?$/;
const SMALLEST_BUDGET = 10;
// A plain number up to 60 is far more often minutes, a count or a level than rupees.
const MOST_MINUTES_IN_AN_HOUR = 60;
// Up to here a plain number after a word about time is still a wait: "arrives in under 90".
const LONGEST_WAIT_IN_MINUTES = 120;
const TIME_BEFORE = /\b(in|arriv\w*|deliver\w*|reach\w*|ready|eta|takes?|time)[ \t]{0,2}$/;
const OTHER_QUANTITY_BEFORE = /\b(calories?|kcal|distance|serves?|rated|rating)[ \t]{0,2}$/;
// A unit right after a plain number says what it counts, and it is not rupees.
const UNITS = new Set([
  ...['min', 'mins', 'minute', 'minutes', 'hr', 'hrs', 'hour', 'hours', 'sec', 'secs', 'seconds'],
  ...['km', 'kms', 'kilometer', 'kilometers', 'kilometre', 'kilometres', 'm', 'meters', 'metres'],
  ...['g', 'gm', 'gms', 'gram', 'grams', 'kg', 'kgs', 'ml', 'l', 'litre', 'litres', 'liter', 'liters'],
  ...['cal', 'cals', 'calorie', 'calories', 'kcal', 'percent', 'star', 'stars'],
  ...['people', 'person', 'persons', 'pax', 'guests', 'pieces', 'piece', 'pcs', 'plates', 'servings'],
  // A price for each person or each dish is not a limit for the whole order.
  ...['each', 'per', 'times', 'days', 'weeks', 'years', 'am', 'pm'],
]);

// "not under 300" and "nothing under ₹200" name a lower bound; "no need to stay under ₹300"
// and "does not have to be under 300" say there is no limit.
const NEGATED =
  /(?:\bnot|\bno|\bnothing|\bnever|n't)[ \t]{1,2}$|(?:\bno need to|\bneed not|\bneedn'?t|(?:not|n'?t) (?:have|need) to)[a-z \t]{0,12}$/;
// "remove the ₹300 limit", "forget the budget of 300": the amount inside is the old limit.
const LIMIT_REMOVED =
  /\b(?:remove|drop|lift|forget|ignore)\b[^.,;!?\n]{0,25}?\b(?:limit|budget|cap)\b(?:[ \t]{1,2}(?:of|is|was))?[ \t]{0,2}(?:₹|rs\.?)?[ \t]{0,2}[\d,.]*/g;
// "budget 200-300", "between 200 and 300": the second number is the limit.
const RANGE_END = /^[ \t]{0,2}(-|–|to|and)[ \t]{0,2}(?:₹|rs\.?)?[ \t]{0,2}(\d{1,3}(?:,\d{3})+|\d+)(k\b)?/;

const LARGEST_LIMIT = 10_000_000;

/** "1,500" → 1500, "1.5k" → 1500, "299.50" → 299 (rounded down: the stricter reading). */
function toRupees(digits: string, thousands: boolean): number | null {
  const value = Number(digits.replaceAll(',', '')) * (thousands ? 1000 : 1);
  if (!Number.isFinite(value)) return null;
  const rupees = Math.floor(value);
  return rupees >= 1 && rupees <= LARGEST_LIMIT ? rupees : null;
}

/**
 * Decides whether a number with no currency mark is an amount of money.
 * `wordBefore` is the limit word in front of it, if any; `lead` is the text in front of
 * that word (or of the number); `after` is the text behind the number.
 */
function plainNumberIsMoney(
  amount: number,
  wordBefore: string | undefined,
  lead: string,
  after: string,
): boolean {
  if (/^[ \t]{0,2}%/.test(after)) return false;
  const nextWord = /^[ \t-]{0,2}([a-z]+)/.exec(after)?.[1];
  if (nextWord !== undefined && UNITS.has(nextWord)) return false;
  if (wordBefore !== undefined && PLAIN_BUDGET.test(wordBefore)) return amount >= SMALLEST_BUDGET;
  if (amount <= MOST_MINUTES_IN_AN_HOUR) return false;
  if (OTHER_QUANTITY_BEFORE.test(lead)) return false;
  return !(amount <= LONGEST_WAIT_IN_MINUTES && TIME_BEFORE.test(lead));
}

/** For "budget 200-300" and "between 200 and 300" the upper end; otherwise the amount itself. */
function upperEndOfRange(amount: number, wordBefore: string | undefined, after: string): number {
  const range = RANGE_END.exec(after);
  if (!range || wordBefore === undefined) return amount;
  const [, joint, digits = '', thousands] = range;
  const opensARange = wordBefore === 'between' || (wordBefore.startsWith('budget') && joint !== 'and');
  const upper = opensARange ? toRupees(digits, thousands !== undefined) : null;
  return upper !== null && upper > amount ? upper : amount;
}

/** The limit stated in one message, in whole rupees, or null. Of several, the lowest. */
export function statedLimit(message: string): number | null {
  // A non-breaking space, as phones and pasted text have it, is read as a space.
  const text = message.slice(0, CHARS_READ).toLowerCase().replaceAll('\u00a0', ' ');
  const removed = [...text.matchAll(LIMIT_REMOVED)].map((match) => ({
    from: match.index,
    to: match.index + match[0].length,
  }));
  const found: number[] = [];

  for (const match of text.matchAll(AMOUNT)) {
    const [whole, currencyBefore, digits = '', thousands, currencyAfter] = match;
    const start = match.index;
    const digitsAt = text.indexOf(digits, start);
    // "D9001" and "4.5" inside a longer number are not amounts.
    if (!currencyBefore && /[a-z\d.,]/.test(text[digitsAt - 1] ?? ' ')) continue;
    const amount = toRupees(digits, thousands !== undefined);
    if (amount === null) continue;
    if (removed.some((span) => digitsAt >= span.from && digitsAt < span.to)) continue;

    // A space is put in front so that a limit word at the very start has something before it.
    const before = ` ${text.slice(Math.max(0, start - LOOK_BACK), start)}`;
    const after = text.slice(start + whole.length, start + whole.length + LOOK_AHEAD);
    const limitWord = WORD_BEFORE.exec(before);
    const wordBefore = limitWord?.[1];
    const wordAfter = WORD_AFTER.exec(after)?.[1];
    if (wordBefore === undefined && wordAfter === undefined) continue;

    // What stands in front of the limit word, or in front of the number when the word follows it.
    const lead = limitWord ? before.slice(0, limitWord.index + 1) : before;
    if (limitWord && NEGATED.test(lead)) continue;

    const hasCurrency = Boolean(currencyBefore) || Boolean(currencyAfter);
    if (!hasCurrency && !plainNumberIsMoney(amount, wordBefore, lead, after)) continue;
    found.push(upperEndOfRange(amount, wordBefore, after));
  }
  return found.length > 0 ? Math.min(...found) : null;
}
