import { randomBytes } from 'node:crypto';

/** A random, unguessable id with a readable prefix, for example `u_3f9a…`. */
export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString('hex')}`;
}
