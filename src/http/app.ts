import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { toNodeHandler } from '@modelcontextprotocol/node';
import express, { type ErrorRequestHandler, type Express, type RequestHandler } from 'express';

import type { ChatModel } from '../agent/model.ts';
import type { Transcriber } from '../agent/transcriber.ts';
import { createEvalUser } from '../auth/eval-user.ts';
import type { Database } from '../db/client.ts';
import { AppError, httpStatusFor, toAppError, toErrorBody } from '../errors.ts';
import { type Logger, requestContext } from '../logger.ts';
import type { Tool } from '../mcp/define-tool.ts';
import { createMcpEntry } from '../mcp/entry.ts';
import { accountRoutes, webAccountOnly } from './account-routes.ts';
import { type AuthLimits, createAuthLimits } from './auth-limits.ts';
import { chatRoutes } from './chat-routes.ts';
import { commerceRoutes } from './commerce-routes.ts';
import { parseLooseBody } from './loose-body.ts';
import { orderEventsRoutes } from './order-events-routes.ts';
import { preferenceRoutes } from './preference-routes.ts';
import { voiceRoutes } from './voice-routes.ts';

export interface AppDeps {
  database: Database;
  logger: Logger;
  /** Tests may replace the MCP tool list. */
  tools?: Tool[];
  /** How much faster than real time orders move through their stages. Default 1. */
  lifecycleSpeed?: number;
  /** The clock. Tests replace it to move time without waiting. */
  now?: () => Date;
  /** The language model behind the chat assistant. Without one the assistant is off. */
  model?: ChatModel | null;
  /** Tokens all users together may use in one UTC day. */
  dailyTokenCap?: number;
  /** Speech to text for the microphone button. Without one, voice input is off. */
  transcriber?: Transcriber | null;
  /** The folder holding the built web app (index.html and assets). Without it only the API is served. */
  webDir?: string;
  /** The limits on sign-ins and registrations. Default: the real ones; tests pass their own. */
  authLimits?: AuthLimits;
  /** Proxies of the hosting platform in front of this process. Default 1. */
  trustProxyHops?: number;
}

const CORS_HEADERS =
  'authorization, content-type, accept, mcp-protocol-version, mcp-session-id, mcp-method, mcp-name, last-event-id';

/** The number of addresses in an X-Forwarded-For header (0 when there is none). */
export function forwardedCount(header: string | string[] | undefined): number {
  if (header === undefined) return 0;
  return (Array.isArray(header) ? header.join(',') : header).split(',').filter((entry) => entry.trim() !== '')
    .length;
}

export function createApp(deps: AppDeps): { app: Express; close(): Promise<void> } {
  const { database, logger } = deps;
  const settings = { lifecycleSpeed: deps.lifecycleSpeed ?? 1, now: deps.now ?? (() => new Date()) };
  const mcp = createMcpEntry({ db: database.db, logger, tools: deps.tools, ...settings });
  const mcpNodeHandler = toNodeHandler(mcp, {
    onerror: (error) => logger.error({ err: error }, 'mcp adapter failed'),
  });

  const app = express();
  app.disable('x-powered-by');
  // The hosting platform terminates TLS in front of us. A visitor's address is taken from
  // X-Forwarded-For, counted from the end by the number of proxies we know are ours: a
  // visitor can put anything at the front of that header, but cannot remove what our own
  // proxies append.
  app.set('trust proxy', deps.trustProxyHops ?? 1);

  // Every request gets an id that appears on all of its log lines and in a response header.
  // Only the path is logged: never the query string, headers or body.
  const requestLog: RequestHandler = (req, res, next) => {
    const requestId = randomUUID();
    const started = performance.now();
    // Read now: once a mounted router has taken the request, `req.path` no longer has the prefix.
    const path = req.path;
    res.setHeader('x-request-id', requestId);
    requestContext.run({ requestId }, () => {
      res.on('finish', () => {
        logger.info(
          {
            method: req.method,
            path,
            status: res.statusCode,
            ms: Math.round(performance.now() - started),
            // How many addresses X-Forwarded-For listed: a count, never the addresses. It shows
            // how many proxies stand in front, which TRUST_PROXY_HOPS has to match.
            forwarded: forwardedCount(req.headers['x-forwarded-for']),
          },
          'request',
        );
      });
      next();
    });
  };
  app.use(requestLog);

  // Any origin may call the API. That is safe here because authentication is a bearer
  // header the caller must already hold; there are no cookies for a hostile page to ride on.
  const cors: RequestHandler = (req, res, next) => {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-expose-headers', 'x-request-id, www-authenticate');
    if (req.method === 'OPTIONS') {
      res.setHeader('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader('access-control-allow-headers', CORS_HEADERS);
      res.setHeader('access-control-max-age', '600');
      res.status(204).end();
      return;
    }
    next();
  };
  app.use(cors);

  // Liveness: answers without touching the database, so a slow database cannot make the
  // platform think the process is dead.
  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // Readiness: can we actually serve requests that need the database?
  app.get('/readyz', async (_req, res) => {
    try {
      await database.ping();
      res.json({ status: 'ready', database: database.driver });
    } catch (error) {
      logger.error({ err: error }, 'readiness check failed');
      res.status(503).json({ status: 'unavailable' });
    }
  });

  // The evaluation contract: a profile in, exactly {"token": "..."} out.
  // The body is read as text so that a wrong or missing Content-Type cannot cause a rejection.
  app.post('/api/eval/token', express.text({ type: () => true, limit: '32kb' }), async (req, res) => {
    const body = parseLooseBody(typeof req.body === 'string' ? req.body : '');
    if (!body) {
      throw new AppError('VALIDATION_ERROR', 'The request body must be a JSON object.', {
        nextStep: 'Send for example {"diet":"veg","allergens":[],"city":"Bengaluru","budget":500}.',
      });
    }
    const token = await createEvalUser(database.db, body);
    res.status(200).json({ token });
  });

  app.use(
    '/api',
    accountRoutes(database.db, { limits: deps.authLimits ?? createAuthLimits(), now: settings.now }),
  );
  app.use('/api', commerceRoutes(database.db, settings, logger));
  app.use('/api', orderEventsRoutes({ db: database.db, settings, logger }));
  app.use('/api', preferenceRoutes(database.db, settings.now));
  // The chat reaches the shop through `mcp`, the same entry function that serves POST /mcp.
  app.use(
    '/api',
    chatRoutes({
      db: database.db,
      settings,
      mcp,
      logger,
      model: deps.model ?? null,
      dailyTokenCap: deps.dailyTokenCap ?? 3_000_000,
    }),
  );
  app.use(
    '/api',
    voiceRoutes({
      db: database.db,
      logger,
      now: settings.now,
      transcriber: deps.transcriber ?? null,
      webAccountOnly,
    }),
  );

  // The body is not parsed here: the MCP entry reads the raw request itself.
  app.all('/mcp', (req, res) => {
    mcpNodeHandler(req, res).catch((error: unknown) => logger.error({ err: error }, 'mcp adapter failed'));
  });

  // The built web app, when there is one. It is static files: the browser gets the same
  // page for every address and talks to the API above with the person's token.
  if (deps.webDir) {
    const indexFile = path.join(deps.webDir, 'index.html');
    // File names under /assets contain a hash of their content, so they can be cached for good.
    app.use(
      '/assets',
      express.static(path.join(deps.webDir, 'assets'), { immutable: true, maxAge: '365d', index: false }),
    );
    app.use(express.static(deps.webDir, { index: false }));
    app.use((req, res, next) => {
      // HEAD as well as GET: link checkers and uptime monitors ask with HEAD, and a 404 there
      // makes a working page look dead.
      const asksForAPage = req.method === 'GET' || req.method === 'HEAD';
      const isPage = asksForAPage && !req.path.startsWith('/api/') && req.path !== '/mcp';
      if (!isPage || req.path.startsWith('/assets/')) return next();
      // The page may load scripts, styles and fonts from this server only, and may not be framed.
      res.setHeader(
        'content-security-policy',
        "default-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      );
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader('referrer-policy', 'no-referrer');
      // The page itself is small and names the current asset files, so it is never cached.
      res.setHeader('cache-control', 'no-cache');
      res.sendFile(indexFile);
    });
  }

  app.use((_req, _res, next) => {
    next(new AppError('NOT_FOUND', 'No such route.'));
  });

  const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
    let appError: AppError;
    if (error instanceof AppError) {
      appError = error;
    } else if (typeof error?.status === 'number' && error.status >= 400 && error.status < 500) {
      // Raised by Express's body reader: too large, bad encoding, aborted.
      appError = new AppError('VALIDATION_ERROR', 'The request body could not be read.');
    } else {
      logger.error({ err: error }, 'request failed');
      appError = toAppError(error);
    }
    if (res.headersSent) return;
    res.status(httpStatusFor(appError.code)).json(toErrorBody(appError));
  };
  app.use(errorHandler);

  return { app, close: () => mcp.close() };
}
