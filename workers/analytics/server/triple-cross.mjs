// Triple Cross stores UTC timestamps as SQLite CURRENT_TIMESTAMP text.
const shiftDay = (day, offset) => new Date(Date.parse(day) + offset * 86_400_000).toISOString().slice(0, 10);
const bounds = (first, last) => [first + ' 00:00:00', shiftDay(last, 1) + ' 00:00:00'];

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

export async function tripleCounts(db, first, last = first) {
    const {results} = await db.prepare(activityCounts).bind(...bounds(first, last)).all();
    return new Map(results.map(({day, visits, visitors, starts, finishes}) => [day, {visits, visitors, starts, finishes}]));
}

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

export async function tripleReport(db, day) {
    const query = sql => db.prepare(sql).bind(...bounds(day, day));
    const dates = Array.from({length: 14}, (_, i) => shiftDay(day, -i));
    const [history, activity, pages, sources] = await db.batch([
        db.prepare(activityCounts).bind(...bounds(dates.at(-1), day)), query(puzzleActivity),
        query(`SELECT page,COUNT(*) AS visits,COUNT(DISTINCT visitor_id) AS visitors FROM visits
            WHERE visited_at >= ?1 AND visited_at < ?2 GROUP BY page ORDER BY visits DESC,page`),
        query(`SELECT COALESCE(referrer_host,'Direct / unknown') AS source,COUNT(*) AS visits,
            COUNT(DISTINCT visitor_id) AS visitors FROM visits WHERE visited_at >= ?1 AND visited_at < ?2
            GROUP BY source ORDER BY visits DESC,source LIMIT 50`)
    ]);
    const byDay = new Map(history.results.map(row => [row.day, row]));
    const daily = dates.map(day => byDay.get(day) ?? {day, ...quietDay, avg_moves: null, avg_hints: null, avg_elapsed_ms: null});
    const puzzles = activity.results.map(row => {
        return {mode: row.mode, size: row.size, edition: row.edition, number: puzzleNumber(JSON.parse(row.bank)),
            starts: row.starts, finishes: row.finishes, ...averages(row)};
    });
    return {day, summary: daily[0], daily, puzzles, pages: pages.results, sources: sources.results};
}
