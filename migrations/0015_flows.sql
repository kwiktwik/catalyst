CREATE TABLE `flow_run_steps` (
	`run_id` text NOT NULL,
	`step_id` text NOT NULL,
	`product_id` text NOT NULL,
	`user_id` text NOT NULL,
	`result` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`run_id`, `step_id`)
);
--> statement-breakpoint
CREATE INDEX `flow_run_steps_product_user` ON `flow_run_steps` (`product_id`,`user_id`);--> statement-breakpoint
CREATE TABLE `flow_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`product_id` text NOT NULL,
	`flow_id` text NOT NULL,
	`version_id` text NOT NULL,
	`event_id` text NOT NULL,
	`user_id` text NOT NULL,
	`entry` text NOT NULL,
	`step_id` text,
	`due_at` integer,
	`lease_until` integer,
	`status` text NOT NULL,
	`exit_reason` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `flow_runs_one_active` ON `flow_runs` (`flow_id`,`user_id`) WHERE status = 'active' AND entry = 'once_at_a_time';--> statement-breakpoint
CREATE INDEX `flow_runs_product_user` ON `flow_runs` (`product_id`,`user_id`);--> statement-breakpoint
CREATE TABLE `flow_versions` (
	`id` text PRIMARY KEY NOT NULL,
	`product_id` text NOT NULL,
	`flow_id` text NOT NULL,
	`number` integer NOT NULL,
	`definition` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `flow_versions_product_id` ON `flow_versions` (`product_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `flow_versions_flow_number` ON `flow_versions` (`flow_id`,`number`);--> statement-breakpoint
CREATE TABLE `flows` (
	`id` text PRIMARY KEY NOT NULL,
	`product_id` text NOT NULL,
	`name` text NOT NULL,
	`status` text NOT NULL,
	`draft` text NOT NULL,
	`draft_revision` integer DEFAULT 1 NOT NULL,
	`live_version_id` text,
	`source_rule_id` text,
	`tested_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer
);
--> statement-breakpoint
CREATE INDEX `flows_product_id` ON `flows` (`product_id`);--> statement-breakpoint
ALTER TABLE `deliveries` ADD `flow_run_id` text;--> statement-breakpoint
ALTER TABLE `deliveries` ADD `flow_step_id` text;