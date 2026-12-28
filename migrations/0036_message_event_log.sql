CREATE TABLE `message_event_log` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`product_id` text NOT NULL,
	`stored_at` integer NOT NULL,
	`id` text NOT NULL,
	`type` text NOT NULL,
	`at` integer NOT NULL,
	`delivery_id` text NOT NULL,
	`rule_id` text NOT NULL,
	`rule_name` text,
	`flow_step_id` text,
	`event_id` text NOT NULL,
	`user_id` text NOT NULL,
	`provider_message_id` text,
	`reason` text,
	`body` text,
	`transactional` integer
);
--> statement-breakpoint
CREATE INDEX `message_event_log_product_stored` ON `message_event_log` (`product_id`,`stored_at`);--> statement-breakpoint
CREATE INDEX `message_event_log_product_user` ON `message_event_log` (`product_id`,`user_id`);--> statement-breakpoint
CREATE INDEX `message_event_log_product_body` ON `message_event_log` (`product_id`) WHERE body IS NOT NULL;--> statement-breakpoint
CREATE INDEX `message_event_log_stored` ON `message_event_log` (`stored_at`);--> statement-breakpoint
-- Keeps a copy of every message event as it is stored. The time never goes back
-- within a product, so the order of the time is the order of the numbers.
CREATE TRIGGER `message_events_log` AFTER INSERT ON `message_events`
BEGIN
  INSERT INTO `message_event_log` (`product_id`, `stored_at`, `id`, `type`, `at`, `delivery_id`, `rule_id`, `rule_name`, `flow_step_id`, `event_id`, `user_id`, `provider_message_id`, `reason`, `body`, `transactional`)
  VALUES (NEW.`product_id`,
    max(CAST(unixepoch('subsec') * 1000 AS INTEGER), coalesce((SELECT max(`stored_at`) FROM `message_event_log` WHERE `product_id` = NEW.`product_id`), 0)),
    NEW.`id`, NEW.`type`, NEW.`at`, NEW.`delivery_id`, NEW.`rule_id`, NEW.`rule_name`, NEW.`flow_step_id`, NEW.`event_id`, NEW.`user_id`, NEW.`provider_message_id`, NEW.`reason`, NEW.`body`, NEW.`transactional`);
END;
