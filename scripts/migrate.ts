// Applies pending database migrations and exits. The server does the same at start-up;
// this script exists for running migrations on their own (for example before a seed).
import { loadConfig } from '../src/config.ts';
import { openDatabase } from '../src/db/client.ts';

const config = loadConfig();
const database = openDatabase({ url: config.databaseUrl, pgliteDir: config.pgliteDir });
try {
  await database.migrate();
  console.log(`migrations applied (${database.driver})`);
} finally {
  await database.close();
}
