CREATE TABLE `message_event_urls` (
	`product_id` text PRIMARY KEY NOT NULL,
	`url` text NOT NULL,
	`secret` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`last_ok_at` integer,
	`last_error` text
);
--> statement-breakpoint
CREATE TABLE `message_events` (
	`id` text PRIMARY KEY NOT NULL,
	`product_id` text NOT NULL,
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
	`attempts` integer DEFAULT 0 NOT NULL,
	`due_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `message_events_product_due` ON `message_events` (`product_id`,`due_at`);--> statement-breakpoint
CREATE INDEX `message_events_product_user` ON `message_events` (`product_id`,`user_id`);--> statement-breakpoint
CREATE TRIGGER `deliveries_message_events` AFTER UPDATE OF `status`, `delivered_at`, `read_at` ON `deliveries`
WHEN EXISTS (SELECT 1 FROM `message_event_urls` WHERE `product_id` = NEW.`product_id`)
BEGIN
  INSERT INTO `message_events` (`id`, `product_id`, `type`, `at`, `delivery_id`, `rule_id`, `rule_name`, `flow_step_id`, `event_id`, `user_id`, `provider_message_id`, `reason`, `due_at`)
  SELECT 'mev_' || lower(hex(randomblob(16))), NEW.`product_id`, t.`type`, t.`at`, NEW.`id`, NEW.`rule_id`,
    coalesce((SELECT `name` FROM `flows` WHERE `id` = NEW.`rule_id`), (SELECT `name` FROM `rules` WHERE `id` = NEW.`rule_id`)),
    NEW.`flow_step_id`, NEW.`event_id`, NEW.`user_id`, NEW.`provider_message_id`, NEW.`reason`, NEW.`updated_at`
  FROM (
    SELECT NEW.`status` AS `type`, NEW.`updated_at` AS `at`
      WHERE NEW.`status` IN ('sent', 'failed', 'skipped') AND NEW.`status` <> OLD.`status` AND NEW.`reason` IS NOT 'converted_to_flow'
    UNION ALL
    SELECT 'delivered', NEW.`delivered_at` WHERE NEW.`delivered_at` IS NOT NULL AND OLD.`delivered_at` IS NULL
    UNION ALL
    SELECT 'read', NEW.`read_at` WHERE NEW.`read_at` IS NOT NULL AND OLD.`read_at` IS NULL
  ) t;
END;
