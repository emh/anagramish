import {anagramishCounts, anagramishReady, overviewEnvironment, shootingCounts, shootingReady} from './history.mjs';
import {cachedReport} from './summary-cache.mjs';
import {shootingOverview} from './shooting-blanks.mjs';

const dayMs = 86_400_000;
const utcDay = ms => new Date(ms).toISOString().slice(0, 10);

export function validOverviewDate(day, today) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < '0001-01-01' || day > today) return false;
    const time = Date.parse(day + 'T00:00:00Z');
    return Number.isFinite(time) && utcDay(time) === day;
}

async function combine(today, date, anagramish, shooting) {
    const result = {today, date, anagramish: null, shootingblanks: null, pending: false};
    const [anagramishReport, shootingReport] = await Promise.allSettled([anagramish, shooting]);
    for (const [key, flag, report] of [
        ['anagramish', 'anagramish_pending', anagramishReport], ['shootingblanks', 'shooting_pending', shootingReport]
    ]) {
        if (report.status === 'rejected') {
            console.error(key + ' overview unavailable', report.reason?.message);
        } else if (report.value.pending) {
            result[flag] = true;
            result.pending = true;
        } else {
            const {visitors, starts, finishes, feedback} = report.value;
            result[key] = {visitors, starts, finishes, feedback};
            result[flag] = false;
        }
    }
    return result;
}

async function liveAnagramish(env, now) {
    const report = await cachedReport(env, overviewEnvironment(env), 28, now);
    if (report.pending) return report;
    const stats = report.today_overview;
    return {visitors: stats.visitors, starts: stats.daily.starts + stats.practice.starts,
        finishes: stats.daily.completions + stats.practice.completions, feedback: stats.feedback_count};
}

export function liveOverview(env, now = Date.now()) {
    const today = utcDay(now);
    return combine(today, today, liveAnagramish(env, now), shootingOverview(env.SHOOTING_DB, now));
}

// A recent day can use the same published counts as the chart. Without a chart
// row, read activity and feedback from one consistent snapshot of this game's summaries.
async function readDay(db, chartCounts, countsQuery, feedbackQuery) {
    if (chartCounts) return {...chartCounts, feedback: (await feedbackQuery.first())?.feedback ?? 0};
    const [counts, feedback] = await db.batch([countsQuery, feedbackQuery]);
    const {visitors, starts, finishes} = counts.results[0] ?? {visitors: 0, starts: 0, finishes: 0};
    return {visitors, starts, finishes, feedback: feedback.results[0]?.feedback ?? 0};
}

async function pastAnagramish(db, environment, day, midnight, chartCounts) {
    if (!await anagramishReady(db, environment, midnight)) return {pending: true};
    return readDay(db, chartCounts, db.prepare(anagramishCounts).bind(environment, day, day),
        db.prepare('SELECT submissions AS feedback FROM feedback_daily_counts WHERE environment = ? AND day = ?')
            .bind(environment, day));
}

async function pastShooting(db, day, midnight, chartCounts) {
    if (!db) throw new Error('Shooting Blanks data is unavailable');
    if (!await shootingReady(db, midnight, true)) return {pending: true};
    return readDay(db, chartCounts, db.prepare(shootingCounts).bind(day, day),
        db.prepare(`SELECT SUM(item.value ->> '$.feedback') AS feedback
            FROM analytics_daily_summaries AS part INDEXED BY analytics_summaries_day,
                json_each(part.payload, '$.games') AS item
            WHERE part.kind = 'feedback' AND part.day = ?`).bind(day));
}

export async function pastOverview(env, day, now = Date.now()) {
    const environment = overviewEnvironment(env);
    const today = utcDay(now);
    const midnight = Date.parse(today + 'T00:00:00Z');
    const db = env.DB;
    const lookup = () => db.prepare(`SELECT payload FROM analytics_overview_day_cache
        WHERE environment = ? AND day = ? AND as_of = ?`).bind(environment, day, today).first();
    let chartDay;
    try {
        const cached = await lookup();
        if (cached) return JSON.parse(cached.payload);
        if (day >= utcDay(midnight - 14 * dayMs)) {
            const history = await db.prepare(`SELECT payload FROM analytics_history_cache
                WHERE environment = ? AND through = ?`).bind(environment, utcDay(midnight - dayMs)).first();
            chartDay = history && JSON.parse(history.payload).days.find(row => row.day === day);
        }
    } catch (error) {
        // The shared cache lives in Anagramish's database. Shooting Blanks can
        // still return its numbers during an outage of that database.
        console.error('Overview cache unavailable', error.message);
    }

    const report = await combine(today, day,
        pastAnagramish(db, environment, day, midnight, chartDay?.anagramish),
        pastShooting(env.SHOOTING_DB, day, midnight, chartDay?.shootingblanks));
    if (!report.anagramish || !report.shootingblanks) return report;
    // Preserve the first complete snapshot for each UTC day. In particular, a
    // request finishing after midnight cannot overwrite the new day's snapshot.
    try {
        const saved = await db.prepare(`INSERT INTO analytics_overview_day_cache(environment, day, as_of, payload)
            VALUES (?, ?, ?, ?) ON CONFLICT(environment, day) DO UPDATE SET as_of = excluded.as_of, payload = excluded.payload
            WHERE excluded.as_of > analytics_overview_day_cache.as_of RETURNING day`)
            .bind(environment, day, today, JSON.stringify(report)).first();
        if (!saved) {
            const winner = await lookup();
            if (winner) return JSON.parse(winner.payload);
        }
    } catch (error) {
        console.error('Could not cache overview for ' + day, error.message);
    }
    return report;
}
