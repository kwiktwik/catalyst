ALTER TABLE `events` ADD `outcomes` text;--> statement-breakpoint
CREATE INDEX `profiles_product_updated` ON `profiles` (`product_id`,`updated_at`,`user_id`);