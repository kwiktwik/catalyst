ALTER TABLE `deliveries` ADD `counted_to` text;--> statement-breakpoint
CREATE INDEX `deliveries_counted_to` ON `deliveries` (`product_id`,`counted_to`,`counted_at`) WHERE counted_to IS NOT NULL;