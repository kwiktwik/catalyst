ALTER TABLE `address_suppressions` ADD `reach` text;--> statement-breakpoint
ALTER TABLE `deliveries` ADD `transactional` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX `deliveries_transactional_due` ON `deliveries` (`due_at`) WHERE transactional = 1 AND status = 'scheduled';--> statement-breakpoint
ALTER TABLE `flow_runs` ADD `transactional` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX `flow_runs_transactional_due` ON `flow_runs` (`due_at`) WHERE transactional = 1 AND status = 'active';--> statement-breakpoint
ALTER TABLE `message_events` ADD `transactional` integer;--> statement-breakpoint
ALTER TABLE `rules` ADD `transactional` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `suppressions` ADD `reach` text;--> statement-breakpoint
-- The trigger of 0023, which now also notes the kind of the message.
DROP TRIGGER `deliveries_message_events`;--> statement-breakpoint
CREATE TRIGGER `deliveries_message_events` AFTER UPDATE OF `status`, `delivered_at`, `read_at` ON `deliveries`
WHEN EXISTS (SELECT 1 FROM `message_event_urls` WHERE `product_id` = NEW.`product_id`)
BEGIN
  INSERT INTO `message_events` (`id`, `product_id`, `type`, `at`, `delivery_id`, `rule_id`, `rule_name`, `flow_step_id`, `event_id`, `user_id`, `provider_message_id`, `reason`, `transactional`, `due_at`)
  SELECT 'mev_' || lower(hex(randomblob(16))), NEW.`product_id`, t.`type`, t.`at`, NEW.`id`, NEW.`rule_id`,
    coalesce((SELECT `name` FROM `flows` WHERE `id` = NEW.`rule_id`), (SELECT `name` FROM `rules` WHERE `id` = NEW.`rule_id`)),
    NEW.`flow_step_id`, NEW.`event_id`, NEW.`user_id`, NEW.`provider_message_id`, NEW.`reason`, NEW.`transactional`, NEW.`updated_at`
  FROM (
    SELECT NEW.`status` AS `type`, NEW.`updated_at` AS `at`
      WHERE NEW.`status` IN ('sent', 'failed', 'skipped') AND NEW.`status` <> OLD.`status` AND NEW.`reason` IS NOT 'converted_to_flow'
    UNION ALL
    SELECT 'delivered', NEW.`delivered_at` WHERE NEW.`delivered_at` IS NOT NULL AND OLD.`delivered_at` IS NULL
    UNION ALL
    SELECT 'read', NEW.`read_at` WHERE NEW.`read_at` IS NOT NULL AND OLD.`read_at` IS NULL
  ) t;
END;
