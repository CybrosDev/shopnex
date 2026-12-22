CREATE TABLE "app_inventory"."drifts" (
	"instance" text NOT NULL,
	"shop_id" text NOT NULL,
	"variant_id" text NOT NULL,
	"difference" integer NOT NULL,
	"live_quantity" integer NOT NULL,
	"read_at" timestamp (3) with time zone NOT NULL,
	"first_seen_at" timestamp (3) with time zone NOT NULL,
	"last_seen_at" timestamp (3) with time zone NOT NULL,
	"other_difference" integer,
	CONSTRAINT "drifts_instance_shop_id_variant_id_pk" PRIMARY KEY("instance","shop_id","variant_id")
);
--> statement-breakpoint
CREATE TABLE "app_inventory"."inbox" (
	"instance" text NOT NULL,
	"shop_id" text NOT NULL,
	"webhook_id" text NOT NULL,
	"type" text NOT NULL,
	"payload" jsonb NOT NULL,
	"event_at" timestamp (3) with time zone NOT NULL,
	"received_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp (3) with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"error" text,
	CONSTRAINT "inbox_instance_shop_id_webhook_id_pk" PRIMARY KEY("instance","shop_id","webhook_id")
);
--> statement-breakpoint
CREATE TABLE "app_inventory"."locations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"instance" text NOT NULL,
	"shop_id" text NOT NULL,
	"name" text NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app_inventory"."movements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"seq" bigserial NOT NULL,
	"instance" text NOT NULL,
	"shop_id" text NOT NULL,
	"variant_id" text NOT NULL,
	"location_id" uuid NOT NULL,
	"quantity" integer NOT NULL,
	"type" text NOT NULL,
	"note" text,
	"source" text NOT NULL,
	"live_at" timestamp (3) with time zone,
	"recorded_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"is_reading" boolean DEFAULT false NOT NULL,
	"user_id" text,
	"order_id" text,
	"order_line_id" text,
	"event_id" text,
	"corrects_id" uuid,
	"in_cost_minor" bigint,
	"currency" text,
	"costed" boolean DEFAULT false NOT NULL,
	"review" text,
	"resolution" text,
	CONSTRAINT "movements_source_key" UNIQUE("instance","shop_id","source"),
	CONSTRAINT "movements_type_check" CHECK ("app_inventory"."movements"."type" in ('opening','purchase','purchase_reversed','sale','sale_returned','damaged','lost','internal_use','found','recount','customer_return','store_edit','variant_removed','correction','unexplained')),
	CONSTRAINT "movements_review_check" CHECK ("app_inventory"."movements"."review" in ('possible_overwrite','variant_removed')),
	CONSTRAINT "movements_resolution_check" CHECK ("app_inventory"."movements"."resolution" in ('restored','kept','carried','written_off'))
);
--> statement-breakpoint
CREATE TABLE "app_inventory"."order_lines" (
	"instance" text NOT NULL,
	"shop_id" text NOT NULL,
	"line_id" text NOT NULL,
	"order_id" text NOT NULL,
	"variant_id" text,
	"product_id" text,
	"title" text NOT NULL,
	"variant_title" text,
	"sku" text,
	"unit_price_minor" bigint NOT NULL,
	"quantity" integer NOT NULL,
	"discount_minor" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "order_lines_instance_shop_id_line_id_pk" PRIMARY KEY("instance","shop_id","line_id")
);
--> statement-breakpoint
CREATE TABLE "app_inventory"."orders" (
	"instance" text NOT NULL,
	"shop_id" text NOT NULL,
	"order_id" text NOT NULL,
	"number" text NOT NULL,
	"channel_id" text,
	"currency" text NOT NULL,
	"placed_at" timestamp (3) with time zone NOT NULL,
	"created_event_at" timestamp (3) with time zone,
	"financial_status" text NOT NULL,
	"cancelled_at" timestamp (3) with time zone,
	"cancel_event_at" timestamp (3) with time zone,
	"total_minor" bigint NOT NULL,
	"taxes_included" boolean DEFAULT false NOT NULL,
	"tax_lines" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"refunded_minor" bigint DEFAULT 0 NOT NULL,
	"refund_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"state_at" timestamp (3) with time zone,
	CONSTRAINT "orders_instance_shop_id_order_id_pk" PRIMARY KEY("instance","shop_id","order_id")
);
--> statement-breakpoint
CREATE TABLE "app_inventory"."outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"instance" text NOT NULL,
	"shop_id" text NOT NULL,
	"variant_id" text NOT NULL,
	"delta" integer NOT NULL,
	"start_tracking" boolean DEFAULT false NOT NULL,
	"kind" text NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"movement_id" uuid,
	"status" text DEFAULT 'pending' NOT NULL,
	"refusal" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"user_id" text
);
--> statement-breakpoint
CREATE TABLE "app_inventory"."shops" (
	"instance" text NOT NULL,
	"shop_id" text NOT NULL,
	"name" text,
	"currency" text,
	"channels" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"sync_state" text DEFAULT 'new' NOT NULL,
	"synced_at" timestamp (3) with time zone,
	"sync_run_id" uuid,
	"checked_at" timestamp (3) with time zone,
	"can_adjust" boolean DEFAULT true NOT NULL,
	"next_po_number" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shops_instance_shop_id_pk" PRIMARY KEY("instance","shop_id")
);
--> statement-breakpoint
CREATE TABLE "app_inventory"."users" (
	"instance" text NOT NULL,
	"shop_id" text NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	CONSTRAINT "users_instance_shop_id_user_id_pk" PRIMARY KEY("instance","shop_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "app_inventory"."variants" (
	"instance" text NOT NULL,
	"shop_id" text NOT NULL,
	"variant_id" text NOT NULL,
	"product_id" text NOT NULL,
	"product_title" text NOT NULL,
	"variant_title" text NOT NULL,
	"sku" text,
	"tracked" boolean DEFAULT false NOT NULL,
	"live_quantity" integer,
	"removed_at" timestamp (3) with time zone,
	"state_at" timestamp (3) with time zone,
	"sync_run_id" uuid,
	CONSTRAINT "variants_instance_shop_id_variant_id_pk" PRIMARY KEY("instance","shop_id","variant_id")
);
--> statement-breakpoint
CREATE INDEX "inbox_unprocessed_idx" ON "app_inventory"."inbox" USING btree ("received_at") WHERE "app_inventory"."inbox"."processed_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "locations_default_key" ON "app_inventory"."locations" USING btree ("instance","shop_id") WHERE "app_inventory"."locations"."is_default";--> statement-breakpoint
CREATE INDEX "movements_variant_idx" ON "app_inventory"."movements" USING btree ("instance","shop_id","variant_id","seq");--> statement-breakpoint
CREATE INDEX "movements_order_idx" ON "app_inventory"."movements" USING btree ("instance","shop_id","order_id");--> statement-breakpoint
CREATE INDEX "order_lines_order_idx" ON "app_inventory"."order_lines" USING btree ("instance","shop_id","order_id");--> statement-breakpoint
CREATE INDEX "order_lines_variant_idx" ON "app_inventory"."order_lines" USING btree ("instance","shop_id","variant_id");--> statement-breakpoint
CREATE INDEX "outbox_due_idx" ON "app_inventory"."outbox" USING btree ("status","next_attempt_at");