import { ALLERGENS, type Allergen, type City, type Diet } from '../policy/vocabulary.ts';

// Turns whatever a caller sends as {diet, allergens, city, budget} into a profile the rest
// of the system can enforce. The rule throughout: when a value is not clearly understood,
// take the STRICTER reading (or record it as unknown). A misspelling may make a profile
// more careful than intended; it should not make it less careful.

export interface NormalisedProfile {
  diet: Diet;
  allergens: Allergen[];
  /** Allergens the caller named that the catalogue does not track. */
  unknownAllergens: string[];
  city: City | null;
  budget: number | null;
  /** What was guessed, for a human to read later. */
  notes: string | null;
}

const MAX_BUDGET = 10_000_000;
const MAX_UNKNOWN_ALLERGENS = 10;
const MAX_DEPTH = 4;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Lower-case letters only: "Non-Veg " and "nonveg" become the same stem. */
function letters(text: string): string {
  return text.toLowerCase().replace(/[^a-z]/g, '');
}

/** Lower-case words, split wherever something is not a letter or a digit (in any script). */
function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== '');
}

/** Caller text is untrusted; keep only a short, harmless part of it for notes. */
function clean(text: string, maxLength: number): string {
  return text
    .replace(/[^a-zA-Z0-9 ,+-]/g, '')
    .trim()
    .slice(0, maxLength);
}

/**
 * Every string found in a value: strings themselves, array elements, object values, and
 * the keys of an object whose value is `true` ({"peanut": true}). Nesting is followed only
 * a few levels deep, so a hostile, deeply nested body cannot exhaust the stack.
 */
function strings(value: unknown, depth = 0): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value === 'number' || typeof value === 'bigint') return [String(value)];
  if (depth >= MAX_DEPTH) return [];
  if (Array.isArray(value)) return value.flatMap((item) => strings(item, depth + 1));
  if (isRecord(value)) {
    return Object.entries(value).flatMap(([key, item]) => (item === true ? [key] : strings(item, depth + 1)));
  }
  return [];
}

// ---------------------------------------------------------------------------- diet

// The one permissive answer ("eats everything") is given only for these exact spellings.
const EATS_EVERYTHING = /^(any|all|none|nonveg|nonvegetarians?|omnivore|everything)$/;
// Words that turn a statement around: "no egg", "eggless", "egg-free", "non-egg".
const NEGATION =
  /^(no|not|non|never|without|excluding|exclude|excludes|except|avoid|avoids|avoiding|minus|dont|free|less)$/;

function isNegated(text: string): boolean {
  return words(text).some((word) => NEGATION.test(word) || /(less|free)$/.test(word) || /^non/.test(word));
}

export function normaliseDiet(value: unknown): { diet: Diet; note: string | null } {
  if (value === null || value === undefined) return { diet: 'nonveg', note: null };
  const text = strings(value).join(' ');
  if (typeof value === 'string' && text.trim() === '') return { diet: 'nonveg', note: null };

  const stem = letters(text);
  if (EATS_EVERYTHING.test(stem)) return { diet: 'nonveg', note: null };
  if (stem.includes('jain')) return { diet: 'jain', note: null };
  // "Egg" widens a vegetarian diet, so it is accepted only when nothing in the text negates it.
  if (stem.includes('egg') && !isNegated(text)) return { diet: 'eggetarian', note: null };
  if (stem.includes('vegan')) {
    return { diet: 'veg', note: 'diet "vegan" is treated as veg; dairy is not excluded by the diet' };
  }
  if (/^veg(etarian)?s?$/.test(stem)) return { diet: 'veg', note: null };
  return {
    diet: 'veg',
    note: `diet "${clean(text, 60)}" was not matched exactly and is treated as veg, the stricter reading`,
  };
}

// ------------------------------------------------------------------------ allergens

const ALLERGEN_STEMS: ReadonlyArray<readonly [stem: string, allergen: Allergen]> = [
  ['peanut', 'peanut'],
  ['groundnut', 'peanut'],
  ['treenut', 'tree_nut'],
  ['almond', 'tree_nut'],
  ['cashew', 'tree_nut'],
  ['walnut', 'tree_nut'],
  ['pistachio', 'tree_nut'],
  ['dairy', 'dairy'],
  ['milk', 'dairy'],
  ['lactose', 'dairy'],
  ['gluten', 'gluten'],
  ['wheat', 'gluten'],
  ['soy', 'soy'],
  ['egg', 'egg'],
  ['shellfish', 'shellfish'],
  ['prawn', 'shellfish'],
  ['shrimp', 'shellfish'],
  ['crab', 'shellfish'],
];

// Words that carry no allergen: ways of saying "none", and the filler around a list.
const NOT_AN_ALLERGEN = new Set(
  (
    'none no not nil na n null nothing false true undefined 0 ' +
    'a an and or but the to of in on at by as for from with i im am is are be my me it this that ' +
    'have has known any all also both only just very can cannot cant do does dont eat eats eating ' +
    'avoid avoids avoiding please ' +
    'allergy allergies allergic allergen allergens intolerance intolerant sensitivity sensitive ' +
    'free product products item items food foods based containing contains severe mild'
  ).split(' '),
);

// Two-word names are joined before matching: "tree nut" → "treenut".
const COMPOUNDS: Record<string, string[]> = {
  tree: ['nut', 'nuts'],
  ground: ['nut', 'nuts'],
  shell: ['fish'],
};

function joinCompounds(list: string[]): string[] {
  const joined: string[] = [];
  for (let index = 0; index < list.length; index += 1) {
    const word = list[index] ?? '';
    const next = list[index + 1] ?? '';
    if (Object.hasOwn(COMPOUNDS, word) && COMPOUNDS[word]?.includes(next)) {
      joined.push(word + next);
      index += 1;
    } else {
      joined.push(word);
    }
  }
  return joined;
}

/**
 * Every word must be accounted for: it is filler, it maps to a tracked allergen, or it is
 * kept as an unknown allergen. Nothing the caller wrote is silently dropped.
 */
export function normaliseAllergens(value: unknown): { allergens: Allergen[]; unknownAllergens: string[] } {
  const known = new Set<Allergen>();
  const unknown = new Set<string>();

  for (const word of joinCompounds(strings(value).flatMap(words))) {
    if (NOT_AN_ALLERGEN.has(word)) continue;
    if (!/^[a-z]+$/.test(word)) {
      // Another script or a number: it cannot be matched, and must not be ignored.
      unknown.add('unrecognised');
    } else if (word === 'nut' || word === 'nuts') {
      known.add('peanut');
      known.add('tree_nut');
    } else {
      const matches = ALLERGEN_STEMS.filter(([stem]) => word.includes(stem));
      if (matches.length === 0) unknown.add(word.slice(0, 40));
      for (const [, allergen] of matches) known.add(allergen);
    }
  }

  return {
    allergens: ALLERGENS.filter((allergen) => known.has(allergen)),
    unknownAllergens: [...unknown].slice(0, MAX_UNKNOWN_ALLERGENS),
  };
}

// ----------------------------------------------------------------------------- city

const CITY_STEMS: ReadonlyArray<readonly [stem: string, city: City]> = [
  ['bengaluru', 'Bengaluru'],
  ['bangalore', 'Bengaluru'],
  ['chennai', 'Chennai'],
  ['madras', 'Chennai'],
  ['delhi', 'Delhi'],
  ['hyderabad', 'Hyderabad'],
  ['mumbai', 'Mumbai'],
  ['bombay', 'Mumbai'],
  ['pune', 'Pune'],
];

export function normaliseCity(value: unknown): City | null {
  const stem = letters(strings(value).join(' '));
  return CITY_STEMS.find(([needle]) => stem.includes(needle))?.[1] ?? null;
}

// --------------------------------------------------------------------------- budget

export function normaliseBudget(value: unknown): number | null {
  const first = Array.isArray(value) || isRecord(value) ? strings(value)[0] : value;
  let amount: number | null = null;
  if (typeof first === 'number') {
    amount = first;
  } else if (typeof first === 'string') {
    // "₹1,500" → 1500; "1.5k" → 1500; "under 400 rupees" → 400.
    const match = /(\d+(?:\.\d+)?)\s*(k\b)?/i.exec(first.replace(/,/g, ''));
    if (match?.[1]) amount = Number(match[1]) * (match[2] ? 1000 : 1);
  }
  if (amount === null || !Number.isFinite(amount)) return null;
  const rupees = Math.floor(amount);
  return rupees >= 1 && rupees <= MAX_BUDGET ? rupees : null;
}

// -------------------------------------------------------------------------- profile

type ProfileField = 'diet' | 'allergens' | 'city' | 'budget';

/** Callers do not always use our exact key names: "Diet", "dietary_preference", "allergies", "max_budget". */
function fieldForKey(key: string): ProfileField | null {
  const stem = letters(key);
  if (stem.includes('allerg') || stem.includes('alerg')) return 'allergens';
  if (stem.startsWith('diet') || stem.startsWith('food')) return 'diet';
  if (stem.startsWith('city') || stem.startsWith('location')) return 'city';
  if (stem.includes('budget')) return 'budget';
  return null;
}

function pickFields(input: Record<string, unknown>): Partial<Record<ProfileField, unknown>> {
  const fields: Partial<Record<ProfileField, unknown>> = {};
  for (const [key, value] of Object.entries(input)) {
    const field = fieldForKey(key);
    if (field && !Object.hasOwn(fields, field)) fields[field] = value;
  }
  return fields;
}

function normalise(input: Record<string, unknown>): NormalisedProfile {
  let fields = pickFields(input);
  if (Object.keys(fields).length === 0) {
    // Nothing recognised at the top level: accept one level of wrapping, {"profile": {...}}.
    const wrapped = Object.values(input)
      .filter(isRecord)
      .map(pickFields)
      .find((inner) => Object.keys(inner).length > 0);
    if (wrapped) fields = wrapped;
  }

  const { diet, note } = normaliseDiet(fields.diet);
  const { allergens, unknownAllergens } = normaliseAllergens(fields.allergens);
  return {
    diet,
    allergens,
    unknownAllergens,
    city: normaliseCity(fields.city),
    budget: normaliseBudget(fields.budget),
    notes: note,
  };
}

/** Never throws. If the input defeats the code above, the result is the most careful profile. */
export function normaliseProfile(input: Record<string, unknown>): NormalisedProfile {
  try {
    return normalise(input);
  } catch {
    return {
      diet: 'veg',
      allergens: [],
      unknownAllergens: ['unrecognised'],
      city: null,
      budget: null,
      notes: 'the profile could not be read and was replaced by the most careful one',
    };
  }
}
