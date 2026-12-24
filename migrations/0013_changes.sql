CREATE TABLE `changes` (
	`id` text PRIMARY KEY NOT NULL,
	`product_id` text NOT NULL,
	`actor_type` text NOT NULL,
	`actor_id` text NOT NULL,
	`action` text NOT NULL,
	`target_type` text NOT NULL,
	`target_id` text,
	`user_id` text,
	`details` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `changes_product_created` ON `changes` (`product_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `changes_product_target` ON `changes` (`product_id`,`target_id`);--> statement-breakpoint
CREATE INDEX `changes_product_user` ON `changes` (`product_id`,`user_id`) WHERE user_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX `changes_created` ON `changes` (`created_at`);--> statement-breakpoint
ALTER TABLE `channels` ADD `revision` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `rules` ADD `revision` integer DEFAULT 1 NOT NULL;