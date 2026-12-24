import express, { type RequestHandler, Router } from 'express';

import { ModelError } from '../agent/model.ts';
import { AUDIO_TYPES, type Transcriber } from '../agent/transcriber.ts';
import type { Db } from '../db/client.ts';
import { AppError } from '../errors.ts';
import type { Logger } from '../logger.ts';
import { currentUser, requireUser } from './account-routes.ts';
import { createMessageLimiter } from './chat-limits.ts';

// The microphone button of the web app: one short recording in, its words out. Nothing is
// done with the words here. They go back to the browser, into the message box, and reach
// the assistant only when the person presses Send, like any typed message. The recording
// is passed to the transcription service and is not stored or logged.

export interface VoiceDeps {
  db: Db;
  logger: Logger;
  now: () => Date;
  /** Absent when no model key is configured; typing still works. */
  transcriber: Transcriber | null;
  /** Used for the "web accounts only" rule shared with the chat. */
  webAccountOnly: RequestHandler;
}

/** About twenty seconds of speech in any of the formats browsers record. */
export const MAX_AUDIO_BYTES = 1_000_000;
/** A recording shorter than this holds no speech; it is not sent on. */
const SMALLEST_AUDIO_BYTES = 800;
/** A transcript goes into a message box that takes this many characters. */
const MAX_TEXT_CHARS = 1000;
const TRANSCRIPTION_TIME_LIMIT_MS = 20_000;
/** Recordings all users together may send in one UTC day. The service is paid for per recording. */
export const RECORDINGS_PER_DAY = 2000;

export function voiceRoutes(deps: VoiceDeps): Router {
  const { logger, now, transcriber } = deps;
  const router = Router();
  const signedIn = requireUser(deps.db);
  // Every kind of body is read as bytes; whether it is a recording is checked below, by code.
  const audio = express.raw({ type: () => true, limit: MAX_AUDIO_BYTES });
  const limiter = createMessageLimiter();
  // Kept in memory: after a restart the count starts again, which only ever allows a little more.
  const today = { day: '', recordings: 0 };

  router.post('/voice', signedIn, deps.webAccountOnly, audio, async (req, res) => {
    if (!transcriber) {
      throw new AppError('SERVICE_UNAVAILABLE', 'Voice input is not switched on for this server.', {
        nextStep: 'Type the message instead.',
      });
    }
    const mediaType = String(req.headers['content-type'] ?? '')
      .split(';')[0]
      ?.trim()
      .toLowerCase();
    if (!mediaType || !AUDIO_TYPES.includes(mediaType)) {
      throw new AppError('VALIDATION_ERROR', 'The body must be a sound recording.', {
        details: { accepted_content_types: AUDIO_TYPES },
      });
    }
    const recording = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (recording.length < SMALLEST_AUDIO_BYTES) {
      throw new AppError('VALIDATION_ERROR', 'The recording is empty or too short to hold speech.');
    }

    const user = currentUser(res);
    const waitSeconds = limiter.take(user.id, now());
    if (waitSeconds > 0) {
      res.setHeader('retry-after', String(waitSeconds));
      throw new AppError('RATE_LIMITED', 'Too many recordings in a short time.', {
        retryable: true,
        details: { retry_after_seconds: waitSeconds },
        nextStep: `Type the message, or wait ${waitSeconds} seconds.`,
      });
    }
    const day = now().toISOString().slice(0, 10);
    if (today.day !== day) Object.assign(today, { day, recordings: 0 });
    if (today.recordings >= RECORDINGS_PER_DAY) {
      throw new AppError('RATE_LIMITED', 'Voice input has reached its limit for today.', {
        nextStep: 'Type the message instead.',
      });
    }
    today.recordings += 1;

    const started = performance.now();
    // If the person leaves the page, the request to the service is dropped too.
    const gone = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) gone.abort();
    });
    try {
      const heard = await transcriber.transcribe(
        recording,
        mediaType,
        AbortSignal.any([gone.signal, AbortSignal.timeout(TRANSCRIPTION_TIME_LIMIT_MS)]),
      );
      const text = heard.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT_CHARS);
      // The words themselves are not logged: they are the person's message.
      logger.info(
        { bytes: recording.length, characters: text.length, ms: Math.round(performance.now() - started) },
        'recording transcribed',
      );
      res.json({ ok: true, text });
    } catch (error) {
      if (gone.signal.aborted) return;
      const status = error instanceof ModelError ? error.status : null;
      logger.warn({ status, model: transcriber.name }, 'transcription failed');
      throw new AppError('SERVICE_UNAVAILABLE', 'Your words could not be turned into text just now.', {
        retryable: !(error instanceof ModelError) || error.retryable,
        nextStep: 'Try once more, or type the message instead.',
      });
    }
  });

  return router;
}
