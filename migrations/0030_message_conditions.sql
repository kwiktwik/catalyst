ALTER TABLE `deliveries` ADD `may_be_sent` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `flow_run_steps` ADD `found` text;