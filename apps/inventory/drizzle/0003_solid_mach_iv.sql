CREATE TABLE "app_inventory"."receipt_lines" (
	"id" uuid PRIMARY KEY NOT NULL,
	"instance" text NOT NULL,
	"shop_id" text NOT NULL,
	"receipt_id" uuid NOT NULL,
	"purchase_order_line_id" uuid NOT NULL,
	"variant_id" text NOT NULL,
	"quantity" integer NOT NULL,
	"goods_minor" bigint NOT NULL,
	"extra_minor" bigint NOT NULL,
	"movement_id" uuid NOT NULL,
	"reversed_at" timestamp (3) with time zone,
	CONSTRAINT "receipt_lines_movement_id_unique" UNIQUE("movement_id")
);
--> statement-breakpoint
CREATE TABLE "app_inventory"."receipts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"instance" text NOT NULL,
	"shop_id" text NOT NULL,
	"purchase_order_id" uuid NOT NULL,
	"location_id" uuid NOT NULL,
	"received_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"freight_minor" bigint NOT NULL,
	"duty_minor" bigint NOT NULL,
	"other_minor" bigint NOT NULL,
	"note" text,
	"user_id" text NOT NULL
);
--> statement-breakpoint
CREATE INDEX "receipt_lines_receipt_idx" ON "app_inventory"."receipt_lines" USING btree ("instance","shop_id","receipt_id");--> statement-breakpoint
CREATE INDEX "receipts_order_idx" ON "app_inventory"."receipts" USING btree ("instance","shop_id","purchase_order_id");