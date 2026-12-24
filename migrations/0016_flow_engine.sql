ALTER TABLE `events` ADD `flows_decided_at` integer DEFAULT 0;--> statement-breakpoint
CREATE INDEX `deliveries_flow_status` ON `deliveries` (`rule_id`,`status`,`flow_run_id`) WHERE flow_run_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX `flow_runs_product_event` ON `flow_runs` (`product_id`,`event_id`);--> statement-breakpoint
CREATE INDEX `flow_runs_due` ON `flow_runs` (`due_at`) WHERE status = 'active';--> statement-breakpoint
CREATE INDEX `flow_runs_flow_active` ON `flow_runs` (`flow_id`) WHERE status = 'active';--> statement-breakpoint
CREATE INDEX `flow_runs_over_updated` ON `flow_runs` (`updated_at`) WHERE status IN ('finished', 'ended');