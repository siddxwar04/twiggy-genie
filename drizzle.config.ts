import { defineConfig } from 'drizzle-kit';

// Only `drizzle-kit generate` uses this file: it turns src/db/schema.ts into SQL files
// in ./drizzle. Applying them is done by our own code (src/db/client.ts).
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './drizzle',
});
