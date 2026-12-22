CREATE TABLE "auth_tokens" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_tokens_kind_check" CHECK ("auth_tokens"."kind" in ('web', 'eval'))
);
--> statement-breakpoint
CREATE TABLE "carts" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"restaurant_id" text,
	"version" integer DEFAULT 1 NOT NULL,
	"extra_allergens" text[] DEFAULT '{}'::text[] NOT NULL,
	"stricter_diet" text,
	"stated_max_total" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "carts_user_id_unique" UNIQUE("user_id"),
	CONSTRAINT "carts_extra_allergens_check" CHECK ("carts"."extra_allergens" <@ array['dairy', 'gluten', 'soy', 'peanut', 'tree_nut', 'egg', 'shellfish']::text[]),
	CONSTRAINT "carts_stricter_diet_check" CHECK ("carts"."stricter_diet" is null or "carts"."stricter_diet" in ('veg', 'jain', 'eggetarian', 'nonveg')),
	CONSTRAINT "carts_stated_max_total_check" CHECK ("carts"."stated_max_total" is null or "carts"."stated_max_total" > 0)
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"email" text,
	"password_hash" text,
	"address" text,
	"city" text,
	"diet" text NOT NULL,
	"allergens" text[] DEFAULT '{}'::text[] NOT NULL,
	"unknown_allergens" text[] DEFAULT '{}'::text[] NOT NULL,
	"budget" integer,
	"profile_notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email"),
	CONSTRAINT "users_kind_check" CHECK ("users"."kind" in ('web', 'eval')),
	CONSTRAINT "users_city_check" CHECK ("users"."city" is null or "users"."city" in ('Bengaluru', 'Chennai', 'Delhi', 'Hyderabad', 'Mumbai', 'Pune')),
	CONSTRAINT "users_diet_check" CHECK ("users"."diet" in ('veg', 'jain', 'eggetarian', 'nonveg')),
	CONSTRAINT "users_allergens_check" CHECK ("users"."allergens" <@ array['dairy', 'gluten', 'soy', 'peanut', 'tree_nut', 'egg', 'shellfish']::text[]),
	CONSTRAINT "users_budget_check" CHECK ("users"."budget" is null or "users"."budget" > 0)
);
--> statement-breakpoint
ALTER TABLE "auth_tokens" ADD CONSTRAINT "auth_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "carts" ADD CONSTRAINT "carts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;