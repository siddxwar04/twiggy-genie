// The shapes the server sends. The app only renders these; it never works out a price,
// a total, whether a dish is allowed, or the status of an order.

export type Diet = 'veg' | 'jain' | 'eggetarian' | 'nonveg';
export type VegType = 'veg' | 'egg' | 'nonveg';
export type OrderStatus =
  'PLACED' | 'ACCEPTED' | 'PREPARING' | 'OUT_FOR_DELIVERY' | 'DELIVERED' | 'CANCELLED';

export interface Profile {
  email: string;
  address: string | null;
  city: string | null;
  diet: Diet;
  allergens: string[];
  budget: number | null;
  /** The delivery point, if the person shared one. The server keeps it rounded to about 100 m. */
  location: { lat: number; lng: number } | null;
}

export interface CartItem {
  dish_id: string;
  name: string;
  unit_price: number;
  quantity: number;
  line_total: number;
}

export interface Warning {
  code: string;
  message: string;
}

export interface Cart {
  restaurant: { id: string; name: string; city: string; is_open: boolean } | null;
  items: CartItem[];
  total: number;
  cart_version: number;
  /** Rules added for this order on top of the profile. They can only make it stricter. */
  constraints: { diet: Diet | null; exclude_allergens: string[]; max_total: number | null };
  within_profile_budget: boolean;
  within_stated_limit: boolean;
  warnings: Warning[];
}

/** Why the server will not let a dish be ordered. */
export interface BlockedReason {
  code: string;
  allergens?: string[];
}

export interface Dish {
  id: string;
  name: string;
  price: number;
  veg_type: VegType;
  jain_friendly?: boolean;
  spice_level: number;
  listed_allergens: string[];
  rating?: number;
  eta_minutes: number;
  orderable?: boolean;
  blocked_reasons?: BlockedReason[];
}

export interface RestaurantResult {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  rating: number;
  price_band: number;
  is_open: boolean;
  matching_dish_count?: number;
  matching_dishes?: Dish[];
}

export interface Menu {
  restaurant: RestaurantResult & { accepting_orders: boolean };
  dishes: Dish[];
  dish_count: number;
  orderable_count: number;
}

export interface Checks {
  diet: Diet;
  diet_ok: boolean;
  avoided_allergens: string[];
  no_listed_allergen_conflict: boolean;
  restaurant_open: boolean;
  stated_limit: number | null;
  within_stated_limit: boolean;
  profile_budget: number | null;
  within_profile_budget: boolean;
}

/** A reviewed order waiting for the person's decision. It is valid for one cart version only. */
export interface Review {
  confirmation_id: string;
  expires_at: string;
  cart_version: number;
  restaurant: { id: string; name: string } | null;
  items: CartItem[];
  total: number;
  eta_minutes: number;
  /** The server's sentence on where the estimate was measured to. */
  eta_basis?: string;
  checks: Checks;
  requires_second_confirmation: boolean;
  second_confirmation_reasons: string[];
}

export interface Order {
  order_id: string;
  status: OrderStatus;
  total: number;
  restaurant?: { id: string; name: string | null };
  items?: CartItem[];
  placed_at?: string;
  estimated_delivery_at?: string;
  eta_minutes?: number;
  timeline?: { status: OrderStatus; at: string }[];
  can_cancel?: boolean;
  cancelled_at?: string;
}

/** One tool call the assistant made, as shown in the activity line. */
export interface Step {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  state: 'running' | 'ok' | 'refused';
  code: string | null;
  message: string | null;
  ms: number | null;
}

export interface ResultBlock {
  tool: string;
  restaurants: RestaurantResult[];
  menu: Menu | null;
  totalCount: number | null;
  /** Set when the rows are the server's alternatives to a search that matched nothing: what they are. */
  note: string | null;
}

export type ChatMessage =
  /** `reviewId`: the review that was on screen when this was sent, if any. */
  | { id: string; role: 'user'; text: string; reviewId: string | null }
  | {
      id: string;
      role: 'genie';
      text: string;
      steps: Step[];
      results: ResultBlock[];
      /** The confirmation this reply prepared, if any. */
      reviewId: string | null;
      error: { code: string; message: string; retryable: boolean } | null;
      state: 'working' | 'done' | 'stopped';
      startedAt: number;
    }
  /** News from the server about the order being followed. Nobody said it, so it is not sent to the model. */
  | { id: string; role: 'order-update'; text: string };

/** The events of POST /api/chat, in the order the server sends them. */
export type ChatEvent =
  | { type: 'cart'; cart: Cart }
  | { type: 'tool_start'; id: string; name: string; arguments: Record<string, unknown> }
  | {
      type: 'tool_end';
      id: string;
      name: string;
      ok: boolean;
      code: string | null;
      message: string | null;
      ms: number;
    }
  | { type: 'results'; tool: string; data: Record<string, unknown> }
  /** A piece of the reply while it is being written; the `text` event after it carries the whole. */
  | { type: 'text_delta'; text: string }
  | { type: 'text'; text: string }
  | {
      type: 'confirmation_required';
      step: 1 | 2;
      confirmation: Partial<Review> & { confirmation_id: string };
    }
  | { type: 'order'; order: { order_id?: string } }
  | { type: 'error'; code: string; message: string; retryable: boolean }
  | { type: 'done'; reason: string };

export type SpicePreference = 'mild' | 'medium' | 'hot';

/** A dish the person has ordered before, with the server's verdict on ordering it now. */
export interface UsualDish {
  dish_id: string;
  name: string;
  restaurant_id: string;
  restaurant_name: string;
  times_ordered: number;
  last_ordered_at: string;
  orderable: boolean;
  blocked_reasons: BlockedReason[];
}

/**
 * What Genie remembers, as GET /api/preferences sends it. The two parts are kept apart so
 * the page can label each: `inferred` was worked out from orders, `explicit` is what the
 * person chose themselves.
 */
export interface Memory {
  memory_enabled: boolean;
  explicit: { favourite_cuisines: string[]; spice: SpicePreference | null };
  inferred: {
    based_on_orders: number;
    /** Only orders placed after this moment are used; null when nothing was forgotten. */
    since: string | null;
    usual_dishes: UsualDish[];
    last_order: {
      order_id: string;
      placed_at: string;
      restaurant: { id: string; name: string | null };
      items: { dish_id: string; name: string; quantity: number }[];
    } | null;
    usual_cuisine: { cuisine: string; orders: number } | null;
  };
  /** The cuisines the server accepts as favourites. */
  available_cuisines: string[];
}
