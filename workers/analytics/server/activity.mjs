import {cachedActivity, ActivityCacheBusy} from './activity-cache.mjs';
import {overviewEnvironment} from './history.mjs';

const dayMs = 86_400_000;
const sourceWindowMinutes = 30;
const dayAt = time => new Date(time).toISOString().slice(0, 10);
const addDays = (day, count) => dayAt(Date.parse(day) + count * dayMs);
const dayStart = day => day + ' 00:00:00';
const emptyDay = {visitors: 0, visits: 0, starts: 0, finishes: 0, players: 0};
const roundCounts = (table, player, finish, success = '') => `
    SELECT date(started_at) AS day, ${player} AS player, 'start' AS kind
    FROM ${table} WHERE started_at >= ?1 AND started_at < ?2
    UNION ALL
    SELECT date(${finish}), ${player}, 'finish'
    FROM ${table} WHERE ${finish} >= ?1 AND ${finish} < ?2 ${success}`;

const anagramish = {
    internalHosts: ['anagramish.com', 'www.anagramish.com'],
    visits: `SELECT day, player, source, referrer, country, region, occurred_at AS at_ms, rowid AS sequence
        FROM events WHERE environment = ?3 AND day >= date(?1, '-1 day') AND day < ?2 AND kind = 'visit'`,
    rounds: `SELECT day,player,CASE kind WHEN 'game_start' THEN 'start' WHEN 'game_complete' THEN 'finish' ELSE 'play' END AS kind
        FROM events WHERE environment = ?3 AND day >= ?1 AND day < ?2
            AND kind IN ('game_start','game_complete','game_play') AND mode IN ('daily','practice')`,
    first: `SELECT MIN(day) AS day FROM events WHERE environment = ?
        AND (kind = 'visit' OR (kind IN ('game_start','game_play','game_complete') AND mode IN ('daily','practice')))`
};

const shooting = {
    // The client omits internal referrers. A recorded emh.io referrer came from outside the game path.
    internalHosts: [],
    rounds: roundCounts('games', 'player_id', 'finished_at', "AND status = 'solved' AND score > 0"),
    first: 'SELECT date(MIN(visited_at)) AS day FROM visits',
    locations: 'visit_locations',
    visits: hasLocations => `SELECT date(v.visited_at) AS day, v.player_id AS player,
        unixepoch(v.visited_at) * 1000 AS at_ms, v.rowid AS sequence, a.source, v.referrer_host AS referrer,
        ${hasLocations ? 'l.country,l.region' : 'NULL AS country,NULL AS region'}
        FROM visits v LEFT JOIN visit_attribution a ON a.player_id=v.player_id AND a.visit_id=v.id
        ${hasLocations ? 'LEFT JOIN visit_locations l ON l.player_id=v.player_id AND l.visit_id=v.id' : ''}
        WHERE v.visited_at >= datetime(?1, '-${sourceWindowMinutes} minutes') AND v.visited_at < ?2`
};
const triple = {
    internalHosts: ['emh.io'],
    rounds: roundCounts('games', 'visitor_id', 'completed_at') + ' UNION ALL ' +
        roundCounts('practice_games', 'visitor_id', 'completed_at'),
    first: 'SELECT date(MIN(visited_at)) AS day FROM visits',
    locations: 'visit_attribution',
    visits: hasAttribution => `SELECT date(v.visited_at) AS day, v.visitor_id AS player,
        unixepoch(v.visited_at) * 1000 AS at_ms, v.rowid AS sequence,
        ${hasAttribution ? 'a.source,a.country,a.region' :
          'NULL AS source,NULL AS country,NULL AS region'},
        v.referrer_host AS referrer
        FROM visits v ${hasAttribution ? 'LEFT JOIN visit_attribution a ON a.visitor_id=v.visitor_id AND a.visit_id=v.visit_id' : ''}
        WHERE v.visited_at >= datetime(?1, '-${sourceWindowMinutes} minutes') AND v.visited_at < ?2`
};

const sourceProviders = [
    ['playlin', ['playin', 'playlin.io', 'playin.io']],
    ['wordleverse', ['wordleverse.net']],
    ['alldle', ['alldle.net']],
    ['everydle', ['everydle.net']],
    ['reddit', ['reddit.com']],
    ['facebook', ['facebook.com']],
    ['instagram', ['instagram.com']]
];

function sourceHost(column) {
    const address = `replace(replace(replace(replace(${column},'https://',''),'http://',''),'?','/'),'#','/')`;
    return `substr(${address},1,instr(${address} || '/','/')-1)`;
}
function matchesProvider(column, name, aliases) {
    return `${column} IN ('${[name, ...aliases].join("','")}') OR
        ${aliases.map(alias => `${column} GLOB '*.${alias}'`).join(' OR ')}`;
}
const providers = column => sourceProviders.map(([name, aliases]) =>
    `WHEN ${matchesProvider(column, name, aliases)} THEN '${name}'`
).join(' ');

// Show completed Monday–Sunday weeks whose Sunday falls in the selected period.
function weekStart(day) {
    return addDays(day, -((new Date(day).getUTCDay() + 6) % 7));
}

function weeklyQuery(db, spec, environment, start, end) {
    const bounds = spec === anagramish ? ['', end, environment] : ['', dayStart(end)];
    const cutoff = '?' + (bounds.length + 1);
    return db.prepare(`
        WITH rounds AS (${spec.rounds}), player_weeks AS (
            SELECT player, CASE WHEN day < ${cutoff} THEN ''
                ELSE date(day, '-6 days', 'weekday 1') END AS week
            FROM rounds WHERE player IS NOT NULL GROUP BY player, week
        ), classified AS (
            SELECT week, MIN(week) OVER (PARTITION BY player) AS first_week FROM player_weeks
        )
        SELECT week, SUM(week = first_week) AS newPlayers, SUM(week > first_week) AS returningPlayers
        FROM classified WHERE week >= ${cutoff} GROUP BY week ORDER BY week`).bind(...bounds, start);
}

async function gameActivity(db, spec, {from, through, today, period, environment}, weeklyRows) {
    if (!db) return null;
    const hasLocations = !spec.locations || Boolean(await db.prepare(
        "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name=?"
    ).bind(spec.locations).first());
    const visits = typeof spec.visits === 'function' ? spec.visits(hasLocations) : spec.visits;
    // The chart spans the selected number of completed days. Period totals include today.
    const chartFrom = period ? addDays(from, -1) : from;
    const start = period ? addDays(chartFrom, -6) : from;
    const end = addDays(through, 1);
    const bounds = spec === anagramish ? [start, end, environment] : [dayStart(start), dayStart(end)];
    const fromParam = '?' + (bounds.length + 1);
    const internalReferrer = spec.internalHosts.length
        ? `referrer_host IN ('${spec.internalHosts.join("','")}')` : '0';
    const query = db.prepare(`
        WITH visit_events AS MATERIALIZED (${visits}), rounds AS MATERIALIZED (${spec.rounds}),
        date_visits AS (SELECT day,COUNT(*) AS visits,COUNT(DISTINCT player) AS visitors FROM visit_events GROUP BY day),
        date_rounds AS (SELECT day,SUM(kind='start') AS starts,SUM(kind='finish') AS finishes,
            COUNT(DISTINCT player) AS players FROM rounds GROUP BY day),
        dates AS (SELECT day FROM date_visits UNION SELECT day FROM date_rounds),
        traffic AS MATERIALIZED (SELECT * FROM visit_events WHERE day >= ${fromParam}),
        source_labels AS (
            SELECT player, day, at_ms, sequence, lower(trim(COALESCE(source,''))) AS tag,
                lower(trim(COALESCE(referrer,''))) AS referrer
            FROM visit_events WHERE day >= date(${fromParam}, '-1 day')
        ), source_hosts AS (
            SELECT player, day, at_ms, sequence, tag, ${sourceHost('tag')} AS tagged_host, ${sourceHost('referrer')} AS referrer_host
            FROM source_labels
        ), arrivals AS (
            SELECT player, day, at_ms, sequence, CASE
                WHEN ${matchesProvider('referrer_host', ...sourceProviders[0])} THEN 'playlin'
                ${providers('tagged_host')}
                WHEN tag <> '' THEN tag
                ${providers('referrer_host')}
                WHEN ${internalReferrer} THEN NULL
                WHEN referrer_host GLOB 'www.*' THEN substr(referrer_host,5)
                WHEN referrer_host <> '' THEN referrer_host
                END AS entry_source
            FROM source_hosts
        ), arrival_groups AS (
            SELECT *, COUNT(entry_source) OVER (
                PARTITION BY player ORDER BY at_ms,sequence ROWS UNBOUNDED PRECEDING
            ) AS arrival FROM arrivals
        ), attributed AS (
            SELECT player, day, CASE
                WHEN at_ms - MAX(CASE WHEN entry_source IS NOT NULL THEN at_ms END) OVER entry
                    <= ${sourceWindowMinutes * 60_000} THEN MAX(entry_source) OVER entry
                ELSE 'Direct / unknown' END AS name
            FROM arrival_groups WINDOW entry AS (PARTITION BY player,arrival)
        ), sources AS (
            SELECT name, COUNT(*) AS visits, COUNT(DISTINCT player) AS visitors
            FROM attributed WHERE day >= ${fromParam} GROUP BY name ORDER BY visits DESC,name
        ), locations AS (
            SELECT COALESCE(NULLIF(country,''),'Unknown') AS country_name, NULLIF(region,'') AS region_name,
                COUNT(*) AS visits, COUNT(DISTINCT player) AS visitors
            FROM traffic GROUP BY country_name,region_name ORDER BY visits DESC,country_name,region_name
        )
        SELECT
            (SELECT COUNT(*) FROM traffic) AS visits,
            (SELECT COUNT(DISTINCT player) FROM traffic) AS visitors,
            (SELECT COUNT(*) FROM rounds WHERE kind='start' AND day >= ${fromParam}) AS starts,
            (SELECT COUNT(*) FROM rounds WHERE kind='finish' AND day >= ${fromParam}) AS finishes,
            (SELECT json_group_array(json_object('day',dates.day,'visits',COALESCE(v.visits,0),
                'visitors',COALESCE(v.visitors,0),'starts',COALESCE(r.starts,0),'finishes',COALESCE(r.finishes,0),
                'players',COALESCE(r.players,0))) FROM dates LEFT JOIN date_visits v USING(day)
                LEFT JOIN date_rounds r USING(day)) AS daily,
            (SELECT json_group_array(json_object('source',name,
                'visits',visits,'visitors',visitors)) FROM sources) AS sources,
            (SELECT json_group_array(json_object('country',country_name,'region',region_name,
                'visits',visits,'visitors',visitors)) FROM locations) AS locations`).bind(...bounds, from);
    const first = spec === anagramish ? db.prepare(spec.first).bind(environment) : db.prepare(spec.first);
    const [report, coverage] = await db.batch([query, first]);
    const {daily, sources, locations, ...totals} = report.results[0];
    const trackedFrom = coverage.results[0]?.day;
    const byDay = new Map(JSON.parse(daily).map(row => [row.day, row]));
    const days = [], trend = [];
    if (period) for (let day = chartFrom; day <= through; day = addDays(day, 1)) {
        const tracked = byDay.get(day) ?? (trackedFrom && day >= trackedFrom ? emptyDay : null);
        days.push({day, ...tracked, ...(tracked ? {} : {players: null})});
        if (day >= today) continue;
        const windowFrom = addDays(day, -6);
        const average = trackedFrom && windowFrom >= trackedFrom
            ? Array.from({length: 7}, (_, i) => (7 - i) * (byDay.get(addDays(day, -i))?.players ?? 0))
                .reduce((total, count) => total + count, 0) / 28
            : null;
        trend.push({day, average});
    }
    const weeks = [];
    if (period) {
        const startWeek = weekStart(from), endWeek = weekStart(today);
        const counts = new Map(weeklyRows.map(row => [row.week, row]));
        for (let week = startWeek; week < endWeek; week = addDays(week, 7)) {
            if (counts.has(week)) weeks.push(counts.get(week));
            else if (trackedFrom && trackedFrom <= addDays(week, 6))
                weeks.push({week, newPlayers: 0, returningPlayers: 0});
        }
    }
    return {...totals, days, trend, weeks, sources: JSON.parse(sources), locations: JSON.parse(locations)};
}

export async function activityReport(env, {today, date, days}) {
    const range = {from: date ?? addDays(today, 1 - days), through: date ?? today,
        period: !date, today, environment: overviewEnvironment(env)};
    const games = [['anagramish', env.DB, anagramish], ['shootingblanks', env.SHOOTING_DB, shooting],
        ['triplecross', env.TRIPLECROSS_DB, triple]];
    const results = await Promise.allSettled(games.map(async ([id, db, spec]) => {
        if (!db) return null;
        const prefix = range.environment + '/' + id + '/';
        const key = prefix + (date ? 'day/' + date : 'period/' + days);
        const ttl = date && date < today ? dayMs : 300_000;
        return cachedActivity(env.DB, key, today, ttl, async () => {
            let weeklyRows;
            if (range.period) {
                const end = weekStart(today);
                weeklyRows = await cachedActivity(env.DB, prefix + 'weeks', end, 7 * dayMs, async () => {
                    const start = addDays(end, -13 * 7);
                    return (await weeklyQuery(db, spec, range.environment, start, end).all()).results;
                });
            }
            return gameActivity(db, spec, range, weeklyRows);
        });
    }));
    if (results.some(result => result.status === 'rejected' && result.reason instanceof ActivityCacheBusy))
        return {pending: true};
    return {today, from: range.from, through: range.through, games: Object.fromEntries(results.map((result, i) => {
        const id = games[i][0];
        if (result.status === 'rejected') console.error(id + ' activity unavailable', result.reason?.message);
        return [id, result.status === 'fulfilled' ? result.value : null];
    }))};
}

export async function anagramishWords(db, today, days) {
    const from = Date.parse(addDays(today, 1 - days));
    const until = Date.parse(addDays(today, 1));
    const {results} = await db.prepare(`
        WITH events AS (
            SELECT pair,mode,hard,0 AS finish,0 AS seconds
            FROM sessions WHERE started_at >= ?1 AND started_at < ?2
            UNION ALL
            SELECT pair,mode,hard,1,seconds
            FROM sessions WHERE completed_at >= ?1 AND completed_at < ?2
        )
        SELECT json_extract(pair,'$[0]') AS start_word,json_extract(pair,'$[1]') AS end_word,
            mode,hard,SUM(1-finish) AS starts,SUM(finish) AS finishes,
            ROUND(AVG(CASE WHEN finish=1 THEN seconds END)) AS avg_seconds
        FROM events WHERE mode IN ('daily','practice')
        GROUP BY start_word,end_word,mode,hard
        ORDER BY starts DESC,finishes DESC,start_word,end_word,mode,hard
        LIMIT 100`).bind(from, until).all();
    return {rows: results};
}
