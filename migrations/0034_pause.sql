ALTER TABLE `deliveries` ADD `paused_from` integer;--> statement-breakpoint
CREATE INDEX `deliveries_paused` ON `deliveries` (`rule_id`,`paused_from`) WHERE paused_from IS NOT NULL AND status = 'scheduled';--> statement-breakpoint
ALTER TABLE `flows` ADD `paused_at` integer;--> statement-breakpoint
ALTER TABLE `rules` ADD `paused_at` integer;