import { eq, sql } from 'drizzle-orm';

import type { Db } from '../db/client.ts';
import { llmUsage } from '../db/schema.ts';

// Two guards on the chat endpoint. The assistant calls a paid model, and the link is public,
// so one person must not be able to send hundreds of messages a minute and all users
// together must not be able to spend more than a fixed amount in a day.

/** Chat messages one user may send in a window. A real conversation stays far below this. */
export const MESSAGES_PER_WINDOW = 20;
export const WINDOW_MS = 5 * 60 * 1000;

export interface MessageLimiter {
  /** Records one message. Returns the seconds to wait when the user is over the limit, else 0. */
  take(userId: string, now: Date): number;
}

/**
 * A sliding window kept in memory. That is enough here: the service runs as one process,
 * and after a restart the worst case is that a user gets one fresh window.
 */
export function createMessageLimiter(): MessageLimiter {
  const sent = new Map<string, number[]>();
  return {
    take(userId, now) {
      const time = now.getTime();
      const recent = (sent.get(userId) ?? []).filter((at) => time - at < WINDOW_MS);
      const oldest = recent[0];
      if (recent.length >= MESSAGES_PER_WINDOW && oldest !== undefined) {
        sent.set(userId, recent);
        return Math.max(1, Math.ceil((oldest + WINDOW_MS - time) / 1000));
      }
      recent.push(time);
      sent.set(userId, recent);
      // Users who have gone quiet are forgotten, so the map cannot grow without end.
      if (sent.size > 5000) {
        for (const [id, times] of sent) {
          if (times.every((at) => time - at >= WINDOW_MS)) sent.delete(id);
        }
      }
      return 0;
    },
  };
}

function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/** Tokens used so far on this UTC day, by everyone. */
export async function tokensUsedToday(db: Db, now: Date): Promise<number> {
  const [row] = await db
    .select({ input: llmUsage.inputTokens, output: llmUsage.outputTokens })
    .from(llmUsage)
    .where(eq(llmUsage.day, utcDay(now)))
    .limit(1);
  return row ? row.input + row.output : 0;
}

/** Adds one turn's tokens to today's row, creating the row for the first turn of the day. */
export async function recordUsage(
  db: Db,
  now: Date,
  inputTokens: number,
  outputTokens: number,
): Promise<void> {
  await db
    .insert(llmUsage)
    .values({ day: utcDay(now), inputTokens, outputTokens, turns: 1 })
    .onConflictDoUpdate({
      target: llmUsage.day,
      set: {
        inputTokens: sql`${llmUsage.inputTokens} + ${inputTokens}`,
        outputTokens: sql`${llmUsage.outputTokens} + ${outputTokens}`,
        turns: sql`${llmUsage.turns} + 1`,
      },
    });
}

export interface UserTokenBudget {
  /** True when this user has used up their share of today's tokens. */
  spent(userId: string, now: Date): boolean;
  add(userId: string, now: Date, tokens: number): void;
}

/**
 * One user's share of the day's tokens, so a single account cannot use up the assistant for
 * everyone. Kept in memory like the message limiter: a restart gives each user a fresh share,
 * and the total in the database still holds.
 */
export function createUserTokenBudget(tokensPerUserPerDay: number): UserTokenBudget {
  let day = '';
  let used = new Map<string, number>();
  const forToday = (now: Date) => {
    if (utcDay(now) !== day) {
      day = utcDay(now);
      used = new Map();
    }
    return used;
  };
  return {
    spent: (userId, now) => (forToday(now).get(userId) ?? 0) >= tokensPerUserPerDay,
    add(userId, now, tokens) {
      const today = forToday(now);
      today.set(userId, (today.get(userId) ?? 0) + tokens);
    },
  };
}
