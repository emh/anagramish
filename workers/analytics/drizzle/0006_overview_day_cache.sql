CREATE TABLE `analytics_overview_day_cache` (
	`environment` text NOT NULL,
	`day` text NOT NULL,
	`as_of` text NOT NULL,
	`payload` text NOT NULL,
	PRIMARY KEY(`environment`, `day`)
);
