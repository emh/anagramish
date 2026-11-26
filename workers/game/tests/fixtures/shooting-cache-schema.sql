-- Cache contract deployed by emh/shootingblanks, server/schema.sql.
CREATE TABLE IF NOT EXISTS analytics_dirty_parts (
    kind TEXT NOT NULL,
    part INTEGER NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (kind, part)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS analytics_daily_summaries (
    kind TEXT NOT NULL,
    part INTEGER NOT NULL,
    day TEXT NOT NULL,
    piece INTEGER NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (kind, part, day, piece)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS analytics_summaries_day ON analytics_daily_summaries(day);
CREATE TABLE IF NOT EXISTS analytics_summary_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    generation INTEGER NOT NULL DEFAULT 0,
    initial_ready INTEGER NOT NULL DEFAULT 0,
    refreshed_at INTEGER NOT NULL DEFAULT 0,
    next_refresh INTEGER NOT NULL DEFAULT 0,
    lease_token TEXT,
    lease_until INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS analytics_report_cache (
    days INTEGER PRIMARY KEY,
    day TEXT NOT NULL,
    generation INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    payload TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS analytics_visit_insert AFTER INSERT ON visits
BEGIN
    INSERT INTO analytics_dirty_parts(kind, part) VALUES ('visits', (NEW.rowid - 1) / 500)
    ON CONFLICT(kind, part) DO UPDATE SET revision = revision + 1;
END;
-- Tags may arrive after the original visit. Rebuild that visit's own block.
CREATE TRIGGER IF NOT EXISTS analytics_attribution_insert AFTER INSERT ON visit_attribution
BEGIN
    INSERT INTO analytics_dirty_parts(kind, part)
    SELECT 'visits', (rowid - 1) / 500 FROM visits WHERE player_id = NEW.player_id AND id = NEW.visit_id
    ON CONFLICT(kind, part) DO UPDATE SET revision = revision + 1;
END;
CREATE TRIGGER IF NOT EXISTS analytics_attribution_change AFTER UPDATE OF source, medium, campaign ON visit_attribution
WHEN OLD.source IS NOT NEW.source OR OLD.medium IS NOT NEW.medium OR OLD.campaign IS NOT NEW.campaign
BEGIN
    INSERT INTO analytics_dirty_parts(kind, part)
    SELECT 'visits', (rowid - 1) / 500 FROM visits WHERE player_id = NEW.player_id AND id = NEW.visit_id
    ON CONFLICT(kind, part) DO UPDATE SET revision = revision + 1;
END;
CREATE TRIGGER IF NOT EXISTS analytics_game_insert AFTER INSERT ON games
BEGIN
    INSERT INTO analytics_dirty_parts(kind, part) VALUES ('games', (NEW.rowid - 1) / 500)
    ON CONFLICT(kind, part) DO UPDATE SET revision = revision + 1;
END;
-- Intermediate reveals and unsuccessful guesses leave all the fields below
-- unchanged. The guess itself is tracked by the trigger on attempts.
CREATE TRIGGER IF NOT EXISTS analytics_game_result AFTER UPDATE OF started_at, finished_at, score, status ON games
WHEN OLD.started_at IS NOT NEW.started_at OR OLD.finished_at IS NOT NEW.finished_at
    OR OLD.score IS NOT NEW.score OR OLD.status IS NOT NEW.status
BEGIN
    INSERT INTO analytics_dirty_parts(kind, part) VALUES ('games', (NEW.rowid - 1) / 500)
    ON CONFLICT(kind, part) DO UPDATE SET revision = revision + 1;
END;
CREATE TRIGGER IF NOT EXISTS analytics_attempt_insert AFTER INSERT ON attempts
BEGIN
    INSERT INTO analytics_dirty_parts(kind, part) VALUES ('attempts', (NEW.rowid - 1) / 500)
    ON CONFLICT(kind, part) DO UPDATE SET revision = revision + 1;
END;
CREATE TRIGGER IF NOT EXISTS analytics_feedback_insert AFTER INSERT ON feedback
BEGIN
    INSERT INTO analytics_dirty_parts(kind, part) VALUES ('feedback', (NEW.rowid - 1) / 500)
    ON CONFLICT(kind, part) DO UPDATE SET revision = revision + 1;
END;

-- Register existing blocks once. MAX(rowid) seeks to the end of each source.
-- Reapplying this schema leaves published summaries and the queue intact.
CREATE TRIGGER IF NOT EXISTS analytics_initialize AFTER INSERT ON analytics_summary_state
BEGIN
    INSERT INTO analytics_dirty_parts(kind, part)
    WITH RECURSIVE last_parts(kind, last_part) AS (
        SELECT 'visits', (MAX(rowid) - 1) / 500 FROM visits
        UNION ALL SELECT 'games', (MAX(rowid) - 1) / 500 FROM games
        UNION ALL SELECT 'attempts', (MAX(rowid) - 1) / 500 FROM attempts
        UNION ALL SELECT 'feedback', (MAX(rowid) - 1) / 500 FROM feedback
    ), parts(kind, part, last_part) AS (
        SELECT kind, 0, last_part FROM last_parts WHERE last_part >= 0
        UNION ALL SELECT kind, part + 1, last_part FROM parts WHERE part < last_part
    )
    SELECT kind, part FROM parts WHERE true
    ON CONFLICT(kind, part) DO NOTHING;
END;
INSERT OR IGNORE INTO analytics_summary_state (id) VALUES (1);
