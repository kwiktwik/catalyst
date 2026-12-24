ALTER TABLE `event_names` ADD `sample` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `events` ADD `sample` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX `events_product_name_received` ON `events` (`product_id`,`name`,`received_at`);--> statement-breakpoint
ALTER TABLE `rules` ADD `tested_at` integer;--> statement-breakpoint
CREATE INDEX `deliveries_product_channel_sent` ON `deliveries` (`product_id`,`channel_id`,`sent_at`) WHERE sent_at IS NOT NULL;