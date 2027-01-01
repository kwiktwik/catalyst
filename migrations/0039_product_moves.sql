CREATE TABLE `product_moves` (
	`id` text PRIMARY KEY NOT NULL,
	`product_id` text NOT NULL,
	`to_account_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `product_moves_product` ON `product_moves` (`product_id`);--> statement-breakpoint
CREATE INDEX `product_moves_to` ON `product_moves` (`to_account_id`);