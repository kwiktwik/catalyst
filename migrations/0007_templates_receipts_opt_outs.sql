CREATE TABLE `address_opt_outs` (
	`product_id` text NOT NULL,
	`medium` text NOT NULL,
	`address` text NOT NULL,
	`opted_out` integer NOT NULL,
	`source` text NOT NULL,
	`changed_at` integer NOT NULL,
	PRIMARY KEY(`product_id`, `medium`, `address`),
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
ALTER TABLE `channels` ADD `last_callback_at` integer;--> statement-breakpoint
ALTER TABLE `deliveries` ADD `provider_address` text;--> statement-breakpoint
ALTER TABLE `deliveries` ADD `delivered_at` integer;--> statement-breakpoint
ALTER TABLE `deliveries` ADD `read_at` integer;--> statement-breakpoint
CREATE INDEX `deliveries_product_provider_message` ON `deliveries` (`product_id`,`provider_message_id`);--> statement-breakpoint
CREATE INDEX `deliveries_product_provider_address` ON `deliveries` (`product_id`,`provider_address`);