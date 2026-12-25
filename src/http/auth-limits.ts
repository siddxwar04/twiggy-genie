// Guards on signing in and on creating accounts. Both hash a password with scrypt, which is
// slow on purpose, and the service runs on one small instance: without a limit, anyone
// could guess passwords at full speed or keep the processor busy with hashing.
//
// Nothing here locks an account for good. Every count belongs to a sliding window and
// simply runs out, so nobody can shut a person out permanently by failing on their behalf.

/**
 * Failed sign-ins allowed for one email FROM ONE ADDRESS in a window. Five is room for a few
 * honest typing slips, while a guesser gets 30 tries an hour instead of thousands.
 *
 * It is counted per address on purpose. Counted for the email alone, anyone who knew an
 * email could fail five times every ten minutes from anywhere and keep its owner signed out
 * for as long as they liked; a review of the first version showed exactly that. This way a
 * stranger's failures pause the stranger. Only FAILED attempts count (a person who signs in
 * correctly never uses up their own allowance), and sessions already signed in keep working.
 */
export const LOGIN_FAILURES_PER_EMAIL = 5;

/**
 * Failed sign-ins allowed for one email from all addresses together. Without it, a guesser
 * with many addresses would get five tries from each. It is the one count a group of
 * addresses can use to delay somebody else's sign-in, so it is ten times the ordinary one:
 * that takes fifty failures every ten minutes from at least ten addresses.
 */
export const LOGIN_FAILURES_PER_EMAIL_EVERYWHERE = 50;

/**
 * Failed sign-ins allowed from one client address in a window, whatever emails they name.
 * This is what stops one machine from trying a few passwords on each of many emails. It is
 * higher than the per-email number because several people can share an address (an office,
 * a college network).
 */
export const LOGIN_FAILURES_PER_ADDRESS = 20;

/**
 * Sign-ins one address may attempt in a window, right or wrong. A correct password costs the
 * same slow hash as a wrong one and adds a token row, so without this one registered
 * account could keep the processor hashing all day.
 */
export const LOGINS_PER_ADDRESS = 60;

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
  /** Default: LOGIN_FAILURES_PER_EMAIL_EVERYWHERE. */
  loginFailuresPerEmailEverywhere?: number;
  /** Default: LOGINS_PER_ADDRESS. */
  loginsPerAddress?: number;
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
   * wait when any of the limits is reached (nothing is counted then), else 0.
   */
  startLogin(email: string, address: string, now: Date): number;
  /**
   * The attempt counted at `startedAt` had the right password: this email starts afresh
   * at this address, and the attempt no longer counts as a failure anywhere.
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
  const failuresByEmailAtAddress = createSlidingWindow(numbers.loginFailuresPerEmail, numbers.windowMs);
  const failuresByEmail = createSlidingWindow(
    numbers.loginFailuresPerEmailEverywhere ?? LOGIN_FAILURES_PER_EMAIL_EVERYWHERE,
    numbers.windowMs,
  );
  const failuresByAddress = createSlidingWindow(numbers.loginFailuresPerAddress, numbers.windowMs);
  const loginsByAddress = createSlidingWindow(
    numbers.loginsPerAddress ?? LOGINS_PER_ADDRESS,
    numbers.windowMs,
  );
  const registrationsByAddress = createSlidingWindow(numbers.registrationsPerAddress, numbers.windowMs);
  // Neither part can contain a space: the email was validated and the address is an IP.
  const pairOf = (email: string, address: string) => `${address} ${email}`;
  return {
    startLogin(email, address, now) {
      const time = now.getTime();
      const pair = pairOf(email, address);
      const wait = Math.max(
        failuresByEmailAtAddress.waitSeconds(pair, time),
        failuresByEmail.waitSeconds(email, time),
        failuresByAddress.waitSeconds(address, time),
        loginsByAddress.waitSeconds(address, time),
      );
      if (wait > 0) return wait;
      failuresByEmailAtAddress.add(pair, time);
      failuresByEmail.add(email, time);
      failuresByAddress.add(address, time);
      loginsByAddress.add(address, time);
      return 0;
    },
    loginSucceeded(email, address, startedAt) {
      const time = startedAt.getTime();
      failuresByEmailAtAddress.clear(pairOf(email, address));
      // Only this attempt is taken back: other people's failures on this email still count.
      failuresByEmail.remove(email, time);
      failuresByAddress.remove(address, time);
    },
    startRegistration(address, now) {
      const time = now.getTime();
      const wait = registrationsByAddress.waitSeconds(address, time);
      if (wait === 0) registrationsByAddress.add(address, time);
      return wait;
    },
  };
}
