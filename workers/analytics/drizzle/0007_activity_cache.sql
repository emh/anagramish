CREATE TABLE `analytics_activity_cache` (
	`key` text PRIMARY KEY NOT NULL,
	`generation` text,
	`payload` text,
	`expires_at` integer DEFAULT 0 NOT NULL,
	`lease_token` text,
	`lease_until` integer DEFAULT 0 NOT NULL
);
