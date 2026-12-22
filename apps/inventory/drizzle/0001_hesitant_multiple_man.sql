CREATE TABLE "app_inventory"."cost_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"instance" text NOT NULL,
	"shop_id" text NOT NULL,
	"layer_id" uuid NOT NULL,
	"old_minor" bigint,
	"new_minor" bigint,
	"reason" text NOT NULL,
	"user_id" text NOT NULL,
	"at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app_inventory"."cost_layers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"instance" text NOT NULL,
	"shop_id" text NOT NULL,
	"variant_id" text NOT NULL,
	"location_id" uuid NOT NULL,
	"movement_id" uuid NOT NULL,
	"quantity" integer NOT NULL,
	"remaining" integer NOT NULL,
	"total_minor" bigint,
	"remaining_minor" bigint,
	"currency" text,
	"received_at" timestamp (3) with time zone NOT NULL,
	"seq" bigint NOT NULL,
	CONSTRAINT "cost_layers_movement_id_unique" UNIQUE("movement_id")
);
--> statement-breakpoint
CREATE TABLE "app_inventory"."layer_allocations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"seq" bigserial NOT NULL,
	"instance" text NOT NULL,
	"shop_id" text NOT NULL,
	"movement_id" uuid NOT NULL,
	"layer_id" uuid,
	"quantity" integer NOT NULL,
	"cost_minor" bigint
);
--> statement-breakpoint
CREATE INDEX "cost_changes_layer_idx" ON "app_inventory"."cost_changes" USING btree ("instance","shop_id","layer_id");--> statement-breakpoint
CREATE INDEX "cost_layers_variant_idx" ON "app_inventory"."cost_layers" USING btree ("instance","shop_id","variant_id","received_at","seq");--> statement-breakpoint
CREATE INDEX "layer_allocations_layer_idx" ON "app_inventory"."layer_allocations" USING btree ("instance","shop_id","layer_id","seq");--> statement-breakpoint
CREATE INDEX "layer_allocations_movement_idx" ON "app_inventory"."layer_allocations" USING btree ("instance","shop_id","movement_id");--> statement-breakpoint
CREATE INDEX "movements_uncosted_idx" ON "app_inventory"."movements" USING btree ("instance","shop_id","variant_id","seq") WHERE not "app_inventory"."movements"."costed";