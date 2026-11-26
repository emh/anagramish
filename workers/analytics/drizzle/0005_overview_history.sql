CREATE TABLE `analytics_history_cache` (
	`environment` text PRIMARY KEY NOT NULL,
	`through` text,
	`payload` text,
	`lease_token` text,
	`lease_until` integer DEFAULT 0 NOT NULL
);
