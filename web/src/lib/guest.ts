// "Try it as a guest": a visitor who only wants a look gets a real account without typing
// anything. It is an ordinary registration with a made-up address and a random password, so
// every rule and limit of an account applies. Nobody is told the password: the account
// lasts as long as this browser tab stays signed in.

/** Where a guest starts. The profile can be changed like any other. */
export const GUEST_CITY = 'Bengaluru';

const hex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');

/** An address that can never receive mail (example.com is reserved), and a password nobody has seen. */
export function guestCredentials(random: (length: number) => Uint8Array): {
  email: string;
  password: string;
} {
  return { email: `guest-${hex(random(8))}@example.com`, password: hex(random(16)) };
}
