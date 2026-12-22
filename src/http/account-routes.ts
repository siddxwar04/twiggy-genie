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

const credentialsSchema = z.object({
  email: z
    .string()
    .trim()
    .toLowerCase()
    .max(254)
    .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'must be an email address'),
  // Long enough to resist guessing; capped so that hashing a huge value cannot be used to waste CPU.
  password: z.string().min(8).max(200),
});

// Unlike the evaluation endpoint, a web form sends exact values, so these are strict.
const profileSchema = z.object({
  address: z.string().trim().max(200).nullable(),
  city: z.enum(CITIES).nullable(),
  diet: z.enum(DIETS),
  allergens: z.array(z.enum(ALLERGENS)).max(ALLERGENS.length),
  budget: z.number().int().min(1).max(10_000_000).nullable(),
});

const registerSchema = credentialsSchema.extend(profileSchema.partial().shape);
const profileChangesSchema = profileSchema.partial();

function parse<Output>(schema: z.ZodType<Output>, body: unknown): Output {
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

export function accountRoutes(db: Db): Router {
  const router = Router();
  const json = express.json({ limit: '32kb' });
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

  router.patch('/profile', signedIn, json, async (req, res) => {
    const changes = parse(profileChangesSchema, req.body);
    res.json({ ok: true, profile: await updateProfile(db, currentUser(res), changes) });
  });

  return router;
}
