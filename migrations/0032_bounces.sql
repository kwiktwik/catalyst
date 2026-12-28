CREATE TABLE `bounced_addresses` (
	`product_id` text NOT NULL,
	`medium` text NOT NULL,
	`address` text NOT NULL,
	`reason` text NOT NULL,
	`bounced_at` integer NOT NULL,
	`allowed_at` integer,
	PRIMARY KEY(`product_id`, `medium`, `address`)
);
--> statement-breakpoint
ALTER TABLE `address_suppressions` ADD `source` text;--> statement-breakpoint
ALTER TABLE `deliveries` ADD `bounced_at` integer;--> statement-breakpoint
ALTER TABLE `deliveries` ADD `complained_at` integer;