const dayMs = 86_400_000;
const dayOf = time => new Date(time).toISOString().slice(0, 10);

// The game database marks these same 500-row blocks dirty on a relevant write.
export const PART_SIZE = 500;

export function reportWindow(days, now) {
    const length = [1, 7, 28, 90].includes(Number(days)) ? Number(days) : 28;
    const day = dayOf(now);
    const midnight = Date.parse(day + 'T00:00:00Z');
    const dates = Array.from({length}, (_, i) => dayOf(midnight - (length - i - 1) * dayMs));
    return {day, dates, bounds: [dates[0] + ' 00:00:00', dayOf(midnight + dayMs) + ' 00:00:00']};
}

// Each query seeks a single rowid interval. Joins look up the associated game,
// phrase, or visit attribution by its primary key. No guess or comment text enters a summary.
const mode = "CASE WHEN g.slot = 'daily' THEN 'daily' WHEN g.slot IS NOT NULL THEN 'practice' END AS mode";
const partQueries = {
    visits: `SELECT substr(v.visited_at,1,10) AS day, v.player_id AS player,
            COALESCE(NULLIF(a.source,''), NULLIF(v.referrer_host,''), 'Direct / unknown') AS source,
            COALESCE(a.medium,'') AS medium, COALESCE(a.campaign,'') AS campaign
        FROM visits v LEFT JOIN visit_attribution a ON a.player_id=v.player_id AND a.visit_id=v.id
        WHERE v.rowid BETWEEN ?1 AND ?2`,
    games: `SELECT substr(g.started_at,1,10) AS day, substr(g.finished_at,1,10) AS finish_day,
            ${mode}, p.phrase, g.status, g.score, unixepoch(g.finished_at)-unixepoch(g.started_at) AS seconds
        FROM games g LEFT JOIN puzzles p ON p.id=g.puzzle_id WHERE g.rowid BETWEEN ?1 AND ?2`,
    attempts: `SELECT substr(a.attempted_at,1,10) AS day, ${mode}, p.phrase
        FROM attempts a JOIN games g ON g.id=a.game_id LEFT JOIN puzzles p ON p.id=g.puzzle_id
        WHERE a.rowid BETWEEN ?1 AND ?2`,
    feedback: `SELECT substr(f.created_at,1,10) AS day, ${mode}, p.phrase, f.heard_before
        FROM feedback f LEFT JOIN games g ON g.id=f.game_id LEFT JOIN puzzles p ON p.id=g.puzzle_id
        WHERE f.rowid BETWEEN ?1 AND ?2`
};

function getOrCreate(map, key, create) {
    if (!map.has(key)) map.set(key, create());
    return map.get(key);
}

function counts() {
    return {starts: 0, attempts: 0, solved: 0, revealed: 0, score_sum: 0, score_count: 0,
        seconds_sum: 0, seconds_count: 0, feedback: 0, heard_yes: 0, heard_no: 0};
}
const countKeys = Object.keys(counts());
const sourceKey = row => JSON.stringify([row.source, row.medium, row.campaign]);

function sourceGroup(map, row) {
    return getOrCreate(map, sourceKey(row), () => ({
        source: row.source, medium: row.medium, campaign: row.campaign, visits: 0, players: new Set()
    }));
}

export async function readShootingPart(db, kind, part) {
    if (!Object.hasOwn(partQueries, kind) || !Number.isSafeInteger(part) || part < 0)
        throw new Error('Invalid Shooting Blanks summary block');
    const {results} = await db.prepare(partQueries[kind]).bind(part * PART_SIZE + 1, (part + 1) * PART_SIZE).all();
    const groups = new Map();
    const groupsFor = day => getOrCreate(groups, day, () => new Map());
    const gameGroup = (day, row) => getOrCreate(groupsFor(day), JSON.stringify([row.mode, row.phrase]),
        () => ({mode: row.mode, phrase: row.phrase, ...counts()}));
    for (const row of results) {
        if (kind === 'visits') {
            const group = sourceGroup(groupsFor(row.day), row);
            group.visits++;
            group.players.add(row.player);
        } else if (kind === 'attempts') {
            gameGroup(row.day, row).attempts++;
        } else if (kind === 'feedback') {
            const group = gameGroup(row.day, row);
            group.feedback++;
            if (row.heard_before === 'yes') group.heard_yes++;
            if (row.heard_before === 'no') group.heard_no++;
        } else {
            gameGroup(row.day, row).starts++;
            if (row.finish_day && (row.status === 'solved' || row.status === 'revealed')) {
                const group = gameGroup(row.finish_day, row);
                group[row.status]++;
                if (row.score !== null) { group.score_sum += row.score; group.score_count++; }
                if (row.seconds !== null) { group.seconds_sum += row.seconds; group.seconds_count++; }
            }
        }
    }
    const parts = [];
    for (const [day, byKey] of groups) {
        const facts = [...byKey.values()];
        // A part has at most 500 player digests. Split many distinct campaign
        // labels or phrases into smaller D1 values even at their maximum length.
        for (let i = 0; i < facts.length; i += 128) {
            const slice = facts.slice(i, i + 128);
            const data = kind === 'visits'
                ? {sources: slice.map(({players, ...r}) => ({...r, players: [...players]}))}
                : {games: slice};
            parts.push({day, piece: i / 128, payload: JSON.stringify(data)});
        }
    }
    return parts;
}

function addCounts(target, row) {
    for (const key of countKeys) target[key] += row[key];
}

function gameMetrics(row) {
    // Apply report precision after combining the unrounded totals. toFixed
    // rounds the binary quotient like D1 ROUND(AVG(...), digits).
    return {
        starts: row.starts, attempts: row.attempts, finishes: row.solved + row.revealed,
        solved: row.solved, revealed: row.revealed,
        avg_score: row.score_count ? Number((row.score_sum / row.score_count).toFixed(1)) : null,
        avg_seconds: row.seconds_count ? Number((row.seconds_sum / row.seconds_count).toFixed(0)) : null
    };
}

const familiarity = row => ({heard_yes: row.heard_yes, heard_no: row.heard_no});
const visitCounts = () => ({...counts(), visits: 0, players: new Set()});
const dayMetrics = row => ({...gameMetrics(row), ...familiarity(row), feedback: row.feedback,
    visits: row.visits, visitors: row.players.size});

// SQLite's default BINARY collation orders UTF-8 text by Unicode scalar value.
// JS's default UTF-16 comparison differs for supplementary campaign characters.
function byText(a, b) {
    for (let i = 0; i < Math.min(a.length, b.length);) {
        const left = a.codePointAt(i), right = b.codePointAt(i);
        if (left !== right) return left - right;
        i += left > 0xffff ? 2 : 1;
    }
    return a.length - b.length;
}

export function aggregateShootingDays(rows, days = 28, now = Date.now()) {
    const {day, dates} = reportWindow(days, now);
    const totals = visitCounts();
    const daily = new Map(dates.map(date => [date, visitCounts()]));
    const modes = new Map(['daily', 'practice'].map(mode => [mode, counts()]));
    const sources = new Map(), phrases = new Map();
    for (const row of rows) {
        const onDay = daily.get(row.day);
        if (!onDay) continue;
        const data = JSON.parse(row.payload);
        for (const entry of data.games ?? []) {
            addCounts(totals, entry);
            addCounts(onDay, entry);
            if (entry.mode) addCounts(modes.get(entry.mode), entry);
            if (entry.phrase !== null) addCounts(getOrCreate(phrases, entry.phrase, counts), entry);
        }
        for (const entry of data.sources ?? []) {
            const source = sourceGroup(sources, entry);
            source.visits += entry.visits;
            totals.visits += entry.visits;
            onDay.visits += entry.visits;
            for (const player of entry.players) {
                source.players.add(player);
                totals.players.add(player);
                onDay.players.add(player);
            }
        }
    }
    return {
        day, from: dates[0], days: dates.length, summary: dayMetrics(totals),
        daily: [...daily].map(([day, row]) => ({day, ...dayMetrics(row)})),
        modes: [...modes].map(([mode, row]) => ({mode, ...gameMetrics(row)})),
        sources: [...sources.values()].map(({players, ...r}) => ({...r, visitors: players.size}))
            .sort((a, b) => b.visits - a.visits || byText(a.source, b.source)
                || byText(a.medium, b.medium) || byText(a.campaign, b.campaign)).slice(0, 50),
        phrases: [...phrases].map(([phrase, row]) => ({phrase, ...gameMetrics(row), ...familiarity(row)}))
            .sort((a, b) => b.starts - a.starts || b.finishes - a.finishes
                || b.attempts - a.attempts || byText(a.phrase, b.phrase)).slice(0, 50)
    };
}
