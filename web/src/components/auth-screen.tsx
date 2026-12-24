import { type FormEvent, useId, useState } from 'react';

import { ApiError } from '../lib/api.ts';
import {
  FieldError,
  ProfileFields,
  type ProfileValues,
  profileProblems,
  profileValues,
} from './profile-form.tsx';
import { Wisp } from './ui.tsx';

// Sign in, or create an account with a profile. Nothing else is on this screen.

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

  function switchMode() {
    setMode(registering ? 'sign-in' : 'register');
    setTried(false);
    setFailure(null);
  }

  return (
    <main className="h-full overflow-y-auto">
      <div className="mx-auto flex min-h-full w-full max-w-[440px] flex-col justify-center px-4 py-10">
        <p className="flex items-center gap-2 font-display text-title font-semibold tracking-[-0.01em]">
          <Wisp size={24} />
          Twiggy Genie
        </p>
        <h1 className="mt-8 font-display text-display font-semibold tracking-[-0.01em]">
          {registering ? 'Create your account' : 'Sign in'}
        </h1>
        <p className="mt-2 text-body text-ink-2">
          Order food by asking. Genie keeps to your diet, allergens and budget.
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
      </div>
    </main>
  );
}
