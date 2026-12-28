DROP INDEX `flow_runs_one_active`;--> statement-breakpoint
ALTER TABLE `flow_runs` ADD `run_key` text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `flow_runs_one_active` ON `flow_runs` (`flow_id`,`user_id`,`run_key`) WHERE status = 'active' AND entry = 'once_at_a_time';