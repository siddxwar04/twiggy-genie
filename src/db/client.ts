import { fileURLToPath } from 'node:url';

import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { drizzle as drizzlePostgres } from 'drizzle-orm/node-postgres';
import { migrate as migratePostgres } from 'drizzle-orm/node-postgres/migrator';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { migrate as migratePglite } from 'drizzle-orm/pglite/migrator';
import pg from 'pg';

import * as schema from './schema.ts';

/** The query interface every service uses. The same type covers both drivers. */
export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

/** The handle passed to the callback of `db.transaction(...)`. */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export interface Database {
  db: Db;
  driver: 'postgres' | 'pglite';
  /** Applies the SQL files in ./drizzle that have not been applied yet. */
  migrate(): Promise<void>;
  /** Throws when the database cannot answer a trivial query. */
  ping(): Promise<void>;
  close(): Promise<void>;
}

export interface DatabaseOptions {
  /** A Postgres connection string. When absent, an embedded PGlite database is used. */
  url?: string;
  /** Folder for PGlite's files. When absent, PGlite keeps everything in memory. */
  pgliteDir?: string;
  /** Told about connections that fail while idle (for logging). */
  onError?: (error: Error) => void;
}

const migrationsFolder = fileURLToPath(new URL('../../drizzle', import.meta.url));

/**
 * Opens the database. Production and CI use a real Postgres server through `pg`;
 * a laptop with no DATABASE_URL uses PGlite, which is Postgres compiled to run inside
 * the Node process. Both speak the same SQL, so the services do not know which one they have.
 */
export function openDatabase(options: DatabaseOptions): Database {
  if (options.url) {
    const pool = new pg.Pool({
      connectionString: options.url,
      max: 5,
      // Fail a request after 10 s rather than wait forever for a database that is down.
      connectionTimeoutMillis: 10_000,
    });
    // A hosted database closes idle connections and restarts now and then. Node treats an
    // 'error' event that nobody listens to as fatal, so without these listeners one dropped
    // connection would crash the whole service. The pool replaces the connection by itself.
    const onError = options.onError ?? (() => undefined);
    pool.on('error', onError);
    pool.on('connect', (client) => client.on('error', onError));
    const db = drizzlePostgres(pool, { schema });
    return {
      db,
      driver: 'postgres',
      migrate: () => migratePostgres(db, { migrationsFolder }),
      ping: async () => {
        await db.execute(sql`select 1`);
      },
      close: () => pool.end(),
    };
  }

  const client = new PGlite(options.pgliteDir);
  const db = drizzlePglite(client, { schema });
  return {
    db,
    driver: 'pglite',
    migrate: () => migratePglite(db, { migrationsFolder }),
    ping: async () => {
      await db.execute(sql`select 1`);
    },
    close: () => client.close(),
  };
}
