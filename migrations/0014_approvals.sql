CREATE TABLE `approvals` (
	`id` text PRIMARY KEY NOT NULL,
	`product_id` text NOT NULL,
	`agent_key_id` text NOT NULL,
	`action` text NOT NULL,
	`target_id` text,
	`target_name` text,
	`target_revision` integer,
	`user_id` text,
	`input` text,
	`status` text NOT NULL,
	`result` text,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`decided_by` text,
	`decided_at` integer
);
--> statement-breakpoint
CREATE INDEX `approvals_product_status` ON `approvals` (`product_id`,`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `approvals_product_user` ON `approvals` (`product_id`,`user_id`) WHERE user_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX `approvals_created` ON `approvals` (`created_at`);--> statement-breakpoint
ALTER TABLE `rules` ADD `request_id` text;--> statement-breakpoint
CREATE UNIQUE INDEX `rules_product_request` ON `rules` (`product_id`,`request_id`) WHERE request_id IS NOT NULL;--> statement-breakpoint
ALTER TABLE `write_keys` ADD `scope` text DEFAULT 'full' NOT NULL;