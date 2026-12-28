CREATE TABLE `user_merges` (
	`id` text PRIMARY KEY NOT NULL,
	`product_id` text NOT NULL,
	`user_id` text NOT NULL,
	`into_user_id` text NOT NULL,
	`merged_at` integer NOT NULL,
	`finished_at` integer,
	`lease_until` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `user_merges_product_user` ON `user_merges` (`product_id`,`user_id`);--> statement-breakpoint
CREATE INDEX `user_merges_product_into` ON `user_merges` (`product_id`,`into_user_id`,`finished_at`);--> statement-breakpoint
CREATE INDEX `user_merges_unfinished` ON `user_merges` (`lease_until`) WHERE finished_at IS NULL;--> statement-breakpoint
ALTER TABLE `deliveries` ADD `merged` integer DEFAULT false NOT NULL;