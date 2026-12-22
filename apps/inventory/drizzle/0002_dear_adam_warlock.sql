CREATE TABLE "app_inventory"."purchase_order_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"instance" text NOT NULL,
	"shop_id" text NOT NULL,
	"purchase_order_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"variant_id" text NOT NULL,
	"title" text NOT NULL,
	"sku" text,
	"quantity" integer NOT NULL,
	"unit_cost_minor" bigint NOT NULL,
	"received" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "purchase_order_lines_variant_key" UNIQUE("instance","shop_id","purchase_order_id","variant_id")
);
--> statement-breakpoint
CREATE TABLE "app_inventory"."purchase_orders" (
	"id" uuid PRIMARY KEY NOT NULL,
	"instance" text NOT NULL,
	"shop_id" text NOT NULL,
	"number" text NOT NULL,
	"supplier_id" uuid NOT NULL,
	"supplier_name" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"currency" text NOT NULL,
	"note" text,
	"ordered_at" timestamp (3) with time zone,
	"expected_on" date,
	"created_by" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "purchase_orders_number_key" UNIQUE("instance","shop_id","number"),
	CONSTRAINT "purchase_orders_status_check" CHECK ("app_inventory"."purchase_orders"."status" in ('draft','ordered','partly_received','received','cancelled'))
);
--> statement-breakpoint
CREATE TABLE "app_inventory"."suppliers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"instance" text NOT NULL,
	"shop_id" text NOT NULL,
	"name" text NOT NULL,
	"contact" text,
	"notes" text,
	"archived_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "purchase_orders_shop_idx" ON "app_inventory"."purchase_orders" USING btree ("instance","shop_id","created_at");--> statement-breakpoint
CREATE INDEX "suppliers_shop_idx" ON "app_inventory"."suppliers" USING btree ("instance","shop_id","created_at");