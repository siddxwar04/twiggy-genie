// Loads the dataset into the catalogue tables. Safe to run again: rows are upserted by id.
//
//   node scripts/seed.ts [folder]        folder defaults to ./data/twiggy_genie_v1
//
// The dataset is not part of this repository. The folder must hold restaurants.json and
// dishes.json; both are validated in full before anything is written.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { DatasetError, parseDataset } from '../src/catalog/dataset.ts';
import { importDataset } from '../src/catalog/import.ts';
import { loadConfig } from '../src/config.ts';
import { openDatabase } from '../src/db/client.ts';

// Version 1 of the dataset has exactly this many rows; a different count means a wrong or damaged file.
const EXPECTED = { restaurants: 120, dishes: 3000 };

const folder = path.resolve(process.argv[2] ?? 'data/twiggy_genie_v1');

async function readJson(name: string): Promise<unknown> {
  return JSON.parse(await readFile(path.join(folder, name), 'utf8'));
}

const config = loadConfig();
const database = openDatabase({ url: config.databaseUrl, pgliteDir: config.pgliteDir });
try {
  const dataset = parseDataset(
    { restaurants: await readJson('restaurants.json'), dishes: await readJson('dishes.json') },
    EXPECTED,
  );
  await database.migrate();
  const counts = await importDataset(database.db, dataset);
  console.log(
    `catalogue ready (${database.driver}): ${counts.restaurants} restaurants, ${counts.dishes} dishes`,
  );
} catch (error) {
  if (error instanceof DatasetError) {
    console.error(error.message);
    for (const problem of error.problems) console.error(`  - ${problem}`);
  } else {
    // A database error's message can quote the rows being written, and those hold untrusted
    // text from the dataset. Print what kind of failure it was, not its contents.
    const code =
      (error as { code?: unknown; cause?: { code?: unknown } })?.cause?.code ??
      (error as { code?: unknown })?.code;
    const kind = error instanceof Error ? error.name : 'Error';
    console.error(
      `seed failed: ${kind}${typeof code === 'string' ? ` (${code})` : ''}. Nothing was written.`,
    );
  }
  process.exitCode = 1;
} finally {
  await database.close();
}
