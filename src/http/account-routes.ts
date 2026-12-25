import express, { type RequestHandler, type Response, Router } from 'express';
import { z } from 'zod';

import { getProfile, logIn, logOut, registerAccount, updateProfile } from '../auth/accounts.ts';
import { type AuthUser, authenticate, parseBearer } from '../auth/tokens.ts';
import type { Db } from '../db/client.ts';
import { AppError } from '../errors.ts';
import { ALLERGENS, CITIES, DIETS } from '../policy/vocabulary.ts';

// REST routes for web accounts. Each route validates its input here, at the edge, and
// hands typed values to the account service. No rule about who may do what lives here
// except "you must be logged in".

// Plain ASCII only: one spelling per address, and nothing invisible or unstorable (control
// characters, look-alike letters). Each part of the pattern can match in only one way, so
// checking it takes time proportional to the length even for hostile input.
const EMAIL_PATTERN = /^[!-?A-~]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const MAX_EMAIL_LENGTH = 254;

/** The length is always tested first, so the pattern never runs on a long hostile value. */
export function isEmailAddress(value: string): boolean {
  return value.length <= MAX_EMAIL_LENGTH && EMAIL_PATTERN.test(value);
}

const credentialsSchema = z.object({
  email: z.string().trim().toLowerCase().refine(isEmailAddress, 'must be an email address'),
  // Long enough to resist guessing; capped so that hashing a huge value cannot be used to waste CPU.
  password: z.string().min(8).max(200),
});

// Unlike the evaluation endpoint, a web form sends exact values, so these are strict.
const profileSchema = z.object({
  address: z
    .string()
    .trim()
    .max(200)
    .regex(/^\P{Cc}*$/u, 'must not contain control characters')
    .transform((value) => (value === '' ? null : value))
    .nullable(),
  city: z.enum(CITIES).nullable(),
  diet: z.enum(DIETS),
  allergens: z
    .array(z.enum(ALLERGENS))
    .max(20)
    // Each allergen once, in the vocabulary's order.
    .transform((list) => ALLERGENS.filter((allergen) => list.includes(allergen))),
  budget: z.number().int().min(1).max(10_000_000).nullable(),
});

const registerSchema = credentialsSchema.extend(profileSchema.partial().shape);
const profileChangesSchema = profileSchema.partial();

export function parse<Output>(schema: z.ZodType<Output>, body: unknown): Output {
  const result = schema.safeParse(body ?? {});
  if (result.success) return result.data;
  throw new AppError('VALIDATION_ERROR', 'The request is not valid.', {
    // Field names and reasons only: a rejected password must never be echoed back.
    details: {
      problems: result.error.issues.map((issue) => ({ field: issue.path.join('.'), problem: issue.message })),
    },
  });
}

/** The user that `requireUser` attached to this response. */
export function currentUser(res: Response): AuthUser {
  return res.locals.user as AuthUser;
}

/** Lets a request through only with a valid bearer token; identity comes from nowhere else. */
export function requireUser(db: Db): RequestHandler {
  return async (req, res, next) => {
    const token = parseBearer(req.headers.authorization);
    const user = await authenticate(db, token);
    if (!user) {
      res.setHeader('www-authenticate', 'Bearer realm="twiggy-genie"');
      throw new AppError('UNAUTHENTICATED', 'A valid bearer token is required.', {
        nextStep: 'Log in and send the token in the Authorization header.',
      });
    }
    res.locals.user = user;
    res.locals.token = token;
    next();
  };
}

/**
 * For routes that only a person signed in to the web app may use: the chat and the microphone
 * (they spend model usage), placing and cancelling by button (they record a human click), and
 * everything that can loosen a rule (editing the profile, taking back a constraint stated for
 * an order). An evaluation token is a script's credential: it keeps the profile it was created
 * with and works through the MCP tools, where arguments can only tighten.
 */
export const webAccountOnly: RequestHandler = (_req, res, next) => {
  if (currentUser(res).tokenKind !== 'web') {
    throw new AppError('UNAUTHENTICATED', 'This route is for accounts signed in to the web app.', {
      nextStep:
        'Register or log in in the web app. An evaluation token uses the MCP tools at /mcp and keeps the profile it was created with; POST /api/eval/token gives a new token with another profile.',
    });
  }
  next();
};

export function accountRoutes(db: Db): Router {
  const router = Router();
  const json = express.json({ limit: '4kb' });
  const signedIn = requireUser(db);

  router.post('/auth/register', json, async (req, res) => {
    const { token, profile } = await registerAccount(db, parse(registerSchema, req.body));
    res.status(201).json({ ok: true, token, profile });
  });

  router.post('/auth/login', json, async (req, res) => {
    const { token } = await logIn(db, parse(credentialsSchema, req.body));
    res.json({ ok: true, token });
  });

  router.post('/auth/logout', signedIn, async (_req, res) => {
    await logOut(db, res.locals.token as string);
    res.json({ ok: true });
  });

  router.get('/profile', signedIn, async (_req, res) => {
    res.json({ ok: true, profile: await getProfile(db, currentUser(res)) });
  });

  router.patch('/profile', signedIn, webAccountOnly, json, async (req, res) => {
    const changes = parse(profileChangesSchema, req.body);
    if (Object.keys(changes).length === 0) {
      // Also what a body sent without "Content-Type: application/json" looks like.
      throw new AppError('VALIDATION_ERROR', 'The request changes nothing.', {
        nextStep: 'Send a JSON body with at least one of: address, city, diet, allergens, budget.',
      });
    }
    const { profile, removedFromCart } = await updateProfile(db, currentUser(res), changes);
    res.json({ ok: true, profile, removed_from_cart: removedFromCart });
  });

  return router;
}
