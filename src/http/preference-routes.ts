import express, { Router } from 'express';
import { z } from 'zod';

import type { Db } from '../db/client.ts';
import { SPICE_PREFERENCES } from '../db/schema.ts';
import { AppError } from '../errors.ts';
import { forgetMemory, getMemory, savePreferences } from '../preferences/preference-service.ts';
import { currentUser, parse, requireUser } from './account-routes.ts';

// What Genie remembers about the caller: see it, change it, forget it.
//
//   GET    /api/preferences   what is remembered, in two labelled parts
//   PUT    /api/preferences   save preferences, or switch memory on or off
//   DELETE /api/preferences   forget everything
//
// No route takes a user id: whose memory is read or changed comes from the bearer token
// alone, so another person's memory cannot even be asked for (safety invariant 1). Both web
// accounts and evaluation tokens may use these routes, because nothing here can loosen a
// rule: memory only suggests, and every order still passes the commerce checks.

const changesSchema = z.object({
  // Only the shape is checked here. Which cuisines exist, and how many may be saved, needs
  // the catalogue, so the service decides that.
  favourite_cuisines: z.array(z.string().max(60)).max(50).optional(),
  spice: z.enum(SPICE_PREFERENCES).nullable().optional(),
  memory_enabled: z.boolean().optional(),
});

export function preferenceRoutes(db: Db, now: () => Date): Router {
  const router = Router();
  const json = express.json({ limit: '4kb' });
  const signedIn = requireUser(db);

  router.get('/preferences', signedIn, async (_req, res) => {
    res.json({ ok: true, ...(await getMemory(db, currentUser(res))) });
  });

  router.put('/preferences', signedIn, json, async (req, res) => {
    const body = parse(changesSchema, req.body);
    const changes = {
      favouriteCuisines: body.favourite_cuisines,
      spice: body.spice,
      memoryEnabled: body.memory_enabled,
    };
    if (Object.values(changes).every((value) => value === undefined)) {
      // Also what a body sent without "Content-Type: application/json" looks like.
      throw new AppError('VALIDATION_ERROR', 'The request changes nothing.', {
        nextStep: 'Send a JSON body with at least one of: favourite_cuisines, spice, memory_enabled.',
      });
    }
    res.json({ ok: true, ...(await savePreferences(db, currentUser(res), changes, now())) });
  });

  router.delete('/preferences', signedIn, async (_req, res) => {
    const memory = await forgetMemory(db, currentUser(res), now());
    res.json({
      ok: true,
      ...memory,
      // Said in the answer itself, so no client has to guess what "forget" covered.
      forgotten: true,
      order_history_kept: true,
      message:
        'Saved preferences were cleared and orders placed before now are no longer used. Your order history itself is kept.',
    });
  });

  return router;
}
