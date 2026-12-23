ALTER TABLE `channels` ADD `last_callback_at` integer;--> statement-breakpoint
ALTER TABLE `deliveries` ADD `provider_address` text;--> statement-breakpoint
ALTER TABLE `deliveries` ADD `delivered_at` integer;--> statement-breakpoint
ALTER TABLE `deliveries` ADD `read_at` integer;--> statement-breakpoint
CREATE INDEX `deliveries_product_provider_message` ON `deliveries` (`product_id`,`provider_message_id`);--> statement-breakpoint
CREATE INDEX `deliveries_product_provider_address` ON `deliveries` (`product_id`,`provider_address`);