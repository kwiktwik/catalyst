CREATE TABLE `flow_holdouts` (
	`id` text PRIMARY KEY NOT NULL,
	`product_id` text NOT NULL,
	`flow_id` text NOT NULL,
	`event_id` text NOT NULL,
	`user_id` text NOT NULL,
	`run_key` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `flow_holdouts_product_user` ON `flow_holdouts` (`product_id`,`user_id`);--> statement-breakpoint
CREATE INDEX `flow_holdouts_flow_created` ON `flow_holdouts` (`flow_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `flow_holdouts_created` ON `flow_holdouts` (`created_at`);