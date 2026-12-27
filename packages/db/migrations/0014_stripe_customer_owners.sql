CREATE TABLE `stripe_customer_owners` (
	`customer_hash` text PRIMARY KEY NOT NULL,
	`user_id` text
);
--> statement-breakpoint
CREATE INDEX `stripe_customer_owners_user_idx` ON `stripe_customer_owners` (`user_id`);--> statement-breakpoint
CREATE TABLE `stripe_pending_cancellations` (
	`subscription_id` text PRIMARY KEY NOT NULL,
	`event_id` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `stripe_pending_cancellations_event_idx` ON `stripe_pending_cancellations` (`event_id`);--> statement-breakpoint
CREATE INDEX `stripe_lifetime_purchases_customer_idx` ON `stripe_lifetime_purchases` (`customer_id`);--> statement-breakpoint
CREATE INDEX `stripe_subscriptions_customer_idx` ON `stripe_subscriptions` (`customer_id`);