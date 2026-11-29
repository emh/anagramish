import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {Miniflare} from 'miniflare';
import {unstable_splitSqlQuery as splitSql} from 'wrangler';
import {dailyHistory} from '../../analytics/server/history.mjs';
import {pastOverview} from '../../analytics/server/overview-day.mjs';
import {summarize} from '../../analytics/server/daily-summary.mjs';
import {migrate} from '../scripts/local.mjs';

const analytics = new URL('../../analytics/', import.meta.url);
const now = Date.parse('2027-01-02T09:00:00Z');
const dayMs = 86_400_000;
const zero = {visitors: 0, starts: 0, finishes: 0};

async function fixture(t) {
    const worker = new Miniflare({
        modules: true, modulesRoot: fileURLToPath(analytics),
        scriptPath: fileURLToPath(new URL('dist/server/index.js', analytics)),
        compatibilityDate: '2026-08-01', cf: false, d1Databases: ['DB', 'SHOOTING_DB'],
        bindings: {AUTH_MODE: 'sites', ADMIN_EMAIL: 'owner@example.test'}
    });
    t.after(() => worker.dispose());
    const db = await migrate(worker, fileURLToPath(analytics));
    const shooting = await worker.getD1Database('SHOOTING_DB');
    // Install only the summary tables. Any chart query against a raw game table fails.
    const schema = await readFile(new URL('./fixtures/shooting-cache-schema.sql', import.meta.url), 'utf8');
    await shooting.batch(splitSql(schema.split('CREATE TRIGGER')[0]).map(s => shooting.prepare(s)));
    await shooting.prepare('INSERT INTO analytics_summary_state(id, initial_ready, refreshed_at) VALUES (1, 1, ?)').bind(now).run();
    await db.prepare('UPDATE analytics_summary_state SET refreshed_at = ?').bind(now).run();
    return {worker, db, shooting, env: {DB: db, SHOOTING_DB: shooting}};
}

function event(day, kind, id, player, mode = 'daily') {
    return {day, kind, id, player, mode, puzzle_date: day, resumed: 0, occurred_at: Date.parse(day + 'T06:00:00Z')};
}

function addPart(db, part, events, environment = 'production') {
    return db.prepare('INSERT INTO analytics_daily_summaries(environment, part, payload) VALUES (?, ?, ?)')
        .bind(environment, part, JSON.stringify(summarize(events))).run();
}

function shootingPart(db, day, kind, part, facts) {
    return db.prepare('INSERT INTO analytics_daily_summaries(kind, part, day, piece, payload) VALUES (?, ?, ?, 0, ?)')
        .bind(kind, part, day, JSON.stringify(facts)).run();
}

test('history uses one snapshot for 14 complete UTC days, exact daily counts and both game modes', async t => {
    const {db, shooting, env} = await fixture(t);
    const last = '2027-01-01', previous = '2026-12-31', today = '2027-01-02';
    await addPart(db, 0, [
        event('2026-12-18', 'visit', 'outside', 'outside-browser'),
        event(previous, 'game_start', 'start:daily', 'one'),
        event(last, 'visit', 'v1', 'one'), event(last, 'game_complete', 'complete:daily', 'one'),
        event(last, 'game_start', 'start:practice', 'one', 'practice')
    ]);
    await addPart(db, 1, [
        event(last, 'visit', 'return', 'one'), event(last, 'visit', 'other', 'two'),
        event(today, 'visit', 'new-day', 'three')
    ]);
    await addPart(db, 0, [event(last, 'visit', 'test-visit', 'preview-only')], 'preview');
    await shootingPart(shooting, last, 'visits', 0, {sources: [{players: ['x', 'y']}]});
    await shootingPart(shooting, last, 'visits', 1, {sources: [{players: ['x', 'z']}]});
    await shootingPart(shooting, previous, 'games', 0, {games: [{mode: 'daily', starts: 1, solved: 0, revealed: 0}]});
    await shootingPart(shooting, last, 'games', 0, {games: [
        {mode: 'daily', starts: 0, solved: 1, revealed: 0}, {mode: 'practice', starts: 2, solved: 0, revealed: 1}
    ]});
    const history = await dailyHistory(env, now);
    assert.equal(history.environment, 'production');
    assert.equal(history.through, last);
    const expectedDates = Array.from({length: 14}, (_, i) => new Date(now - (14 - i) * dayMs).toISOString().slice(0, 10));
    assert.deepEqual(history.days.map(row => row.day), expectedDates);
    assert.deepEqual(history.days[0], {day: '2026-12-19', anagramish: zero, shootingblanks: zero});
    assert.deepEqual(history.days.at(-2), {day: previous,
        anagramish: {visitors: 0, starts: 1, finishes: 0}, shootingblanks: {visitors: 0, starts: 1, finishes: 0}});
    assert.deepEqual(history.days.at(-1), {day: last,
        anagramish: {visitors: 2, starts: 1, finishes: 1}, shootingblanks: {visitors: 3, starts: 2, finishes: 2}});

    // A new client can read this snapshot even when the source database is unavailable.
    const warm = await dailyHistory({...env, SHOOTING_DB: {prepare() { throw Error('Unexpected Shooting Blanks read'); }}}, now + 100);
    assert.deepEqual(warm, history);
    const preview = await dailyHistory({...env, AUTH_MODE: 'sites'}, now);
    assert.deepEqual(preview.days.at(-1).anagramish, {visitors: 1, starts: 0, finishes: 0});

    await addPart(db, 2, [event(last, 'visit', 'late', 'late-visitor')]);
    assert.deepEqual(await dailyHistory(env, now + 60_000), history);
    const tomorrow = now + dayMs;
    await db.prepare('UPDATE analytics_summary_state SET refreshed_at = ?').bind(tomorrow).run();
    const rolled = await dailyHistory(env, tomorrow);
    assert.equal(rolled.through, today);
    assert.deepEqual(rolled.days.at(-1), {day: today, anagramish: {visitors: 1, starts: 0, finishes: 0}, shootingblanks: zero});
    assert.equal(rolled.days.at(-2).anagramish.visitors, 3);
    assert.equal(rolled.days[0].day, '2026-12-20');
});

test('only the owner can read history and an unfinished backfill never becomes a cached zero day', async t => {
    const {worker, db, shooting} = await fixture(t);
    const url = 'https://analytics.test/api/history';
    const options = {headers: {'oai-authenticated-user-email': 'owner@example.test'}};
    const home = await worker.dispatchFetch('https://analytics.test/', options);
    assert.match(await home.text(), /data-environment="preview"/);
    assert.equal((await worker.dispatchFetch(url)).status, 403);
    await shooting.prepare('UPDATE analytics_summary_state SET initial_ready = 0').run();
    assert.equal((await worker.dispatchFetch(url, options)).status, 202);
    await shooting.prepare('UPDATE analytics_summary_state SET initial_ready = 1').run();
    const yesterday = new Date(Date.now() - dayMs).toISOString().slice(0, 10);
    await addPart(db, 0, [event(yesterday, 'visit', 'visit-after-backfill', 'private-id')], 'preview');
    const response = await worker.dispatchFetch(url + '?environment=production', options);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const data = await response.json();
    assert.equal(data.environment, 'preview');
    assert.deepEqual(data.days.at(-1), {day: yesterday, anagramish: {visitors: 1, starts: 0, finishes: 0}, shootingblanks: zero, triplecross: null});
});

test('simultaneous chart requests read the summaries once and a failed build can retry', async t => {
    const {env, db, shooting} = await fixture(t);
    const claim = await db.prepare(`INSERT INTO analytics_history_cache(environment, lease_token, lease_until)
        VALUES ('production', 'another-builder', ?) RETURNING lease_token`).bind(now + 10_000).first();
    assert.equal(claim.lease_token, 'another-builder');
    const unavailable = {prepare() { throw new Error('Source unavailable'); }};
    assert.equal((await dailyHistory({...env, SHOOTING_DB: unavailable}, now)).pending, true);
    await assert.rejects(dailyHistory({...env, SHOOTING_DB: unavailable}, now + 10_000), /Source unavailable/);
    // After that failure, two more clients may arrive before the first one finishes.
    let sourceReads = 0;
    const traced = {prepare(sql) {
        if (sql.includes('FROM analytics_daily_summaries')) sourceReads++;
        return shooting.prepare(sql);
    }};
    const read = () => dailyHistory({...env, SHOOTING_DB: traced}, now + 10_000);
    const pair = await Promise.all([read(), read()]);
    assert.ok(pair.some(history => history.days?.length === 14));
    assert.equal((await read()).days.length, 14);
    assert.equal(sourceReads, 1);
});

test('overview date route supports archived leap days, rejects invalid dates and retains the live Today report', async t => {
    const {worker, db, shooting} = await fixture(t);
    const base = 'https://analytics.test/api/overview';
    const options = {headers: {'oai-authenticated-user-email': 'owner@example.test'}};
    const old = '2020-02-29';
    const request = query => worker.dispatchFetch(base + query, options);
    assert.equal((await worker.dispatchFetch(base + '?date=' + old)).status, 403);
    for (const invalid of ['', '2026-9-01', '2026-02-29', '2020-04-31', 'no-date', '9999-12-31']) {
        assert.equal((await request('?date=' + invalid)).status, 400, invalid);
    }

    await addPart(db, 0, [event(old, 'visit', 'v1', 'a'), event(old, 'game_start', 'start:p', 'a', 'practice')], 'preview');
    await addPart(db, 1, [event(old, 'visit', 'v2', 'a'), event(old, 'visit', 'v3', 'b'),
        event(old, 'game_complete', 'complete:p', 'a', 'practice')], 'preview');
    await addPart(db, 0, [event(old, 'visit', 'separate-environment', 'prod')], 'production');
    await db.prepare('INSERT INTO feedback_daily_counts(environment,day,submissions) VALUES (?,?,?)').bind('preview', old, 4).run();
    await shootingPart(shooting, old, 'visits', 0, {sources: [{players: ['s1', 's2']}, {players: ['s2']}]});
    await shootingPart(shooting, old, 'games', 0, {games: [{starts: 3, solved: 1, revealed: 1}]});
    await shootingPart(shooting, old, 'feedback', 0, {games: [{feedback: 1}, {feedback: 2}]});
    const archived = await request('?date=' + old + '&environment=production');
    assert.equal(archived.status, 200);
    assert.equal(archived.headers.get('cache-control'), 'no-store');
    const payload = await archived.json();
    assert.equal(payload.date, old);
    assert.equal(payload.today, new Date().toISOString().slice(0, 10));
    assert.deepEqual(payload.anagramish, {visitors: 2, starts: 1, finishes: 1, feedback: 4});
    assert.deepEqual(payload.shootingblanks, {visitors: 2, starts: 3, finishes: 2, feedback: 3});
    const empty = await (await request('?date=2020-03-01')).json();
    assert.deepEqual(empty.anagramish, {...zero, feedback: 0});
    assert.deepEqual(empty.shootingblanks, {...zero, feedback: 0});
    const today = await (await request('')).json();
    const explicit = await (await request('?date=' + today.today)).json();
    assert.equal(today.date, today.today);
    assert.deepEqual(explicit, today);
});

test('previous-day cards reuse the chart snapshot, include feedback and refresh after UTC rollover', async t => {
    const {env, db, shooting} = await fixture(t);
    const day = '2027-01-01';
    await addPart(db, 0, [event(day, 'visit', 'v1', 'first')]);
    await shootingPart(shooting, day, 'visits', 0, {sources: [{players: ['s1']}]});
    const snapshot = await dailyHistory(env, now);
    const chartDay = snapshot.days.at(-1);
    await addPart(db, 1, [event(day, 'visit', 'v2', 'late')]);
    await shootingPart(shooting, day, 'visits', 1, {sources: [{players: ['s2']}]});
    await db.prepare('INSERT INTO feedback_daily_counts(environment,day,submissions) VALUES (?,?,?)').bind('production', day, 3).run();
    await shootingPart(shooting, day, 'feedback', 0, {games: [{feedback: 2}]});
    const result = await pastOverview(env, day, now);
    assert.deepEqual(result.anagramish, {...chartDay.anagramish, feedback: 3});
    assert.deepEqual(result.shootingblanks, {...chartDay.shootingblanks, feedback: 2});

    const reads = [];
    const cacheOnly = {DB: {prepare(sql) { reads.push(sql); return db.prepare(sql); }}};
    assert.deepEqual(await pastOverview(cacheOnly, day, now + 1), result);
    assert.equal(reads.length, 1);
    assert.match(reads[0], /analytics_overview_day_cache/i);
    const nextMorning = now + dayMs;
    const fresh = await pastOverview(env, day, nextMorning);
    assert.equal(fresh.today, '2027-01-03');
    assert.deepEqual(fresh.anagramish, {visitors: 2, starts: 0, finishes: 0, feedback: 3});
    assert.deepEqual(fresh.shootingblanks, {visitors: 2, starts: 0, finishes: 0, feedback: 2});
});

test('a missing game or pending feedback backfill does not hide the available game or poison the day cache', async t => {
    const {env, db, shooting} = await fixture(t);
    const day = '2027-01-01';
    await db.prepare('INSERT INTO feedback_daily_counts(environment,day,submissions) VALUES (?,?,?)').bind('production', day, 1).run();
    const partial = await pastOverview({DB: db}, day, now);
    assert.deepEqual(partial.anagramish, {...zero, feedback: 1});
    assert.equal(partial.shootingblanks, null);

    await shooting.prepare('UPDATE analytics_summary_state SET refreshed_at = ?').bind(now - dayMs).run();
    await shooting.prepare("INSERT INTO analytics_dirty_parts(kind,part) VALUES ('feedback',0)").run();
    const pending = await pastOverview(env, day, now);
    assert.deepEqual(pending.anagramish, partial.anagramish);
    assert.equal(pending.pending, true);
    assert.equal(pending.shootingblanks, null);
    await shootingPart(shooting, day, 'feedback', 0, {games: [{feedback: 2}]});
    await shooting.prepare("DELETE FROM analytics_dirty_parts WHERE kind = 'feedback'").run();
    assert.deepEqual((await pastOverview(env, day, now)).shootingblanks, {...zero, feedback: 2});
});
