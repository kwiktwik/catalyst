CREATE TABLE `message_caps` (
	`product_id` text NOT NULL,
	`medium` text NOT NULL,
	`messages` integer NOT NULL,
	`days` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`product_id`, `medium`)
);
--> statement-breakpoint
ALTER TABLE `deliveries` ADD `held_until` integer;--> statement-breakpoint
ALTER TABLE `deliveries` ADD `stopped_as` text;--> statement-breakpoint
ALTER TABLE `deliveries` ADD `counted_on` text;--> statement-breakpoint
ALTER TABLE `deliveries` ADD `counted_at` integer;