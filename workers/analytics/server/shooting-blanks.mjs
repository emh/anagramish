const dayMs = 86_400_000;
const dayOf = time => new Date(time).toISOString().slice(0, 10);

function reportWindow(days, now) {
    const length = [1, 7, 28, 90].includes(Number(days)) ? Number(days) : 28;
    const day = dayOf(now);
    const midnight = Date.parse(day + 'T00:00:00Z');
    const dates = Array.from({length}, (_, i) => dayOf(midnight - (length - i - 1) * dayMs));
    return {day, dates, bounds: [dates[0] + ' 00:00:00', dayOf(midnight + dayMs) + ' 00:00:00']};
}

// Each event uses its own timestamp. An archived puzzle or a game finished
// after midnight belongs to the UTC day the player actually took that action.
const range = column => `${column} >= ?1 AND ${column} < ?2`;
const games = `
    SELECT started_at, slot, puzzle_id, 'start', NULL, NULL, NULL, NULL
    FROM games WHERE ${range('started_at')}
    UNION ALL
    SELECT a.attempted_at, g.slot, g.puzzle_id, 'guess', NULL, NULL, NULL, NULL
    FROM attempts a JOIN games g ON g.id = a.game_id WHERE ${range('a.attempted_at')}
    UNION ALL
    SELECT finished_at, slot, puzzle_id, status, score,
        unixepoch(finished_at) - unixepoch(started_at), NULL, NULL
    FROM games WHERE ${range('finished_at')} AND status IN ('solved', 'revealed')`;
const feedback = `
    SELECT f.created_at, g.slot, g.puzzle_id, 'feedback', NULL, NULL, f.heard_before, NULL
    FROM feedback f LEFT JOIN games g ON g.id = f.game_id WHERE ${range('f.created_at')}`;
const visits = `
    SELECT visited_at, NULL, NULL, 'visit', NULL, NULL, NULL, player_id
    FROM visits WHERE ${range('visited_at')}`;
const activity = (...queries) => `
    WITH activity(at, slot, puzzle_id, kind, score, seconds, heard_before, visitor) AS (
        ${queries.join(' UNION ALL ')}
    )`;

const gameMetrics = `
    COUNT(*) FILTER (WHERE kind = 'start') AS starts,
    COUNT(*) FILTER (WHERE kind = 'guess') AS attempts,
    COUNT(*) FILTER (WHERE kind IN ('solved', 'revealed')) AS finishes,
    COUNT(*) FILTER (WHERE kind = 'solved') AS solved,
    COUNT(*) FILTER (WHERE kind = 'revealed') AS revealed,
    ROUND(AVG(score), 1) AS avg_score,
    ROUND(AVG(seconds)) AS avg_seconds`;
const familiarity = `
    COUNT(*) FILTER (WHERE heard_before = 'yes') AS heard_yes,
    COUNT(*) FILTER (WHERE heard_before = 'no') AS heard_no`;
const allMetrics = `${gameMetrics}, ${familiarity},
    COUNT(*) FILTER (WHERE kind = 'feedback') AS feedback,
    COUNT(visitor) AS visits, COUNT(DISTINCT visitor) AS visitors`;
const allActivity = activity(games, feedback, visits);
const summaryQuery = `${allActivity} SELECT ${allMetrics} FROM activity`;
const dailyQuery = `${allActivity} SELECT substr(at, 1, 10) AS day, ${allMetrics}
    FROM activity GROUP BY day`;
const modeQuery = `${activity(games)}
    SELECT CASE WHEN slot = 'daily' THEN 'daily' ELSE 'practice' END AS mode, ${gameMetrics}
    FROM activity GROUP BY mode`;
const sourcesQuery = `
    SELECT COALESCE(NULLIF(a.source, ''), NULLIF(v.referrer_host, ''), 'Direct / unknown') AS source,
        COALESCE(a.medium, '') AS medium, COALESCE(a.campaign, '') AS campaign,
        COUNT(*) AS visits, COUNT(DISTINCT v.player_id) AS visitors
    FROM visits v LEFT JOIN visit_attribution a ON a.player_id = v.player_id AND a.visit_id = v.id
    WHERE ${range('v.visited_at')}
    GROUP BY 1, 2, 3 ORDER BY visits DESC, source, medium, campaign LIMIT 50`;
const phrasesQuery = `${activity(games, feedback)}
    SELECT p.phrase, ${gameMetrics}, ${familiarity}
    FROM activity JOIN puzzles p ON p.id = activity.puzzle_id
    GROUP BY p.id ORDER BY starts DESC, finishes DESC, attempts DESC, p.phrase LIMIT 50`;
const commentsQuery = continuation => `
    SELECT f.id, f.created_at, p.phrase, CASE
        WHEN g.slot = 'daily' THEN 'daily' WHEN g.slot IS NOT NULL THEN 'practice' END AS mode,
        f.heard_before, f.comment
    FROM feedback f LEFT JOIN games g ON g.id = f.game_id LEFT JOIN puzzles p ON p.id = g.puzzle_id
    WHERE ${range('f.created_at')} AND f.comment <> ''
        ${continuation ? 'AND (f.created_at, f.id) < (?3, ?4)' : ''}
    ORDER BY f.created_at DESC, f.id DESC LIMIT 31`;

const emptyGame = {starts: 0, attempts: 0, finishes: 0, solved: 0, revealed: 0, avg_score: null, avg_seconds: null};
const emptyDay = {...emptyGame, heard_yes: 0, heard_no: 0, feedback: 0, visits: 0, visitors: 0};

export async function shootingOverview(db, now = Date.now()) {
    const {day, bounds} = reportWindow(1, now);
    const summary = await db.prepare(summaryQuery).bind(...bounds).first();
    return {day, ...summary};
}

export async function shootingReport(db, days = 28, now = Date.now()) {
    const {day, dates, bounds} = reportWindow(days, now);
    // One D1 batch keeps the totals and breakdowns on the same snapshot.
    const queries = [summaryQuery, dailyQuery, modeQuery, sourcesQuery, phrasesQuery];
    const responses = await db.batch(queries.map(sql => db.prepare(sql).bind(...bounds)));
    const [totals, activityDays, activityModes, sources, phrases] = responses.map(r => r.results);
    const byDay = new Map(activityDays.map(row => [row.day, row]));
    const byMode = new Map(activityModes.map(row => [row.mode, row]));
    return {
        day, from: dates[0], days: dates.length, summary: totals[0],
        daily: dates.map(day => byDay.get(day) ?? {day, ...emptyDay}),
        modes: ['daily', 'practice'].map(mode => byMode.get(mode) ?? {mode, ...emptyGame}),
        sources, phrases
    };
}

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
