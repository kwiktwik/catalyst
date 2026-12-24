ALTER TABLE `flows` ADD `request_id` text;--> statement-breakpoint
CREATE UNIQUE INDEX `flows_product_request` ON `flows` (`product_id`,`request_id`) WHERE request_id IS NOT NULL;