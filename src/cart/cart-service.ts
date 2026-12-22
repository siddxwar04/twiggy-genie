import { eq } from 'drizzle-orm';

import type { AuthUser } from '../auth/tokens.ts';
import type { Db } from '../db/client.ts';
import { carts } from '../db/schema.ts';
import { newId } from '../ids.ts';
import type { Allergen, Diet } from '../policy/vocabulary.ts';
import type { Warning } from '../policy/warnings.ts';

export interface CartLine {
  dish_id: string;
  name: string;
  unit_price: number;
  quantity: number;
  line_total: number;
}

/** The cart as every client sees it (REST and MCP return this same object). */
export interface CartView {
  restaurant: { id: string; name: string } | null;
  items: CartLine[];
  total: number;
  currency: 'INR';
  cart_version: number;
  /** Extra limits stated for this order, on top of the profile. They can only be tightened by tools. */
  constraints: { diet: Diet | null; exclude_allergens: Allergen[]; max_total: number | null };
  within_profile_budget: boolean;
  /** Warnings about this cart. Profile-wide warnings are added by the response envelope. */
  warnings: Warning[];
}

/**
 * Every user has exactly one cart row. It is created the first time it is needed;
 * `on conflict do nothing` makes that safe when two requests arrive together.
 */
async function ensureCart(db: Db, userId: string) {
  await db
    .insert(carts)
    .values({ id: newId('c'), userId })
    .onConflictDoNothing({ target: carts.userId });
  const rows = await db.select().from(carts).where(eq(carts.userId, userId)).limit(1);
  const cart = rows[0];
  if (!cart) throw new Error('cart row missing after insert');
  return cart;
}

/** The caller's own cart. The user comes from the token; there is no user id argument. */
export async function viewCart(db: Db, user: AuthUser): Promise<CartView> {
  const cart = await ensureCart(db, user.id);
  // Dishes cannot be added yet, so a cart has no lines and its total is zero.
  const items: CartLine[] = [];
  const total = items.reduce((sum, line) => sum + line.line_total, 0);
  return {
    restaurant: null,
    items,
    total,
    currency: 'INR',
    cart_version: cart.version,
    constraints: {
      diet: cart.stricterDiet,
      exclude_allergens: cart.extraAllergens,
      max_total: cart.statedMaxTotal,
    },
    within_profile_budget: user.budget === null || total <= user.budget,
    warnings: [],
  };
}
