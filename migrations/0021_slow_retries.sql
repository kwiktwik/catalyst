ALTER TABLE `deliveries` ADD `retry_hours` text;--> statement-breakpoint
ALTER TABLE `deliveries` ADD `first_tried_at` integer;--> statement-breakpoint
ALTER TABLE `deliveries` ADD `not_now` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `rules` ADD `retry_hours` text;