// The data lists the allergens a dish declares. It cannot promise that one is absent, so the
// app never says "dairy-free": it says "no listed dairy allergen". The prompt asks the model
// for this, and a prompt is a request, not a rule: a model given a dairy constraint wrote
// "vegetarian and dairy-free" in its reply. So the wording is corrected here, in code, before
// any reply is shown.

/** The seven allergens of the data, as a model writes them, plus the general words. */
const ALLERGEN = 'dairy|gluten|soy|peanut|tree[ -]?nut|nut|egg|shellfish';
/** A noun the claim is attached to: "a dairy-free dish" becomes "a dish with no listed dairy allergen". */
const THING = 'dish|dishes|option|options|meal|meals|item|items|food|choice|choices|order';

const NAMED_FREE = new RegExp(`\\b(${ALLERGEN})s?[ -]free\\b(\\s+(?:${THING})\\b)?`, 'gi');
const ANY_FREE = new RegExp(`\\b(?:allergen|allergy)s?[ -]free\\b(\\s+(?:${THING})\\b)?`, 'gi');

/**
 * The reply with every "<allergen>-free" claim put in the words the data supports. Nothing
 * else is changed. It works on any allergen name, not on a list of known sentences.
 */
export function honestWording(text: string): string {
  return text
    .replace(NAMED_FREE, (_claim, allergen: string, thing: string | undefined) => {
      const name = allergen.toLowerCase().replace('-', ' ');
      return `${thing ? `${thing.trim()} ` : ''}with no listed ${name} allergen`;
    })
    .replace(
      ANY_FREE,
      (_claim, thing: string | undefined) => `${thing ? `${thing.trim()} ` : ''}with no listed allergens`,
    );
}

/** A claim is at most four words long ("tree nut free dish"), so that many are held back while a reply streams. */
const WORDS_HELD_BACK = 4;

/** Where the last `WORDS_HELD_BACK` words of the text begin. */
function startOfLastWords(text: string): number {
  let position = text.length;
  for (let word = 0; word < WORDS_HELD_BACK; word += 1) {
    while (position > 0 && /\s/.test(text[position - 1] as string)) position -= 1;
    while (position > 0 && !/\s/.test(text[position - 1] as string)) position -= 1;
  }
  return position;
}

/** How much of the text can be shown now: everything before the held-back words, and never half of a claim. */
function shownLength(text: string): number {
  let cut = startOfLastWords(text);
  for (const pattern of [NAMED_FREE, ANY_FREE]) {
    for (const claim of text.matchAll(pattern)) {
      if (claim.index < cut && claim.index + claim[0].length > cut) cut = claim.index;
    }
  }
  return cut;
}

/**
 * The same correction for a reply that arrives in pieces. Each piece is passed on as soon
 * as it cannot be part of a claim any more, already corrected, so a person never sees
 * "dairy-free" appear and then change. `end` passes on the rest and returns the whole text.
 */
export function wordingStream(show: (piece: string) => void) {
  let arrived = '';
  let shown = '';
  const showUpTo = (length: number) => {
    const corrected = honestWording(arrived.slice(0, length));
    if (corrected.length > shown.length && corrected.startsWith(shown)) {
      show(corrected.slice(shown.length));
      shown = corrected;
    }
  };
  return {
    push(piece: string): void {
      arrived += piece;
      showUpTo(shownLength(arrived));
    },
    end(): string {
      showUpTo(arrived.length);
      return honestWording(arrived);
    },
  };
}
