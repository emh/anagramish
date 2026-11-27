const dayMs = 86_400_000;
const dayOf = time => new Date(time).toISOString().slice(0, 10);
export const overviewEnvironment = env => env.AUTH_MODE === 'sites' ? 'preview' : 'production';

// Count visitors and finished sessions across summary parts. Counting each
// part separately would count a browser visiting twice on one day twice.
export const anagramishCounts = `
    WITH facts AS MATERIALIZED (
        SELECT fact.value ->> '$.day' AS day, fact.value AS data
        FROM analytics_daily_summaries AS part, json_each(part.payload) AS fact
        WHERE part.environment = ? AND fact.value ->> '$.day' BETWEEN ? AND ?
    ), counts AS (
        SELECT day, COUNT(DISTINCT visitor.value) AS visitors, 0 AS starts, 0 AS finishes
        FROM facts, json_each(data, '$.visitors') AS visitor GROUP BY day
        UNION ALL
        SELECT day, 0, SUM(activity.value ->> '$.starts'), 0
        FROM facts, json_each(data, '$.start_activity') AS activity
        WHERE activity.value ->> '$.mode' IN ('daily', 'practice') GROUP BY day
        UNION ALL
        SELECT day, 0, 0, COUNT(DISTINCT completion.value ->> '$.session')
        FROM facts, json_each(data, '$.completions') AS completion GROUP BY day
    )
    SELECT day, SUM(visitors) AS visitors, SUM(starts) AS starts, SUM(finishes) AS finishes
    FROM counts GROUP BY day`;

export const shootingCounts = `
    WITH facts AS MATERIALIZED (
        SELECT day, kind, payload FROM analytics_daily_summaries INDEXED BY analytics_summaries_day
        WHERE day BETWEEN ? AND ? AND kind IN ('visits', 'games')
    ), counts AS (
        SELECT day, COUNT(DISTINCT player.value) AS visitors, 0 AS starts, 0 AS finishes
        FROM facts, json_each(payload, '$.sources') AS source, json_each(source.value, '$.players') AS player
        WHERE kind = 'visits' GROUP BY day
        UNION ALL
        SELECT day, 0, SUM(game.value ->> '$.starts'),
            SUM((game.value ->> '$.solved') + (game.value ->> '$.revealed'))
        FROM facts, json_each(payload, '$.games') AS game WHERE kind = 'games' GROUP BY day
    )
    SELECT day, SUM(visitors) AS visitors, SUM(starts) AS starts, SUM(finishes) AS finishes
    FROM counts GROUP BY day`;

// A quiet game can be current with a checkpoint from a previous day. A completed
// refresh since midnight also covers the previous day while new activity arrives.
export async function anagramishReady(db, environment, midnight) {
    const state = await db.prepare(`SELECT refreshed_at > 0 AND (cursor >= latest_rowid OR refreshed_at >= ?) AS ready
        FROM analytics_summary_state WHERE environment = ?`).bind(midnight, environment).first();
    if (!state) throw new Error('Missing Anagramish summary checkpoint');
    return Boolean(state.ready);
}

export async function shootingReady(db, midnight, includeFeedback = false) {
    const kinds = includeFeedback ? "'visits', 'games', 'feedback'" : "'visits', 'games'";
    const state = await db.prepare(`SELECT initial_ready AND (
            (refreshed_at >= ? AND next_refresh > 0)
            OR NOT EXISTS (SELECT 1 FROM analytics_dirty_parts WHERE kind IN (${kinds}))
        ) AS ready FROM analytics_summary_state WHERE id = 1`).bind(midnight).first();
    if (!state) throw new Error('Missing Shooting Blanks summary checkpoint');
    return Boolean(state.ready);
}

function metricsByDay(rows) {
    return new Map(rows.map(({day, visitors, starts, finishes}) => [day, {visitors, starts, finishes}]));
}

export async function dailyHistory(env, now = Date.now()) {
    const environment = overviewEnvironment(env);
    const midnight = Math.floor(now / dayMs) * dayMs;
    const dates = Array.from({length: 14}, (_, i) => dayOf(midnight - (14 - i) * dayMs));
    const through = dates.at(-1);
    const db = env.DB;
    const lookup = db.prepare('SELECT payload FROM analytics_history_cache WHERE environment = ? AND through = ?')
        .bind(environment, through);
    const cached = await lookup.first();
    if (cached) return JSON.parse(cached.payload);
    if (!env.SHOOTING_DB) throw new Error('Shooting Blanks data is unavailable');

    const token = crypto.randomUUID();
    const lease = await db.prepare(`INSERT INTO analytics_history_cache(environment, lease_token, lease_until)
        VALUES (?, ?, ?) ON CONFLICT(environment) DO UPDATE SET
            lease_token = excluded.lease_token, lease_until = excluded.lease_until
        WHERE lease_until <= ? AND (through IS NULL OR through < ?) RETURNING environment`)
        .bind(environment, token, now + 60_000, now, through).first();
    if (!lease) {
        // A competing request may have just published while we were claiming.
        const published = await lookup.first();
        return published ? JSON.parse(published.payload) : {pending: true};
    }

    let published = false;
    try {
        const [anagramishReadyNow, shootingReadyNow] = await Promise.all([
            anagramishReady(db, environment, midnight), shootingReady(env.SHOOTING_DB, midnight)
        ]);
        if (!anagramishReadyNow || !shootingReadyNow) return {pending: true};
        const [anagramishRows, shootingRows] = await Promise.all([
            db.prepare(anagramishCounts).bind(environment, dates[0], through).all(),
            env.SHOOTING_DB.prepare(shootingCounts).bind(dates[0], through).all()
        ]);
        const anagramish = metricsByDay(anagramishRows.results);
        const shooting = metricsByDay(shootingRows.results);
        const zero = {visitors: 0, starts: 0, finishes: 0};
        const days = dates.map(day => ({
            day, anagramish: anagramish.get(day) ?? zero, shootingblanks: shooting.get(day) ?? zero
        }));
        const snapshot = {environment, through, days};
        const saved = await db.prepare(`UPDATE analytics_history_cache SET through = ?, payload = ?,
            lease_token = NULL, lease_until = 0 WHERE environment = ? AND lease_token = ? RETURNING environment`)
            .bind(through, JSON.stringify(snapshot), environment, token).first();
        published = !!saved;
        return published ? snapshot : {pending: true};
    } finally {
        if (!published) await db.prepare(`UPDATE analytics_history_cache SET lease_token = NULL, lease_until = 0
            WHERE environment = ? AND lease_token = ?`).bind(environment, token).run();
    }
}
