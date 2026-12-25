// The data lists the allergens a dish declares. It cannot promise that one is absent, so the
// app never says "dairy-free": it says "no listed dairy allergen". The prompt asks the model
// for this, and a prompt is a request, not a rule: a model given a dairy constraint wrote
// "vegetarian and dairy-free" in its reply. So the wording is corrected here, in code, before
// any reply is shown.
//
// What this covers: "<allergen>-free" in the spellings a model produces (a hyphen of any
// kind, a space), lists of them, "free of <allergen>", and "safe for a <allergen> allergy".
// What it cannot cover: the bare word "safe" and claims put some other way. Those rest on
// the prompt, and on the fact that every dish shown was filtered by the server.

/** How a model names an allergen, and the name the data uses for it. */
const DATA_NAME: Record<string, string> = {
  dairy: 'dairy',
  lactose: 'dairy',
  milk: 'dairy',
  gluten: 'gluten',
  wheat: 'gluten',
  soy: 'soy',
  soya: 'soy',
  peanut: 'peanut',
  treenut: 'tree nut',
  nut: 'nut',
  egg: 'egg',
  shellfish: 'shellfish',
};
/** "allergen-free", "free of allergens": every allergen at once. */
const ALL = 'allergens?|allerg(?:y|ies)';
const ALLERGEN = 'dairy|lactose|milk|gluten|wheat|soya?|peanuts?|tree[\\s-]?nuts?|nuts?|eggs?|shellfish';
/** A noun the claim is attached to: "a dairy-free dish" becomes "a dish with no listed dairy allergen". */
const THING =
  'dish|dishes|option|options|meal|meals|item|items|food|foods|choice|choices|order|orders|one|ones|pick|picks|alternative|alternatives';
/** Between the allergen and "free": a space or any of the hyphens and dashes a model writes. */
const JOIN = '[-\\u2010-\\u2015\\s]';
/** Between two members of a list: ", ", " and ", ", and ", " or ", " & ". */
const BETWEEN = '(?:\\s*,\\s*(?:(?:and|or)\\s+)?|\\s+(?:and|or|&)\\s+)';

const ONE_FREE = `(?:${ALLERGEN}|${ALL})${JOIN}free`;
const NAMES = `(?:${ALLERGEN}|${ALL})(?:${BETWEEN}(?:${ALLERGEN}|${ALL}))*`;

/**
 * One pattern for every form, so a replacement is never read a second time.
 * 1. "dairy-free", "dairy-free and gluten-free", with the noun that follows, if any.
 * 2. "free of dairy", "free from eggs and nuts".
 * 3. "safe for a peanut allergy".
 * Not after "not": "this is not dairy-free" claims nothing that the data cannot support. An
 * "is" or "are" in front is taken along, so "it is dairy-free" can become "it has no listed
 * dairy allergen".
 */
const CLAIM = new RegExp(
  `(?<be>\\b(?:is|are)\\s+)?(?<!\\b(?:not|never)\\s+|n't\\s+)\\b(?:${[
    `(?<run>${ONE_FREE}(?:${BETWEEN}${ONE_FREE})*)\\b(?<thing>\\s+(?:${THING})\\b)?`,
    `free\\s+(?:of|from)\\s+(?:any\\s+|all\\s+)?(?<listed>${NAMES})\\b`,
    `safe\\s+for\\s+(?:(?:a|an|any|your|their|people\\s+with|someone\\s+with|those\\s+with)\\s+)*(?<allergy>${NAMES})\\s+allerg(?:y|ies)\\b`,
  ].join('|')})`,
  'giu',
);
const NAME = new RegExp(`${ALLERGEN}|${ALL}`, 'giu');

/** The data's names for the allergens a claim mentions, each once; `null` when it means all of them. */
function namesIn(claim: string): string[] | null {
  const names: string[] = [];
  for (const [written] of claim.matchAll(NAME)) {
    const key = written.toLowerCase().replace(/[\s-]/g, '');
    const name = DATA_NAME[key] ?? DATA_NAME[key.replace(/s$/, '')];
    if (name === undefined) return null;
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

/** "with no listed dairy allergen", "with no listed dairy, gluten or soy allergen", "with no listed allergens". */
function supported(claim: string): string {
  const names = namesIn(claim);
  if (names === null || names.length === 0) return 'with no listed allergens';
  const last = names.at(-1);
  const list = names.length === 1 ? last : `${names.slice(0, -1).join(', ')} or ${last}`;
  return `with no listed ${list} allergen`;
}

/**
 * The snapshot the model is given at the start of a turn, when a model copies it into its
 * answer. A model asked for "my usual" with nothing remembered began its reply with the
 * whole block. It is the customer's own profile and cart, so nothing leaked, but it is not
 * something to show. An unfinished block runs to the end of the text.
 */
const STATE_BLOCK = /<state>[\s\S]*?(?:<\/state>\s*|$)/giu;

/**
 * The reply as it is shown: without a copied snapshot, and with every claim that an allergen
 * is absent put in the words the data supports. Nothing else is changed. It works on
 * allergen names, not on a list of known sentences.
 */
export function honestWording(text: string): string {
  return text.replace(STATE_BLOCK, '').replace(CLAIM, (whole: string, ...rest: unknown[]) => {
    const groups = rest.at(-1) as Partial<Record<'be' | 'run' | 'thing' | 'listed' | 'allergy', string>>;
    const thing = groups.thing?.trim();
    const be = groups.be?.trim();
    const phrase = supported(groups.run ?? groups.listed ?? groups.allergy ?? whole);
    let said = phrase;
    if (thing) said = `${be ? `${be} ` : ''}${thing} ${phrase}`;
    else if (be) said = `${be.toLowerCase() === 'is' ? 'has' : 'have'} ${phrase.slice('with '.length)}`;
    // "Dairy-free options include…" stays a sentence that begins with a capital.
    const startsHigh = whole[0] !== whole[0]?.toLowerCase();
    return startsHigh ? `${said[0]?.toUpperCase()}${said.slice(1)}` : said;
  });
}

/**
 * While a reply streams, this many of its last words are not shown yet: a claim that is still
 * being written ("safe for people with a peanut allergy", a list that goes on) must be
 * complete before any of it is shown.
 */
const WORDS_HELD_BACK = 8;

/** Where the last `WORDS_HELD_BACK` words of the text begin. */
function startOfLastWords(text: string): number {
  let position = text.length;
  for (let word = 0; word < WORDS_HELD_BACK; word += 1) {
    while (position > 0 && /\s/.test(text[position - 1] as string)) position -= 1;
    while (position > 0 && !/\s/.test(text[position - 1] as string)) position -= 1;
  }
  return position;
}

/**
 * How much of the text can be shown now: everything before the held-back words, and nothing
 * of a claim that reaches into them, because that claim may still grow.
 */
function shownLength(text: string): number {
  let cut = startOfLastWords(text);
  for (const pattern of [STATE_BLOCK, CLAIM]) {
    for (const found of text.matchAll(pattern)) {
      if (found.index < cut && found.index + found[0].length > cut) cut = found.index;
    }
  }
  // The opening of a snapshot may itself be arriving in pieces ("<sta").
  const opening = /<(?:s(?:t(?:a(?:te?)?)?)?)?$/iu.exec(text.slice(0, cut));
  if (opening) cut = opening.index;
  // "not" decides whether the words after it are a claim, so it is not shown before them.
  const before = /(?:\b(?:not|never)|n't)\s*$/iu.exec(text.slice(0, cut));
  return before ? before.index : cut;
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
    // Should a later word still change what was shown, nothing more is shown piece by piece;
    // the whole corrected text follows at the end either way.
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
