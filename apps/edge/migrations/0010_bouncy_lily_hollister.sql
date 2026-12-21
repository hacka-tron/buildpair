CREATE TABLE `offers` (
	`user_id` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `offers_user_idx` ON `offers` (`user_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `offers_created_idx` ON `offers` (`created_at`);--> statement-breakpoint
CREATE INDEX `listings_owner_idx` ON `listings` (`owner_id`);--> statement-breakpoint
CREATE INDEX `past_memberships_user_idx` ON `past_memberships` (`user_id`);