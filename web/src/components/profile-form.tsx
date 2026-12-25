import { Ban, MapPin } from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';

import { ALLERGEN_NOTE, allergenName, DIET_LABEL } from '../lib/format.ts';
import type { Diet, Profile } from '../lib/types.ts';

// The profile fields, used when creating an account and under "Edit profile". The lists
// below are the choices the server accepts; the server still checks every value.

export const CITIES = ['Bengaluru', 'Chennai', 'Delhi', 'Hyderabad', 'Mumbai', 'Pune'];
const DIETS: Diet[] = ['veg', 'jain', 'eggetarian', 'nonveg'];
const DIET_HELP: Record<Diet, string> = {
  veg: 'No meat, fish or egg.',
  jain: 'Vegetarian dishes the restaurant lists as Jain-friendly.',
  eggetarian: 'Vegetarian, plus egg.',
  nonveg: 'Everything.',
};
const ALLERGENS = ['dairy', 'gluten', 'soy', 'peanut', 'tree_nut', 'egg', 'shellfish'];

export interface ProfileValues {
  city: string | null;
  diet: Diet;
  allergens: string[];
  budget: number | null;
  address: string | null;
  location: Profile['location'];
}

export function profileValues(profile: Profile | null): ProfileValues {
  return {
    city: profile?.city ?? null,
    diet: profile?.diet ?? 'veg',
    allergens: profile?.allergens ?? [],
    budget: profile?.budget ?? null,
    address: profile?.address ?? null,
    location: profile?.location ?? null,
  };
}

/** The fields. The form around them (and its button) belongs to the screen that uses them. */
export function ProfileFields({
  values,
  onChange,
  cityError,
  budgetError,
}: {
  values: ProfileValues;
  onChange: (values: ProfileValues) => void;
  cityError: string | null;
  budgetError: string | null;
}) {
  const id = useId();
  const [budgetText, setBudgetText] = useState(values.budget === null ? '' : String(values.budget));

  return (
    <div className="flex flex-col gap-6">
      <div>
        <label htmlFor={`${id}-city`} className="text-ui font-semibold">
          City
        </label>
        <select
          id={`${id}-city`}
          className="field mt-1"
          value={values.city ?? ''}
          aria-invalid={cityError !== null}
          aria-describedby={`${id}-city-help`}
          onChange={(event) => onChange({ ...values, city: event.target.value || null })}
        >
          <option value="">Choose a city</option>
          {CITIES.map((city) => (
            <option key={city}>{city}</option>
          ))}
        </select>
        <p id={`${id}-city-help`} className="mt-1 text-meta text-ink-2">
          {cityError ? <FieldError text={cityError} /> : 'Genie only shows restaurants in this city.'}
        </p>
      </div>

      <fieldset>
        <legend className="text-ui font-semibold">What do you eat?</legend>
        <div className="mt-2 flex flex-col gap-1">
          {DIETS.map((diet) => (
            <label
              key={diet}
              className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md px-2 py-2 hover:bg-paper"
            >
              <input
                type="radio"
                name={`${id}-diet`}
                className="mt-1 size-4 accent-genie"
                checked={values.diet === diet}
                onChange={() => onChange({ ...values, diet })}
              />
              <span>
                <span className="block text-ui font-medium">{DIET_LABEL[diet]}</span>
                <span className="block text-meta text-ink-2">{DIET_HELP[diet]}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset>
        <legend className="text-ui font-semibold">Allergens to avoid</legend>
        <div className="mt-2 grid grid-cols-2 gap-x-4">
          {ALLERGENS.map((allergen) => (
            <label
              key={allergen}
              className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-2 hover:bg-paper"
            >
              <input
                type="checkbox"
                className="size-4 accent-genie"
                checked={values.allergens.includes(allergen)}
                onChange={(event) =>
                  onChange({
                    ...values,
                    allergens: event.target.checked
                      ? [...values.allergens, allergen]
                      : values.allergens.filter((name) => name !== allergen),
                  })
                }
              />
              <span className="text-ui first-letter:uppercase">{allergenName(allergen)}</span>
            </label>
          ))}
        </div>
        <p className="mt-1 text-meta text-ink-2">
          Genie will not add dishes that list these. Leave all unticked if you have none.
        </p>
        <p className="mt-1 text-meta text-ink-3">{ALLERGEN_NOTE}</p>
      </fieldset>

      <div>
        <label htmlFor={`${id}-budget`} className="text-ui font-semibold">
          Usual budget per order (optional)
        </label>
        <div className="relative mt-1">
          <span
            className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-ink-2"
            aria-hidden="true"
          >
            ₹
          </span>
          <input
            id={`${id}-budget`}
            className="field pl-7"
            inputMode="numeric"
            autoComplete="off"
            value={budgetText}
            aria-invalid={budgetError !== null}
            aria-describedby={`${id}-budget-help`}
            onChange={(event) => {
              const text = event.target.value;
              setBudgetText(text);
              const amount = /^\d{1,8}$/.test(text.trim()) ? Number(text.trim()) : null;
              // An amount that cannot be read is kept as NaN so the form can say so.
              onChange({ ...values, budget: text.trim() === '' ? null : (amount ?? Number.NaN) });
            }}
          />
        </div>
        <p id={`${id}-budget-help`} className="mt-1 text-meta text-ink-2">
          {budgetError ? (
            <FieldError text={budgetError} />
          ) : (
            'Genie will tell you when an order goes over this. You can still go ahead.'
          )}
        </p>
      </div>

      <div>
        <label htmlFor={`${id}-address`} className="text-ui font-semibold">
          Delivery address (optional)
        </label>
        <textarea
          id={`${id}-address`}
          className="field mt-1 resize-none"
          rows={2}
          maxLength={200}
          autoComplete="street-address"
          value={values.address ?? ''}
          onChange={(event) => onChange({ ...values, address: event.target.value || null })}
        />
        <p className="mt-1 text-meta text-ink-2">
          Shown on your order before you place it. This demo delivers nothing.
        </p>
      </div>
    </div>
  );
}

/** The browser gives many more digits; only this much ever leaves the device (about 100 m). */
const roundCoordinate = (degrees: number) => Math.round(degrees * 1000) / 1000;

const LOCATION_WAIT_MS = 10_000;

/**
 * The optional delivery point, under the address. The browser is asked for a position only
 * when the button is pressed, never on its own. `problem` is what the server said about a
 * point it would not take ("That point is not in Pune.").
 */
export function DeliveryPoint({
  value,
  onChange,
  problem,
}: {
  value: Profile['location'];
  onChange: (location: Profile['location']) => void;
  problem: string | null;
}) {
  const id = useId();
  const [asking, setAsking] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);

  function askForLocation() {
    if (asking) return;
    if (!('geolocation' in navigator)) {
      setRefusal('This browser cannot share a location. Estimates stay measured to the centre of your city.');
      return;
    }
    setAsking(true);
    setRefusal(null);
    // Some browsers never answer when the permission question is dismissed, and their own
    // time limit only starts once permission is given.
    const noAnswer = setTimeout(() => {
      setAsking(false);
      setRefusal('The browser did not answer. Allow location for this page and try again.');
    }, LOCATION_WAIT_MS + 5000);
    navigator.geolocation.getCurrentPosition(
      (position) => {
        clearTimeout(noAnswer);
        setRefusal(null);
        setAsking(false);
        onChange({
          lat: roundCoordinate(position.coords.latitude),
          lng: roundCoordinate(position.coords.longitude),
        });
      },
      (error) => {
        clearTimeout(noAnswer);
        setAsking(false);
        setRefusal(
          error.code === error.PERMISSION_DENIED
            ? 'Location was not shared, so nothing was set. You can allow it in your browser and try again.'
            : error.code === error.TIMEOUT
              ? 'Finding your location took too long. Try again.'
              : 'Your location could not be found. Try again.',
        );
      },
      // A position from the last minute is good enough, and street-level accuracy is not needed.
      { timeout: LOCATION_WAIT_MS, maximumAge: 60_000 },
    );
  }

  const message = refusal ?? problem;
  return (
    <fieldset>
      <legend className="text-ui font-semibold">Delivery point (optional)</legend>
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2" aria-live="polite">
        {value && (
          <p className="flex items-start gap-2 text-ui">
            <MapPin size={16} className="mt-1 shrink-0 text-ink-2" aria-hidden="true" />
            <span>
              Set: {value.lat.toFixed(3)}, {value.lng.toFixed(3)} (rounded to about 100 m). Saved with the
              rest of this form.
            </span>
          </p>
        )}
        <button
          type="button"
          className="btn btn-secondary"
          aria-disabled={asking}
          aria-describedby={`${id}-help`}
          onClick={askForLocation}
        >
          {asking ? 'Finding your location…' : 'Use my current location'}
        </button>
        {value && (
          <button
            type="button"
            className="btn-quiet"
            onClick={() => {
              setRefusal(null);
              onChange(null);
            }}
          >
            Remove
          </button>
        )}
      </div>
      {message && (
        <p className="mt-2 text-meta" role="alert">
          <FieldError text={message} />
        </p>
      )}
      <p id={`${id}-help`} className="mt-1 text-meta text-ink-2">
        Used only to estimate delivery time. Without it, estimates are measured to the centre of your city.
      </p>
    </fieldset>
  );
}

export function FieldError({ text }: { text: string }) {
  return (
    <span className="inline-flex items-start gap-1 text-danger">
      <Ban size={16} className="mt-px shrink-0" aria-hidden="true" />
      {text}
    </span>
  );
}

/** What is wrong with the values before they are sent; the server checks again. */
export function profileProblems(values: ProfileValues): { city: string | null; budget: string | null } {
  return {
    city: values.city === null ? 'Choose a city.' : null,
    budget:
      values.budget !== null && (!Number.isInteger(values.budget) || values.budget < 1)
        ? 'Enter an amount in rupees, like 500, or leave this empty.'
        : null,
  };
}

/** The "Edit profile" form inside its dialog. */
export function ProfileEditor({
  profile,
  onSave,
  onDone,
}: {
  profile: Profile;
  /**
   * Saves the profile. A delivery point the server will not take does not stop the rest from
   * being saved: the answer then carries the server's reason and the point it holds now.
   */
  onSave: (values: ProfileValues) => Promise<{ location: Profile['location']; pointProblem: string | null }>;
  onDone: () => void;
}) {
  const [values, setValues] = useState(profileValues(profile));
  const [tried, setTried] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [pointProblem, setPointProblem] = useState<string | null>(null);
  const problems = profileProblems(values);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setTried(true);
    if (problems.city || problems.budget || saving) return;
    setSaving(true);
    setFailure(null);
    setPointProblem(null);
    try {
      const saved = await onSave(values);
      if (saved.pointProblem === null) {
        onDone();
        return;
      }
      // Everything else is saved. The form stays open, showing the point the server holds.
      setValues((now) => ({ ...now, location: saved.location }));
      setPointProblem(`${saved.pointProblem} The rest of your profile was saved.`);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : 'The profile was not saved.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-6">
      <p className="text-ui text-ink-2">
        Genie applies this to every search and every order. Changing it removes dishes from your order that no
        longer fit.
      </p>
      <ProfileFields
        values={values}
        onChange={setValues}
        cityError={tried ? problems.city : null}
        budgetError={tried ? problems.budget : null}
      />
      <DeliveryPoint
        value={values.location}
        onChange={(location) => {
          setPointProblem(null);
          setValues((now) => ({ ...now, location }));
        }}
        problem={pointProblem}
      />
      {failure && (
        <p className="text-meta" role="alert">
          <FieldError text={failure} />
        </p>
      )}
      <button type="submit" className="btn btn-primary" aria-disabled={saving}>
        {saving ? 'Saving…' : 'Save profile'}
      </button>
    </form>
  );
}
