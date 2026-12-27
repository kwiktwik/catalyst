CREATE TABLE `address_suppressions` (
	`product_id` text NOT NULL,
	`medium` text NOT NULL,
	`address` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`product_id`, `medium`, `address`)
);
