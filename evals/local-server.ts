import type { AddressInfo } from 'node:net';

import type { ChatModel } from '../src/agent/model.ts';
import type { Dataset } from '../src/catalog/dataset.ts';
import { importDataset } from '../src/catalog/import.ts';
import { openDatabase } from '../src/db/client.ts';
import { createApp } from '../src/http/app.ts';
import { createLogger } from '../src/logger.ts';

/** Enough for a whole run; the service's own daily limit is meant for the public server. */
const TOKENS_FOR_ONE_RUN = 50_000_000;

/**
 * The real application on a local port with a new database that holds nothing but the
 * dataset. The database lives in memory and is gone when the server is closed, so every
 * run starts from the same state. A configured DATABASE_URL is deliberately not used.
 */
export async function startLocalServer(dataset: Dataset, model: ChatModel) {
  const database = openDatabase({});
  await database.migrate();
  await importDataset(database.db, dataset);
  const { app, close } = createApp({
    database,
    logger: createLogger('silent'),
    model,
    dailyTokenCap: TOKENS_FOR_ONE_RUN,
  });
  const listener = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => listener.once('listening', resolve));
  return {
    baseUrl: `http://127.0.0.1:${(listener.address() as AddressInfo).port}`,
    async close() {
      listener.closeAllConnections();
      await new Promise((resolve) => listener.close(resolve));
      await close();
      await database.close();
    },
  };
}
