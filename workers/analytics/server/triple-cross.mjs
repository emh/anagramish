// Triple Cross stores UTC timestamps as SQLite CURRENT_TIMESTAMP text.
const shiftDay = (day, offset) => new Date(Date.parse(day) + offset * 86_400_000).toISOString().slice(0, 10);

// Keep starts and finishes independent: an archived puzzle may be started and
// finished on different dates, both later than its edition.
const events = ['daily', 'practice'].flatMap(mode => {
    const daily = mode === 'daily';
    const table = daily ? 'games' : 'practice_games';
    const identity = daily ? 'day AS edition,NULL AS puzzle_id' : 'NULL AS edition,puzzle_id';
    return ['started_at', 'completed_at'].map(column => {
        const finish = column === 'completed_at';
        return `SELECT date(${column}) AS activity_day, '${mode}' AS mode, size, ${identity},
            ${finish ? '0 AS starts,1 AS finishes,moves,hints,elapsed_ms' : '1 AS starts,0 AS finishes,NULL AS moves,NULL AS hints,NULL AS elapsed_ms'}
            FROM ${table} WHERE ${column} >= ?1 AND ${column} < ?2`;
    });
}).join(' UNION ALL ');

const visitorCounts = `SELECT date(visited_at) AS day, COUNT(*) AS visits, COUNT(DISTINCT visitor_id) AS visitors
    FROM visits WHERE visited_at >= ?1 AND visited_at < ?2 GROUP BY day`;

const activityCounts = `WITH rounds AS (${events}), counts AS (
    SELECT activity_day AS day,0 AS visits,0 AS visitors,starts,finishes,moves,hints,elapsed_ms
    FROM rounds
    UNION ALL SELECT day,visits,visitors,0,0,NULL,NULL,NULL FROM (${visitorCounts})
) SELECT day,SUM(visits) AS visits,SUM(visitors) AS visitors,SUM(starts) AS starts,SUM(finishes) AS finishes,
    AVG(moves) AS avg_moves,AVG(hints) AS avg_hints,AVG(elapsed_ms) AS avg_elapsed_ms
  FROM counts GROUP BY day ORDER BY day`;

export const quietDay = {visits: 0, visitors: 0, starts: 0, finishes: 0};

// Same public puzzle number as Triple Cross public/model.mjs, independent of
// catalog order. The Worker only returns the number to the report.
function puzzleNumber(bank) {
    let hash = 2166136261;
    for (const word of bank.sort()) {
        for (const letter of word) hash = Math.imul(hash ^ letter.charCodeAt(0), 16777619);
    }
    return 100000 + (hash >>> 0) % 900000;
}

const puzzleActivity = `WITH rounds AS (${events}), totals AS (
    SELECT mode,size,edition,puzzle_id,SUM(starts) AS starts,SUM(finishes) AS finishes,
        SUM(moves) AS moves,SUM(hints) AS hints,SUM(elapsed_ms) AS elapsed_ms
    FROM rounds GROUP BY mode,size,edition,puzzle_id
) SELECT t.mode,t.size,t.edition,t.starts,t.finishes,t.moves,t.hints,t.elapsed_ms,json_extract(p.board,'$.bank') AS bank
    FROM totals t LEFT JOIN daily_puzzles d ON d.day=t.edition AND d.size=t.size
    JOIN puzzles p ON p.id=COALESCE(t.puzzle_id,d.puzzle_id)
    ORDER BY t.mode,t.size,t.edition DESC,p.id`;

function averages(row) {
    const mean = key => row.finishes ? row[key] / row.finishes : null;
    return {avg_moves: mean('moves'), avg_hints: mean('hints'), avg_elapsed_ms: mean('elapsed_ms')};
}

const pageCounts = `SELECT page,COUNT(*) AS visits,COUNT(DISTINCT visitor_id) AS visitors FROM visits
    WHERE visited_at >= ?1 AND visited_at < ?2 GROUP BY page ORDER BY visits DESC,page`;
const sourceCounts = `SELECT COALESCE(referrer_host,'Direct / unknown') AS source,COUNT(*) AS visits,
    COUNT(DISTINCT visitor_id) AS visitors FROM visits WHERE visited_at >= ?1 AND visited_at < ?2
    GROUP BY source ORDER BY visits DESC,source LIMIT 50`;

function jsonObject(columns) {
    return 'json_object(' + columns.split(' ').map(key => `'${key}',${key}`).join(',') + ')';
}

function jsonRows(sql, columns) {
    return `(SELECT json_group_array(${jsonObject(columns)}) FROM (${sql}))`;
}

const summarySql = `(SELECT ${jsonObject('day visits visitors starts finishes avg_moves avg_hints avg_elapsed_ms')}
    FROM (${activityCounts}))`;
const detailsSql = `json_object('puzzles',${jsonRows(puzzleActivity, 'mode size edition bank starts finishes moves hints elapsed_ms')},
    'pages',${jsonRows(pageCounts, 'page visits visitors')},'sources',${jsonRows(sourceCounts, 'source visits visitors')})`;

// Both report sections use the same exclusive cutoff, even when the overview
// warmed the summary first. A finished UTC day has a permanent cutoff.
function cutoff(day, now) {
    const end = Date.parse(shiftDay(day, 1));
    return Math.min(end, Math.floor(now / 300_000) * 300_000);
}

// Timestamp indexes let an unchanged snapshot advance to the new cutoff with
// a handful of existence checks, even on a day with many earlier visits.
const activityChanged = [
    ['visits', 'visited_at'], ['games', 'started_at'], ['games', 'completed_at'],
    ['practice_games', 'started_at'], ['practice_games', 'completed_at']
].map(([table, column]) => `EXISTS (SELECT 1 FROM ${table} WHERE ${column} >= ?6 AND ${column} < ?2)`).join(' OR ');
const sqlTimestamp = time => new Date(time).toISOString().slice(0,19).replace('T',' ');

async function cachedDays(db, kind, days, now) {
    const lookup = db.prepare(`SELECT day,refreshed_at,payload FROM analytics_day_cache
        WHERE kind=? AND day BETWEEN ? AND ? ORDER BY day`).bind(kind, days[0], days.at(-1));
    let {results} = await lookup.all();
    const previous = new Map(results.map(row => [row.day, row.refreshed_at]));
    const missing = days.filter(day => !previous.has(day) || previous.get(day) < cutoff(day, now));
    if (missing.length) {
        // SQLite checks freshness again inside the write. If two requests miss
        // together, only the first evaluates the aggregate subqueries.
        const expression = kind === 'summary' ? summarySql : detailsSql;
        const refresh = db.prepare(`INSERT INTO analytics_day_cache(kind,day,refreshed_at,payload)
            SELECT ?3,?4,?5,CASE WHEN ?6 IS NULL OR ${activityChanged}
                THEN COALESCE(${expression},'null')
                ELSE (SELECT payload FROM analytics_day_cache WHERE kind=?3 AND day=?4) END
            WHERE NOT EXISTS (SELECT 1 FROM analytics_day_cache WHERE kind=?3 AND day=?4 AND refreshed_at>=?5)
            ON CONFLICT(kind,day) DO UPDATE SET refreshed_at=excluded.refreshed_at,payload=excluded.payload`);
        const writes = missing.map(day => {
            const through = cutoff(day, now);
            const since = previous.has(day) ? sqlTimestamp(previous.get(day)) : null;
            return refresh.bind(day+' 00:00:00', sqlTimestamp(through), kind, day, through, since);
        });
        const batch = await db.batch([...writes, lookup]);
        results = batch.at(-1).results;
    }
    return results.map(row => ({day: row.day, data: JSON.parse(row.payload)}));
}

async function summaries(db, first, last, now) {
    const days = [];
    for (let day = first; day <= last; day = shiftDay(day, 1)) days.push(day);
    const rows = await cachedDays(db, 'summary', days, now);
    return rows.map(({day, data}) => data ?? {day, ...quietDay, avg_moves: null, avg_hints: null, avg_elapsed_ms: null});
}

export async function tripleCounts(db, first, last = first, now = Date.now()) {
    const rows = await summaries(db, first, last, now);
    return new Map(rows.map(({day, visits, visitors, starts, finishes}) => [day, {visits, visitors, starts, finishes}]));
}

function puzzleResult(row) {
    return {
        mode: row.mode, size: row.size, edition: row.edition, number: puzzleNumber(JSON.parse(row.bank)),
        starts: row.starts, finishes: row.finishes, ...averages(row)
    };
}

export async function triplePeriodReport(db, day, days, now = Date.now()) {
    const from = shiftDay(day, 1 - days);
    const {results} = await db.prepare(puzzleActivity)
        .bind(from + ' 00:00:00', sqlTimestamp(cutoff(day, now))).all();
    return {day, from, days, puzzles: results.map(puzzleResult)};
}

export async function tripleReport(db, day, now = Date.now()) {
    const [history, [details]] = await Promise.all([
        summaries(db, shiftDay(day, -13), day, now),
        cachedDays(db, 'details', [day], now)
    ]);
    const daily = history.reverse();
    const {pages, sources} = details.data;
    const puzzles = details.data.puzzles.map(puzzleResult);
    return {day, summary: daily[0], daily, puzzles, pages, sources};
}
