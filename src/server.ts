import { existsSync } from 'node:fs';
import path from 'node:path';

import { createOpenAiModel } from './agent/openai-model.ts';
import { createChatTranscriber, createOpenAiTranscriber } from './agent/transcriber.ts';
import { loadConfig } from './config.ts';
import { openDatabase } from './db/client.ts';
import { createApp } from './http/app.ts';
import { startKeepAwake } from './keep-awake.ts';
import { createLogger } from './logger.ts';

const config = loadConfig();
const logger = createLogger(config.logLevel);

const database = openDatabase({
  url: config.databaseUrl,
  pgliteDir: config.pgliteDir,
  onError: (error) => logger.error({ err: error }, 'database connection error'),
});
// Pending migrations are applied before the port opens, so a request never meets an old schema.
await database.migrate();

const model = config.openAiApiKey
  ? createOpenAiModel({
      apiKey: config.openAiApiKey,
      model: config.llmModel,
      baseUrl: config.openAiBaseUrl,
      requestsPerMinute: config.llmRequestsPerMinute,
    })
  : null;
const transcriber = config.openAiApiKey
  ? (config.transcribeVia === 'chat' ? createChatTranscriber : createOpenAiTranscriber)({
      apiKey: config.openAiApiKey,
      model: config.transcribeModel,
      baseUrl: config.openAiBaseUrl,
    })
  : null;
// The web app is built by `npm run build`. Without a build the API and /mcp still work.
const builtWebApp = path.resolve(import.meta.dirname, '../web/dist');
const webDir = existsSync(path.join(builtWebApp, 'index.html')) ? builtWebApp : undefined;
const { app, close } = createApp({
  database,
  logger,
  lifecycleSpeed: config.lifecycleSpeed,
  model,
  transcriber,
  dailyTokenCap: config.llmDailyTokenCap,
  trustProxyHops: config.trustProxyHops,
  webDir,
});
const listener = app.listen(config.port, config.host, (error?: Error) => {
  // Express calls this with an error when the port cannot be opened (for example, already in use).
  if (error) {
    logger.fatal({ err: error }, 'could not start listening');
    process.exit(1);
  }
  logger.info(
    {
      host: config.host,
      port: config.port,
      database: database.driver,
      assistant: model?.name ?? 'off',
      voice: transcriber?.name ?? 'off',
      keepAwake: config.publicUrl ? 'on' : 'off',
      webApp: webDir ? 'built' : 'not built',
    },
    'server listening',
  );
});

// Only where the hosting platform names a public address; never on a laptop or in a test.
const stopKeepAwake = config.publicUrl ? startKeepAwake({ publicUrl: config.publicUrl, logger }) : () => {};

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'shutting down');
  stopKeepAwake();
  listener.close();
  await close();
  await database.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
