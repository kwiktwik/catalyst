CREATE TABLE `channel_tries` (
	`product_id` text NOT NULL,
	`channel_id` text NOT NULL,
	`span` integer NOT NULL,
	`start` integer NOT NULL,
	`tries` integer NOT NULL,
	PRIMARY KEY(`product_id`, `channel_id`, `span`, `start`)
);
--> statement-breakpoint
ALTER TABLE `channels` ADD `pace_per_minute` integer;--> statement-breakpoint
ALTER TABLE `channels` ADD `pace_per_day` integer;--> statement-breakpoint
CREATE INDEX `channels_paced` ON `channels` (`id`) WHERE pace_per_minute IS NOT NULL OR pace_per_day IS NOT NULL;--> statement-breakpoint
ALTER TABLE `deliveries` ADD `paced_on` text;--> statement-breakpoint
ALTER TABLE `deliveries` ADD `paced_from` integer;--> statement-breakpoint
ALTER TABLE `deliveries` ADD `paced_since` integer;--> statement-breakpoint
ALTER TABLE `deliveries` ADD `paced_ms` integer;--> statement-breakpoint
CREATE INDEX `deliveries_paced` ON `deliveries` (`paced_on`,`status`,`transactional`,`paced_from`) WHERE paced_on IS NOT NULL AND status IN ('scheduled', 'queued');--> statement-breakpoint
CREATE INDEX `deliveries_paced_since` ON `deliveries` (`paced_since`) WHERE paced_on IS NOT NULL AND status IN ('scheduled', 'queued');