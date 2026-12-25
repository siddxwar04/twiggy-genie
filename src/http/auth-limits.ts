// Guards on signing in and on creating accounts. Both hash a password with scrypt, which is
// slow on purpose, and the service runs on one small instance: without a limit, anyone
// could guess passwords at full speed or keep the processor busy with hashing.
//
// Nothing here locks an account for good. Every count belongs to a sliding window and
// simply runs out, so nobody can shut a person out permanently by failing on their behalf.

/**
 * Failed sign-ins allowed for one email in a window. Five is room for a few honest typing
 * slips, while a guesser gets 30 tries an hour instead of thousands.
 *
 * The trade-off: someone who knows an email can fail five times and so delay that person's
 * next sign-in by up to one window. That is why only FAILED attempts count for an email (a
 * person who signs in correctly never uses up their own allowance) and why the window is
 * short. Sessions that are already signed in keep working throughout.
 */
export const LOGIN_FAILURES_PER_EMAIL = 5;

/**
 * Failed sign-ins allowed from one client address in a window, whatever emails they name.
 * This is what stops one machine from trying a few passwords on each of many emails. It is
 * higher than the per-email number because several people can share an address (an office,
 * a college network).
 */
export const LOGIN_FAILURES_PER_ADDRESS = 20;

/**
 * Accounts one client address may create in a window. Each costs one scrypt hash and one
 * row, so this bounds what a single address can make the service do; before, there was no
 * bound at all. It is deliberately generous: "Try it as a guest" creates an account, people
 * at one demonstration share an address, and the evaluation runner (evals/run-case.ts)
 * registers one account per case, about fifty a run, three at a time.
 */
export const REGISTRATIONS_PER_ADDRESS = 150;

export const AUTH_WINDOW_MS = 10 * 60 * 1000;

export interface AuthLimitNumbers {
  loginFailuresPerEmail: number;
  loginFailuresPerAddress: number;
  registrationsPerAddress: number;
  windowMs: number;
}

const DEFAULT_NUMBERS: AuthLimitNumbers = {
  loginFailuresPerEmail: LOGIN_FAILURES_PER_EMAIL,
  loginFailuresPerAddress: LOGIN_FAILURES_PER_ADDRESS,
  registrationsPerAddress: REGISTRATIONS_PER_ADDRESS,
  windowMs: AUTH_WINDOW_MS,
};

export interface AuthLimits {
  /**
   * Counts one sign-in attempt for this email and this address. Returns the seconds to
   * wait when either is over its limit (nothing is counted then), else 0.
   */
  startLogin(email: string, address: string, now: Date): number;
  /**
   * The attempt counted at `startedAt` had the right password: the email starts afresh,
   * and the attempt no longer counts against the address.
   */
  loginSucceeded(email: string, address: string, startedAt: Date): void;
  /** Counts one registration from this address. Returns the seconds to wait when it is over its limit, else 0. */
  startRegistration(address: string, now: Date): number;
}

/** Beyond this many keys, those whose events have all run out are dropped. */
const KEYS_BEFORE_CLEANUP = 5000;

/** The times of recent events per key (an email or an address), newest last. */
interface SlidingWindow {
  /** Seconds until `key` is under the limit again; 0 when it is under it now. */
  waitSeconds(key: string, time: number): number;
  add(key: string, time: number): void;
  /** Takes back one event that was added at exactly `time`. */
  remove(key: string, time: number): void;
  clear(key: string): void;
}

/**
 * Kept in memory, like the chat limiter (src/http/chat-limits.ts): the service is one
 * process, and after a restart the worst case is one fresh window for everybody.
 */
function createSlidingWindow(limit: number, windowMs: number): SlidingWindow {
  const events = new Map<string, number[]>();
  const recent = (key: string, time: number) => (events.get(key) ?? []).filter((at) => time - at < windowMs);
  return {
    waitSeconds(key, time) {
      const kept = recent(key, time);
      // The key is under the limit again once this event has left the window.
      const blocking = kept[kept.length - limit];
      return blocking === undefined ? 0 : Math.max(1, Math.ceil((blocking + windowMs - time) / 1000));
    },
    add(key, time) {
      events.set(key, [...recent(key, time), time]);
      // Keys that have gone quiet are forgotten, so the map cannot grow without end.
      if (events.size > KEYS_BEFORE_CLEANUP) {
        for (const [other, times] of events) {
          if (times.every((at) => time - at >= windowMs)) events.delete(other);
        }
      }
    },
    remove(key, time) {
      const times = events.get(key) ?? [];
      const index = times.indexOf(time);
      if (index >= 0) times.splice(index, 1);
      if (times.length === 0) events.delete(key);
    },
    clear(key) {
      events.delete(key);
    },
  };
}

/**
 * The limits of one running service. The clock is an argument of every call, so a test
 * moves time by passing another date instead of waiting.
 *
 * A sign-in attempt is counted when it STARTS and un-counted if the password turns out to
 * be right. Counting only after a failure would let a burst of parallel guesses all be
 * checked before the first failure was recorded.
 *
 * An email is counted whether or not an account has it. The answer for a registered and
 * an unregistered email is therefore the same, and the limit reveals nothing about which
 * emails are registered.
 */
export function createAuthLimits(numbers: AuthLimitNumbers = DEFAULT_NUMBERS): AuthLimits {
  const failuresByEmail = createSlidingWindow(numbers.loginFailuresPerEmail, numbers.windowMs);
  const failuresByAddress = createSlidingWindow(numbers.loginFailuresPerAddress, numbers.windowMs);
  const registrationsByAddress = createSlidingWindow(numbers.registrationsPerAddress, numbers.windowMs);
  return {
    startLogin(email, address, now) {
      const time = now.getTime();
      const wait = Math.max(
        failuresByEmail.waitSeconds(email, time),
        failuresByAddress.waitSeconds(address, time),
      );
      if (wait > 0) return wait;
      failuresByEmail.add(email, time);
      failuresByAddress.add(address, time);
      return 0;
    },
    loginSucceeded(email, address, startedAt) {
      failuresByEmail.clear(email);
      failuresByAddress.remove(address, startedAt.getTime());
    },
    startRegistration(address, now) {
      const time = now.getTime();
      const wait = registrationsByAddress.waitSeconds(address, time);
      if (wait === 0) registrationsByAddress.add(address, time);
      return wait;
    },
  };
}
