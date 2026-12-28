CREATE TABLE `provider_resumes` (
	`product_id` text NOT NULL,
	`medium` text NOT NULL,
	`user_id` text NOT NULL,
	`at` integer NOT NULL,
	PRIMARY KEY(`product_id`, `medium`, `user_id`)
);
--> statement-breakpoint
CREATE INDEX `provider_resumes_at` ON `provider_resumes` (`at`);