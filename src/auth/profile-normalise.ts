import type { Position } from '../policy/eta.ts';
import { DIET_STRICTNESS } from '../policy/rules.ts';
import { ALLERGENS, type Allergen, type City, type Diet } from '../policy/vocabulary.ts';

// Turns whatever a caller sends as {diet, allergens, city, budget} into a profile the rest
// of the system can enforce. The rule throughout: when a value is not clearly understood,
// take the STRICTER reading (or record it as unknown). A misspelling may make a profile
// more careful than intended; it should not make it less careful.
//
// A body may also carry the coordinates of a delivery point. That is not a safety field and
// is read separately (readDeliveryPoint, at the end): it is used as sent or not at all.

export interface NormalisedProfile {
  diet: Diet;
  allergens: Allergen[];
  /** Allergens the caller named that the catalogue does not track. */
  unknownAllergens: string[];
  city: City | null;
  budget: number | null;
  /** What was guessed or left out, one statement per line. Shown to the caller as a warning. */
  notes: string | null;
}

const MAX_BUDGET = 10_000_000;
const MAX_UNKNOWN_ALLERGENS = 10;
const MAX_DEPTH = 4;
export const MAX_NOTES_LENGTH = 500;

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

// The one permissive answer ("eats everything") is given only for these exact spellings,
// which include the usual misspellings of "non-vegetarian".
const EATS_EVERYTHING =
  /^(any|anything|all|none|everything|omnivor(e|es|ous)|norestrictions?|nopreferences?|nonveg(etarian|eterian|itarian|atarian|gie)?s?)$/;
// Words that turn a statement around: "no egg", "eggless", "egg-free", "non-egg".
const NEGATION =
  /^(no|not|non|never|without|excluding|exclude|excludes|except|avoid|avoids|avoiding|minus|dont|free|less)$/;

function isNegated(text: string): boolean {
  return words(text).some((word) => NEGATION.test(word) || /(less|free)$/.test(word) || /^non/.test(word));
}

export interface DietReading {
  diet: Diet;
  /** What was guessed, if anything. */
  note: string | null;
  /** False when the text matched no diet and the strictest one was assumed. */
  recognised: boolean;
  /** Tracked allergens that the diet text itself rules out ("vegetarian, no peanuts"). */
  excludes: Allergen[];
}

const NOTHING_STATED: DietReading = { diet: 'nonveg', note: null, recognised: true, excludes: [] };

export function normaliseDiet(value: unknown): DietReading {
  if (value === null || value === undefined) return NOTHING_STATED;
  const text = strings(value).join(' ');
  if (typeof value === 'string' && text.trim() === '') return NOTHING_STATED;

  const stem = letters(text);
  if (EATS_EVERYTHING.test(stem)) return NOTHING_STATED;
  // A restriction written into the diet text must not be lost just because it is in the wrong field.
  const excludes = allergensNamedIn(text);
  if (stem.includes('jain')) return { diet: 'jain', note: null, recognised: true, excludes };
  // "Egg" widens a vegetarian diet, so it is accepted only when nothing in the text negates it.
  if (stem.includes('egg') && !isNegated(text)) {
    return { diet: 'eggetarian', note: null, recognised: true, excludes };
  }
  if (stem.includes('vegan')) {
    return {
      diet: 'veg',
      note: 'diet "vegan" is not a tracked diet: it is treated as veg, and dishes listing dairy or egg are excluded',
      recognised: true,
      excludes: ALLERGENS.filter(
        (allergen) => allergen === 'dairy' || allergen === 'egg' || excludes.includes(allergen),
      ),
    };
  }
  if (/^veg(etarian)?s?$/.test(stem)) return { diet: 'veg', note: null, recognised: true, excludes };
  return {
    diet: 'veg',
    note: `diet "${clean(text, 60)}" was not matched exactly and is treated as veg, the stricter reading`,
    recognised: false,
    excludes,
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

/** The tracked allergens one word stands for: "peanuts" → peanut, "milk" → dairy, "nuts" → both nut kinds. */
function trackedAllergens(word: string): Allergen[] {
  if (word === 'nut' || word === 'nuts') return ['peanut', 'tree_nut'];
  return ALLERGEN_STEMS.filter(([stem]) => word.includes(stem)).map(([, allergen]) => allergen);
}

/** Tracked allergens named inside text about something else (a diet). "Egg" is left to the diet rules. */
function allergensNamedIn(text: string): Allergen[] {
  const named = joinCompounds(words(text)).flatMap(trackedAllergens);
  return ALLERGENS.filter((allergen) => allergen !== 'egg' && named.includes(allergen));
}

const SAYS_YES = /^(true|yes|y|1)$/;
const SAYS_NO = /^(false|no|n|0|none|null|nil)?$/;

/**
 * The texts to read allergens from. In an object the KEY names the allergen:
 * {"peanut": true}, {"peanut": "yes"} and {"peanut": "severe"} all mean peanut, while
 * {"peanut": false} and {"peanut": "no"} mean nothing.
 */
function allergenTexts(value: unknown): string[] {
  if (!isRecord(value)) return strings(value);
  return Object.entries(value).flatMap(([key, item]) => {
    if (typeof item === 'object' && item !== null) return strings(item, 1);
    const answer = String(item ?? '')
      .trim()
      .toLowerCase();
    if (SAYS_NO.test(answer)) return [];
    return SAYS_YES.test(answer) ? [key] : [key, answer];
  });
}

/**
 * Every word must be accounted for: it is filler, it maps to a tracked allergen, or it is
 * kept as an unknown allergen. Nothing the caller wrote is silently dropped.
 */
export function normaliseAllergens(value: unknown): { allergens: Allergen[]; unknownAllergens: string[] } {
  const known = new Set<Allergen>();
  const unknown = new Set<string>();

  for (const word of joinCompounds(allergenTexts(value).flatMap(words))) {
    if (NOT_AN_ALLERGEN.has(word)) continue;
    if (!/^[a-z]+$/.test(word)) {
      // Another script or a number: it cannot be matched, and must not be ignored.
      unknown.add('unrecognised');
      continue;
    }
    const tracked = trackedAllergens(word);
    if (tracked.length === 0) unknown.add(word.slice(0, 40));
    for (const allergen of tracked) known.add(allergen);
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

const FIELD_NAMES: ReadonlyArray<readonly [name: string, field: ProfileField]> = [
  ['diet', 'diet'],
  ['allergens', 'allergens'],
  ['allergies', 'allergens'],
  ['city', 'city'],
  ['budget', 'budget'],
];

/** How many single-letter edits turn one word into the other; swapping two neighbours counts as one. */
function editDistance(a: string, b: string): number {
  const width = b.length + 1;
  const table: number[] = [];
  const cell = (row: number, column: number) => table[row * width + column] ?? 0;
  for (let row = 0; row <= a.length; row += 1) {
    for (let column = 0; column <= b.length; column += 1) {
      if (row === 0 || column === 0) {
        table.push(row + column);
        continue;
      }
      const substitution = a[row - 1] === b[column - 1] ? 0 : 1;
      let best = Math.min(
        cell(row - 1, column) + 1,
        cell(row, column - 1) + 1,
        cell(row - 1, column - 1) + substitution,
      );
      const swapped = row > 1 && column > 1 && a[row - 1] === b[column - 2] && a[row - 2] === b[column - 1];
      if (swapped) best = Math.min(best, cell(row - 2, column - 2) + 1);
      table.push(best);
    }
  }
  return cell(a.length, b.length);
}

/** Callers do not always use our exact key names: "Diet", "dietary_preference", "allergies", "max_budget". */
function fieldForKey(key: string): ProfileField | null {
  const stem = letters(key);
  if (stem.includes('allerg') || stem.includes('alerg')) return 'allergens';
  if (stem.startsWith('diet') || stem.startsWith('food')) return 'diet';
  if (stem.startsWith('city') || stem.startsWith('location')) return 'city';
  if (stem.includes('budget')) return 'budget';
  // A typing slip in the key ("dite", "alleregens", "bugdet") must not drop the field.
  for (const [name, field] of FIELD_NAMES) {
    if (editDistance(stem, name) <= (name.length <= 6 ? 1 : 2)) return field;
  }
  return null;
}

type Coordinate = 'lat' | 'lng';

/** The two coordinates of a delivery point, under their short or their long name. */
function coordinateForKey(key: string): Coordinate | null {
  const stem = letters(key);
  if (stem === 'lat' || stem === 'latitude') return 'lat';
  if (stem === 'lng' || stem === 'longitude') return 'lng';
  return null;
}

interface PickedFields {
  /** Every value sent for a field; a body can name the same field twice ("diet" and "dietary_preference"). */
  values: Record<ProfileField, unknown[]>;
  /** Every value sent as a coordinate of the delivery point. */
  point: Record<Coordinate, unknown[]>;
  /** Keys that matched no field. */
  ignored: string[];
}

function pickFields(input: Record<string, unknown>): PickedFields {
  const picked: PickedFields = {
    values: { diet: [], allergens: [], city: [], budget: [] },
    point: { lat: [], lng: [] },
    ignored: [],
  };
  for (const [key, value] of Object.entries(input)) {
    const coordinate = coordinateForKey(key);
    if (coordinate) {
      picked.point[coordinate].push(value);
      continue;
    }
    // "location" is first of all another name for the city ("location": "Bombay"). Sent as
    // an object it may carry the point instead: "location": {"lat": 19.07, "lng": 72.87}.
    if (letters(key) === 'location' && isRecord(value)) {
      let coordinates = 0;
      for (const [innerKey, innerValue] of Object.entries(value)) {
        const inner = coordinateForKey(innerKey);
        if (!inner) continue;
        picked.point[inner].push(innerValue);
        coordinates += 1;
      }
      // A point is not a city: it must not stand in the way of a city stated elsewhere.
      if (coordinates > 0) continue;
    }
    const field = fieldForKey(key);
    if (field) picked.values[field].push(value);
    else picked.ignored.push(key);
  }
  return picked;
}

function hasAnyField(picked: PickedFields): boolean {
  return Object.values(picked.values).some((values) => values.length > 0);
}

/** How many nested objects are looked into for profile fields. A real body has a handful. */
const MAX_OBJECTS_READ = 200;

/**
 * The profile fields of a body, wherever they are: beside each other at the top, or inside
 * a nested object such as {"profile": {...}}, or some in each place.
 *
 * A field stated at an outer level wins; a field missing there is taken from the first
 * nested object that states it. The first version took one level only, so a body like
 * {"city": "Pune", "profile": {"diet": "jain", "allergens": ["peanut"]}} lost its diet and
 * its allergens and the user came out unrestricted, which is the dangerous direction.
 */
function findProfile(value: unknown, depth = 0, read = { objects: 0 }): PickedFields | null {
  if (depth > MAX_DEPTH || typeof value !== 'object' || value === null) return null;
  read.objects += 1;
  if (read.objects > MAX_OBJECTS_READ) return null;
  let found = isRecord(value) ? pickFields(value) : null;
  if (found && !hasAnyField(found)) found = null;
  for (const item of Object.values(value)) {
    if (found && isComplete(found)) break;
    const inner = findProfile(item, depth + 1, read);
    if (!inner) continue;
    if (!found) {
      found = inner;
      continue;
    }
    for (const field of Object.keys(found.values) as ProfileField[]) {
      if (found.values[field].length === 0) found.values[field] = inner.values[field];
    }
    if (found.point.lat.length === 0 && found.point.lng.length === 0) found.point = inner.point;
  }
  return found;
}

/** Nothing is left to look for further in. */
function isComplete(picked: PickedFields): boolean {
  return (
    Object.values(picked.values).every((values) => values.length > 0) &&
    picked.point.lat.length > 0 &&
    picked.point.lng.length > 0
  );
}

function isStated(value: unknown): boolean {
  return value !== null && value !== undefined && value !== '';
}

function normalise(input: Record<string, unknown>): NormalisedProfile {
  const picked = findProfile(input) ?? pickFields(input);
  const notes: string[] = [];

  const dietReadings = picked.values.diet.map(normaliseDiet);
  let strictest = NOTHING_STATED;
  // When a body states a diet twice, the stricter statement wins.
  for (const reading of dietReadings) {
    if (DIET_STRICTNESS[reading.diet] > DIET_STRICTNESS[strictest.diet]) strictest = reading;
    if (reading.note) notes.push(reading.note);
  }

  const allergenReadings = picked.values.allergens.map(normaliseAllergens);
  const known = new Set<Allergen>([
    ...allergenReadings.flatMap((reading) => reading.allergens),
    ...dietReadings.flatMap((reading) => reading.excludes),
  ]);
  const unknown = new Set(allergenReadings.flatMap((reading) => reading.unknownAllergens));

  const city = picked.values.city.map(normaliseCity).find((value) => value !== null) ?? null;

  const budgets = picked.values.budget.map(normaliseBudget).filter((value) => value !== null);
  const budget = budgets.length > 0 ? Math.min(...budgets) : null;
  if (budget === null && picked.values.budget.some(isStated)) {
    notes.push('the budget was not understood, so no budget limit is applied');
  }

  // A safety field that never arrived, next to keys we could not place, is the dangerous
  // combination: the caller may believe a restriction was recorded. Say so on every result.
  const missing = (['diet', 'allergens'] as const).filter((field) => picked.values[field].length === 0);
  const ignored = picked.ignored.map((key) => clean(key, 30)).filter((key) => key !== '');
  if (missing.length > 0 && ignored.length > 0) {
    notes.push(
      `no ${missing.join(' or ')} field was recognised; these fields were ignored: ${ignored.slice(0, 5).join(', ')}`,
    );
  }

  return {
    diet: strictest.diet,
    allergens: ALLERGENS.filter((allergen) => known.has(allergen)),
    unknownAllergens: [...unknown].slice(0, MAX_UNKNOWN_ALLERGENS),
    city,
    budget,
    notes: notes.length > 0 ? notes.join('\n').slice(0, MAX_NOTES_LENGTH) : null,
  };
}

// ------------------------------------------------------------------- delivery point

export interface DeliveryPointReading {
  /** The point as sent, when it could be read. Whether it lies in the profile's city is checked by the caller. */
  point: Position | null;
  /** Set when coordinates were sent and could not be used. */
  note: string | null;
}

export const DELIVERY_POINT_NOT_UNDERSTOOD =
  'the delivery point was not understood, so estimates are measured to the centre of the city';

/** A coordinate sent as a number or as plain digits in a string, within its range; otherwise null. */
function readCoordinate(value: unknown, limit: number): number | null {
  const number = typeof value === 'string' && /^\s*[+-]?\d+(\.\d+)?\s*$/.test(value) ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) && Math.abs(number) <= limit ? number : null;
}

/**
 * The delivery point of an evaluation profile: "lat" and "lng" (or "latitude" and
 * "longitude"), beside the other fields or inside a "location" object. It is optional and
 * never guessed: unless there is exactly one readable latitude and one readable longitude,
 * there is no point, and the note says so. Never throws.
 */
export function readDeliveryPoint(input: Record<string, unknown>): DeliveryPointReading {
  try {
    const { point } = findProfile(input) ?? pickFields(input);
    const latitudes = point.lat.filter(isStated);
    const longitudes = point.lng.filter(isStated);
    if (latitudes.length === 0 && longitudes.length === 0) return { point: null, note: null };
    const lat = latitudes.length === 1 ? readCoordinate(latitudes[0], 90) : null;
    const lng = longitudes.length === 1 ? readCoordinate(longitudes[0], 180) : null;
    if (lat === null || lng === null) return { point: null, note: DELIVERY_POINT_NOT_UNDERSTOOD };
    return { point: { lat, lng }, note: null };
  } catch {
    return { point: null, note: DELIVERY_POINT_NOT_UNDERSTOOD };
  }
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
