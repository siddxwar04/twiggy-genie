CREATE TABLE "preferences" (
	"user_id" text PRIMARY KEY NOT NULL,
	"memory_enabled" boolean DEFAULT true NOT NULL,
	"forget_before" timestamp with time zone,
	"favourite_cuisines" text[] DEFAULT '{}'::text[] NOT NULL,
	"spice" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "preferences_spice_check" CHECK ("preferences"."spice" is null or "preferences"."spice" in ('mild', 'medium', 'hot'))
);
--> statement-breakpoint
ALTER TABLE "preferences" ADD CONSTRAINT "preferences_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;