CREATE TABLE `event_names` (
	`product_id` text NOT NULL,
	`name` text NOT NULL,
	`first_seen_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	PRIMARY KEY(`product_id`, `name`),
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `events` (
	`product_id` text NOT NULL,
	`event_id` text NOT NULL,
	`name` text NOT NULL,
	`user_id` text NOT NULL,
	`occurred_at` integer NOT NULL,
	`received_at` integer NOT NULL,
	`properties` text NOT NULL,
	PRIMARY KEY(`product_id`, `event_id`),
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `events_product_received` ON `events` (`product_id`,`received_at`);--> statement-breakpoint
CREATE INDEX `events_product_user_name_occurred` ON `events` (`product_id`,`user_id`,`name`,`occurred_at`);--> statement-breakpoint
CREATE TABLE `profiles` (
	`product_id` text NOT NULL,
	`user_id` text NOT NULL,
	`traits` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`product_id`, `user_id`),
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE no action
);
