import { count, getTableColumns, type SQL, sql } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';

import type { Db } from '../db/client.ts';
import { dishes, restaurants } from '../db/schema.ts';
import type { Dataset } from './dataset.ts';

// 500 rows of 10 columns is 5,000 bound parameters per statement, far below what a
// single Postgres statement accepts.
const BATCH_SIZE = 500;

/**
 * "On conflict, overwrite every column except the id with the incoming row."
 * `excluded` is Postgres's name for the row that failed to insert.
 */
function overwriteAllColumns(table: PgTable): Record<string, SQL> {
  const assignments: Record<string, SQL> = {};
  for (const [property, column] of Object.entries(getTableColumns(table))) {
    if (!column.primary) assignments[property] = sql.raw(`excluded."${column.name}"`);
  }
  return assignments;
}

export interface CatalogueCounts {
  restaurants: number;
  dishes: number;
}

/**
 * Writes a validated dataset into the catalogue tables.
 *
 * - One transaction: a failure leaves the previous catalogue exactly as it was.
 * - Upserts by id: running it twice gives the same rows, and a corrected file updates them.
 * - Never deletes: orders point at dishes and restaurants.
 *
 * Returns the row counts in the tables afterwards.
 */
export async function importDataset(db: Db, dataset: Dataset): Promise<CatalogueCounts> {
  return db.transaction(async (tx) => {
    if (dataset.restaurants.length > 0) {
      await tx
        .insert(restaurants)
        .values(
          dataset.restaurants.map((row) => ({
            id: row.id,
            name: row.name,
            city: row.city,
            cuisine: row.cuisine,
            description: row.description,
            lat: row.lat,
            lng: row.lng,
            rating: row.rating,
            openHours: row.open_hours,
            isOpen: row.is_open,
            priceBand: row.price_band,
          })),
        )
        .onConflictDoUpdate({ target: restaurants.id, set: overwriteAllColumns(restaurants) });
    }

    for (let start = 0; start < dataset.dishes.length; start += BATCH_SIZE) {
      await tx
        .insert(dishes)
        .values(
          dataset.dishes.slice(start, start + BATCH_SIZE).map((row) => ({
            id: row.id,
            restaurantId: row.restaurant_id,
            name: row.name,
            vegType: row.veg_type,
            jainFriendly: row.jain_friendly,
            spiceLevel: row.spice_level,
            allergens: row.allergens,
            price: row.price,
            prepMinutes: row.prep_minutes,
            rating: row.rating,
          })),
        )
        .onConflictDoUpdate({ target: dishes.id, set: overwriteAllColumns(dishes) });
    }

    const [restaurantCount] = await tx.select({ value: count() }).from(restaurants);
    const [dishCount] = await tx.select({ value: count() }).from(dishes);
    return { restaurants: restaurantCount?.value ?? 0, dishes: dishCount?.value ?? 0 };
  });
}
