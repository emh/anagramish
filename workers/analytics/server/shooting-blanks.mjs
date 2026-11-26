import {aggregateShootingDays, readShootingPart, reportWindow} from './shooting-daily.mjs';

const refreshInterval = 5 * 60_000;
const partsPerRefresh = 4;
const ownsLease = 'EXISTS (SELECT 1 FROM analytics_summary_state WHERE id = 1 AND lease_token = ?)';

export async function refreshShootingSummaries(db, now = Date.now()) {
    const token = crypto.randomUUID();
    const lease = await db.prepare(`UPDATE analytics_summary_state SET lease_token = ?, lease_until = ?
        WHERE id = 1 AND next_refresh <= ? AND lease_until <= ?
        AND (initial_ready = 0 OR EXISTS (SELECT 1 FROM analytics_dirty_parts)) RETURNING id`)
        .bind(token, now + 60_000, now, now).first();
    if (!lease) return;

    try {
        const {results: dirty} = await db.prepare(`SELECT kind, part, revision FROM analytics_dirty_parts
            ORDER BY kind, part LIMIT ?`).bind(partsPerRefresh).all();
        const rebuilt = await Promise.all(dirty.map(({kind, part}) => readShootingPart(db, kind, part)));
        const writes = [];
        for (const [index, {kind, part, revision}] of dirty.entries()) {
            writes.push(db.prepare(`DELETE FROM analytics_daily_summaries
                WHERE kind = ? AND part = ? AND ${ownsLease}`).bind(kind, part, token));
            for (const {day, piece, payload} of rebuilt[index]) {
                writes.push(db.prepare(`INSERT INTO analytics_daily_summaries(kind, part, day, piece, payload)
                    SELECT ?, ?, ?, ?, ? WHERE ${ownsLease}`).bind(kind, part, day, piece, payload, token));
            }
            // A write during the rebuild increments the revision. Its block stays queued.
            writes.push(db.prepare(`DELETE FROM analytics_dirty_parts
                WHERE kind = ? AND part = ? AND revision = ? AND ${ownsLease}`).bind(kind, part, revision, token));
        }
        const nextTick = (Math.floor(now / refreshInterval) + 1) * refreshInterval;
        writes.push(db.prepare(`UPDATE analytics_summary_state
            SET generation = generation + ?, refreshed_at = ?, lease_token = NULL, lease_until = 0,
                initial_ready = initial_ready OR NOT EXISTS (SELECT 1 FROM analytics_dirty_parts),
                next_refresh = CASE WHEN (initial_ready = 0 OR ? = 1)
                    AND EXISTS (SELECT 1 FROM analytics_dirty_parts) THEN 0 ELSE ? END
            WHERE id = 1 AND lease_token = ?`)
            .bind(dirty.length ? 1 : 0, now, Number(dirty.length === partsPerRefresh), nextTick, token));
        // Publish facts, queue acknowledgments and the new generation together.
        await db.batch(writes);
    } catch (error) {
        await db.prepare(`UPDATE analytics_summary_state SET lease_until = 0, lease_token = NULL
            WHERE id = 1 AND lease_token = ?`).bind(token).run();
        throw error;
    }
}

export async function shootingReport(db, days = 28, now = Date.now()) {
    const {day, dates} = reportWindow(days, now);
    const period = dates.length;
    // The normal refresh is one indexed lookup. Only compete for a build lease when work is due.
    const lookup = db.prepare(`SELECT s.initial_ready, c.payload,
            (s.next_refresh <= ? AND s.lease_until <= ?
                AND (s.initial_ready = 0 OR EXISTS (SELECT 1 FROM analytics_dirty_parts))) AS due
        FROM analytics_summary_state s
        LEFT JOIN analytics_report_cache c ON c.days = ? AND c.day = ?
            AND c.generation = s.generation AND c.expires_at > ?
        WHERE s.id = 1`).bind(now, now, period, day, now);
    let state = await lookup.first();
    if (state.due) {
        await refreshShootingSummaries(db, now);
        state = await lookup.first();
    }
    if (!state.initial_ready) return {pending: true, message: 'Preparing Shooting Blanks summaries…'};
    if (state.payload) return JSON.parse(state.payload);

    // Date filters use a single published snapshot, even if cron advances during aggregation.
    const [checkpoint, facts] = await db.batch([
        db.prepare('SELECT generation FROM analytics_summary_state WHERE id = 1'),
        db.prepare('SELECT day, payload FROM analytics_daily_summaries WHERE day BETWEEN ? AND ?')
            .bind(dates[0], day)
    ]);
    const generation = checkpoint.results[0].generation;
    const report = aggregateShootingDays(facts.results, period, now);
    const midnight = Date.parse(day + 'T00:00:00Z') + 86_400_000;
    await db.prepare(`INSERT INTO analytics_report_cache(days, day, generation, expires_at, payload)
        SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM analytics_summary_state WHERE id = 1 AND generation = ?)
        ON CONFLICT (days) DO UPDATE SET day = excluded.day, generation = excluded.generation,
            expires_at = excluded.expires_at, payload = excluded.payload
        WHERE excluded.day >= analytics_report_cache.day`)
        .bind(period, day, generation, midnight, JSON.stringify(report), generation).run();
    return report;
}

export async function shootingOverview(db, now = Date.now()) {
    const today = await shootingReport(db, 1, now);
    return today.pending ? today : {day: today.day, ...today.summary};
}

const commentsQuery = continuation => `
    SELECT f.id, f.created_at, p.phrase, CASE
        WHEN g.slot = 'daily' THEN 'daily' WHEN g.slot IS NOT NULL THEN 'practice' END AS mode,
        f.heard_before, f.comment
    FROM feedback f LEFT JOIN games g ON g.id = f.game_id LEFT JOIN puzzles p ON p.id = g.puzzle_id
    WHERE f.created_at >= ?1 AND f.created_at < ?2 AND f.comment <> ''
        ${continuation ? 'AND (f.created_at, f.id) < (?3, ?4)' : ''}
    ORDER BY f.created_at DESC, f.id DESC LIMIT 31`;

export async function shootingFeedback(db, days = 28, now = Date.now(), cursor = null) {
    const {day, dates, bounds} = reportWindow(days, now);
    let after = [];
    if (cursor !== null) {
        const invalid = {error: 'Invalid cursor', status: 400};
        if (typeof cursor !== 'string' || cursor.length > 256) return invalid;
        try { after = JSON.parse(cursor); } catch { return invalid; }
        if (!Array.isArray(after) || after.length !== 2) return invalid;
        const [at, id] = after;
        if (typeof at !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(at) ||
            at < bounds[0] || at >= bounds[1] || typeof id !== 'string' || !id.length || id.length > 160) return invalid;
    }
    const {results} = await db.prepare(commentsQuery(after.length > 0)).bind(...bounds, ...after).all();
    const page = results.slice(0, 30);
    const last = page.at(-1);
    return {
        day, from: dates[0], items: page.map(({id, ...item}) => item),
        next_cursor: results.length > page.length ? JSON.stringify([last.created_at, last.id]) : null
    };
}
