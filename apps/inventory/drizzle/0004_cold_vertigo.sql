ALTER TABLE "app_inventory"."cost_layers" DROP CONSTRAINT "cost_layers_movement_id_unique";--> statement-breakpoint
ALTER TABLE "app_inventory"."cost_changes" ADD COLUMN "quantity" integer;--> statement-breakpoint
ALTER TABLE "app_inventory"."cost_changes" ADD COLUMN "old_currency" text;--> statement-breakpoint
ALTER TABLE "app_inventory"."cost_changes" ADD COLUMN "currency" text;--> statement-breakpoint
ALTER TABLE "app_inventory"."cost_changes" ADD COLUMN "from_movement_id" uuid;--> statement-breakpoint
ALTER TABLE "app_inventory"."cost_layers" ADD COLUMN "part" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "app_inventory"."movements" ADD COLUMN "resolved_by" text;--> statement-breakpoint
CREATE INDEX "cost_changes_from_idx" ON "app_inventory"."cost_changes" USING btree ("instance","shop_id","from_movement_id");--> statement-breakpoint
CREATE INDEX "cost_layers_movement_idx" ON "app_inventory"."cost_layers" USING btree ("instance","shop_id","movement_id");