ALTER TABLE `flows` ADD `converted_version_id` text;--> statement-breakpoint
CREATE UNIQUE INDEX `flows_source_rule` ON `flows` (`source_rule_id`) WHERE source_rule_id IS NOT NULL AND deleted_at IS NULL;--> statement-breakpoint
ALTER TABLE `rules` ADD `retired_at` integer;--> statement-breakpoint
CREATE INDEX `deliveries_rule_waiting` ON `deliveries` (`rule_id`) WHERE flow_run_id IS NULL AND status IN ('scheduled', 'queued', 'sending');--> statement-breakpoint
CREATE INDEX `flow_runs_flow_over` ON `flow_runs` (`flow_id`,`updated_at`) WHERE status IN ('finished', 'ended');