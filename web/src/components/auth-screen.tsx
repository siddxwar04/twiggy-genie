import { Hand, Plug, ShieldCheck } from 'lucide-react';
import { type FormEvent, type ReactNode, useId, useState } from 'react';

import { ApiError } from '../lib/api.ts';
import { GUEST_CITY, guestCredentials } from '../lib/guest.ts';
import {
  FieldError,
  ProfileFields,
  type ProfileValues,
  profileProblems,
  profileValues,
} from './profile-form.tsx';
import { Wisp } from './ui.tsx';

// Sign in, create an account with a profile, or look around as a guest. Beside the form
// the screen says, in three points, what is different about ordering here.

const MCP_GUIDE = 'https://github.com/siddxwar04/twiggy-genie/blob/main/docs/MCP_GUIDE.md';

function Point({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full bg-genie-tint text-genie">
        {icon}
      </span>
      <div>
        <p className="text-ui font-semibold">{title}</p>
        <p className="mt-0.5 text-ui text-ink-2">{children}</p>
      </div>
    </li>
  );
}

/** What this product does differently. Every sentence describes something the server enforces. */
function WhatThisIs() {
  return (
    <ul className="flex flex-col gap-5">
      <Point icon={<ShieldCheck size={16} aria-hidden="true" />} title="Your rules are kept by the server">
        Diet, listed allergens and your spending limit are checked on every dish by code, not left to the
        assistant.
      </Point>
      <Point
        icon={<Hand size={16} aria-hidden="true" />}
        title="Nothing is ordered until you press the button"
      >
        Genie finds food and prepares the order. Only your press places it, and an order above ₹2,000 asks you
        twice.
      </Point>
      <Point icon={<Plug size={16} aria-hidden="true" />} title="Open to other assistants">
        The same eight tools are a remote MCP server at <code className="text-meta">/mcp</code>.{' '}
        <a className="btn-quiet" href={MCP_GUIDE} target="_blank" rel="noreferrer">
          Connect your own client
        </a>
      </Point>
    </ul>
  );
}

export interface Credentials {
  email: string;
  password: string;
}

export function AuthScreen({
  notice,
  onSignIn,
  onRegister,
}: {
  /** Shown when the person was signed out by the server. */
  notice: string | null;
  onSignIn: (credentials: Credentials) => Promise<void>;
  onRegister: (credentials: Credentials, profile: ProfileValues) => Promise<void>;
}) {
  const id = useId();
  const [mode, setMode] = useState<'sign-in' | 'register'>('sign-in');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [profile, setProfile] = useState(profileValues(null));
  const [tried, setTried] = useState(false);
  const [working, setWorking] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const registering = mode === 'register';
  const emailError = /^\S+@\S+\.\S+$/.test(email.trim())
    ? null
    : 'Enter an email address like name@example.com.';
  const passwordError =
    password.length >= 8 ? null : registering ? 'Use at least 8 characters.' : 'Enter your password.';
  const problems = profileProblems(profile);
  const invalid = Boolean(emailError || passwordError || (registering && (problems.city || problems.budget)));

  async function submit(event: FormEvent) {
    event.preventDefault();
    setTried(true);
    if (invalid || working) return;
    setWorking(true);
    setFailure(null);
    try {
      const credentials = { email: email.trim(), password };
      await (registering ? onRegister(credentials, profile) : onSignIn(credentials));
    } catch (error) {
      setFailure(
        error instanceof ApiError && error.code === 'VALIDATION_ERROR' && registering
          ? `${error.message} Sign in instead, or check the fields above.`
          : error instanceof ApiError && error.code === 'UNAUTHENTICATED' && !registering
            ? // The server does not say whether the email is known. A first-time visitor is pointed to the other form.
              `${error.message} If you have not made an account here yet, choose "Create an account" below.`
            : error instanceof Error
              ? error.message
              : 'That did not work. Please try again.',
      );
      setWorking(false);
    }
  }

  // One press: a real account with a made-up address, so a visitor can look around at once.
  async function enterAsGuest() {
    if (working) return;
    setWorking(true);
    setFailure(null);
    try {
      const credentials = guestCredentials((length) => crypto.getRandomValues(new Uint8Array(length)));
      await onRegister(credentials, { ...profileValues(null), city: GUEST_CITY, diet: 'nonveg' });
    } catch (error) {
      setFailure(error instanceof Error ? error.message : 'That did not work. Please try again.');
      setWorking(false);
    }
  }

  function switchMode() {
    setMode(registering ? 'sign-in' : 'register');
    setTried(false);
    setFailure(null);
  }

  return (
    <main className="h-full overflow-y-auto">
      <div className="mx-auto grid min-h-full w-full max-w-[440px] content-center gap-x-20 gap-y-12 px-4 py-10 lg:max-w-[1000px] lg:grid-cols-[minmax(0,1fr)_440px] lg:px-8">
        {/* On a wide screen the introduction stands beside the form; on a phone it follows it. */}
        <section aria-label="About Twiggy Genie" className="order-2 self-center lg:order-1">
          <p className="hidden items-center gap-2 font-display text-title font-semibold tracking-[-0.01em] lg:flex">
            <Wisp size={24} />
            Twiggy Genie
          </p>
          <p className="font-display text-title font-semibold tracking-[-0.01em] lg:mt-8 lg:text-[2.25rem] lg:leading-[2.75rem]">
            Order food by asking for it.
          </p>
          <p className="mt-3 mb-8 max-w-[46ch] text-body text-ink-2">
            Say what you feel like, in your own words. Genie searches real menus, builds the order and shows
            you exactly what will be placed.
          </p>
          <WhatThisIs />
        </section>

        <div className="order-1 lg:order-2 lg:rounded-[14px] lg:border lg:border-line lg:bg-surface lg:p-8">
          <p className="flex items-center gap-2 font-display text-title font-semibold tracking-[-0.01em] lg:hidden">
            <Wisp size={24} />
            Twiggy Genie
          </p>
          <h1 className="mt-8 font-display text-display font-semibold tracking-[-0.01em] lg:mt-0">
            {registering ? 'Create your account' : 'Sign in'}
          </h1>
          <p className="mt-2 text-body text-ink-2">
            {registering
              ? 'Genie keeps to the diet, allergens and budget you set here.'
              : 'Genie keeps to your diet, allergens and budget.'}
          </p>

          {notice && (
            <p
              className="mt-6 rounded-[10px] border border-warn-edge bg-warn-bg px-4 py-3 text-ui"
              role="status"
            >
              {notice}
            </p>
          )}

          <form onSubmit={submit} noValidate className="mt-8 flex flex-col gap-5">
            <div>
              <label htmlFor={`${id}-email`} className="text-ui font-semibold">
                Email
              </label>
              <input
                id={`${id}-email`}
                type="email"
                className="field mt-1"
                autoComplete="email"
                value={email}
                aria-invalid={tried && emailError !== null}
                aria-describedby={`${id}-email-error`}
                onChange={(event) => setEmail(event.target.value)}
              />
              <p id={`${id}-email-error`} className="mt-1 text-meta">
                {tried && emailError && <FieldError text={emailError} />}
              </p>
            </div>
            <div>
              <label htmlFor={`${id}-password`} className="text-ui font-semibold">
                Password
              </label>
              <input
                id={`${id}-password`}
                type="password"
                className="field mt-1"
                autoComplete={registering ? 'new-password' : 'current-password'}
                value={password}
                aria-invalid={tried && passwordError !== null}
                aria-describedby={`${id}-password-help`}
                onChange={(event) => setPassword(event.target.value)}
              />
              <p id={`${id}-password-help`} className="mt-1 text-meta text-ink-2">
                {tried && passwordError ? (
                  <FieldError text={passwordError} />
                ) : registering ? (
                  'At least 8 characters.'
                ) : (
                  ''
                )}
              </p>
            </div>

            {registering && (
              <section aria-labelledby={`${id}-profile`} className="mt-2 border-t border-line pt-6">
                <h2 id={`${id}-profile`} className="font-display text-title font-semibold">
                  Tell Genie what you eat
                </h2>
                <p className="mt-1 mb-6 text-ui text-ink-2">
                  Genie applies this to every search and every order. You can change it at any time.
                </p>
                <ProfileFields
                  values={profile}
                  onChange={setProfile}
                  cityError={tried ? problems.city : null}
                  budgetError={tried ? problems.budget : null}
                />
              </section>
            )}

            {failure && (
              <p className="text-meta" role="alert">
                <FieldError text={failure} />
              </p>
            )}

            <button type="submit" className="btn btn-primary" aria-disabled={working}>
              {working ? 'One moment…' : registering ? 'Save and start ordering' : 'Sign in'}
            </button>
          </form>

          <p className="mt-6 text-ui text-ink-2">
            {registering ? 'Already have an account? ' : 'New here? '}
            <button type="button" className="btn-quiet" onClick={switchMode}>
              {registering ? 'Sign in' : 'Create an account'}
            </button>
          </p>

          {!registering && (
            <div className="mt-6 border-t border-line pt-6">
              <button
                type="button"
                className="btn btn-secondary w-full"
                aria-disabled={working}
                aria-describedby={`${id}-guest-help`}
                onClick={() => void enterAsGuest()}
              >
                Try it as a guest
              </button>
              <p id={`${id}-guest-help`} className="mt-2 text-meta text-ink-2">
                No sign-up. You get a guest profile in {GUEST_CITY} with no diet set, which you can change. It
                lasts until you sign out or close this tab.
              </p>
            </div>
          )}
        </div>
      </div>
    </main>
  );
}
