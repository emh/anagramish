import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {Miniflare} from 'miniflare';
import {unstable_splitSqlQuery as splitSql} from 'wrangler';
import {shootingOverview, shootingReport} from '../../analytics/server/shooting-blanks.mjs';
import * as raw from './fixtures/raw-shooting-report.mjs';

const now = Date.parse('2026-11-25T23:47:00Z');
const minute = 60_000;
const sourceTables = /\b(?:from|join)\s+(visits|games|attempts|feedback|visit_attribution|puzzles)\b/i;

async function execute(db, sql) {
    return db.batch(splitSql(sql).map(statement => db.prepare(statement)));
}

// first() normally discards D1's rows_read metadata. Fetch its row via all()
// so the budget covers every statement, including lease and freshness checks.
function measure(db) {
    const trace = [];
    const statements = new WeakMap();
    let afterRawRead, failPublish = false;
    async function record(sql, args, response) {
        trace.push({sql, args, rows: response.meta.rows_read});
        if (afterRawRead && sourceTables.test(sql)) {
            const hook = afterRawRead;
            afterRawRead = null;
            await hook();
        }
        return response;
    }
    function prepare(sql, args = []) {
        const base = db.prepare(sql);
        const stmt = args.length ? base.bind(...args) : base;
        const wrapped = {
            bind: (...values) => prepare(sql, values),
            all: async () => record(sql, args, await stmt.all()),
            run: async () => record(sql, args, await stmt.run()),
            async first(column) {
                const row = (await this.all()).results[0] ?? null;
                return column && row ? row[column] : row;
            }
        };
        statements.set(wrapped, {sql, args, stmt});
        return wrapped;
    }
    return {
        prepare, trace,
        clear() { trace.length = 0; },
        get rows() { return trace.reduce((n, r) => n + r.rows, 0); },
        get rawReads() { return trace.filter(r => sourceTables.test(r.sql)); },
        afterNextRawRead(fn) { afterRawRead = fn; },
        failNextPublish() { failPublish = true; },
        async batch(wrapped) {
            const batch = wrapped.map(s => statements.get(s));
            const stmts = batch.map(s => s.stmt);
            if (failPublish && batch.some(s => /INSERT INTO analytics_daily_summaries/i.test(s.sql))) {
                failPublish = false;
                // Fail just before the checkpoint. D1 must roll back earlier summary writes.
                stmts.splice(-1, 0, db.prepare('INSERT INTO analytics_summary_state(id) VALUES (2)'));
            }
            const results = await db.batch(stmts);
            for (let i = 0; i < batch.length; i++) await record(batch[i].sql, batch[i].args, results[i]);
            return results;
        }
    };
}

async function fixture(t) {
    const mf = new Miniflare({modules: true, script: 'export default {}', d1Databases: ['DB'],
        compatibilityDate: '2026-08-01', cf: false});
    t.after(() => mf.dispose());
    const db = await mf.getD1Database('DB');
    // This is the game schema's read contract before the cache migration.
    await execute(db, `
        CREATE TABLE visits (id TEXT, player_id TEXT, visited_at TEXT, referrer_host TEXT, PRIMARY KEY(player_id,id));
        CREATE TABLE visit_attribution (player_id TEXT,visit_id TEXT,source TEXT,medium TEXT,campaign TEXT,
            PRIMARY KEY(player_id,visit_id));
        CREATE TABLE puzzles (id INTEGER PRIMARY KEY,phrase TEXT);
        CREATE TABLE games (id INTEGER PRIMARY KEY,day TEXT,slot TEXT,puzzle_id INTEGER,
            started_at TEXT,finished_at TEXT,score INTEGER,status TEXT);
        CREATE TABLE attempts (id INTEGER PRIMARY KEY,game_id INTEGER,attempted_at TEXT);
        CREATE TABLE feedback (id TEXT PRIMARY KEY,game_id INTEGER,created_at TEXT,heard_before TEXT,comment TEXT);
        CREATE INDEX visits_time ON visits(visited_at);
        CREATE INDEX games_started ON games(started_at);
        CREATE INDEX games_finished ON games(finished_at);
        CREATE INDEX attempts_time ON attempts(attempted_at);
        CREATE INDEX feedback_time ON feedback(created_at);
        WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1250)
        INSERT INTO visits SELECT 'v'||i, 'p'||(i%83),
            CASE WHEN i<=1000 THEN '2026-11-24 23:55:00' ELSE '2026-11-25 08:00:00' END,
            CASE WHEN i%3=0 THEN NULL ELSE 'ref-'||(i%9)||'.example' END FROM n;
        INSERT INTO visit_attribution VALUES ('p1','v1','email','weekly','launch');
        INSERT INTO puzzles VALUES (1,'first phrase'),(2,'second phrase');
        INSERT INTO games VALUES
            (1,'2026-11-20','daily',1,'2026-11-24 23:59:00','2026-11-25 00:01:07',91,'solved'),
            (2,'2026-11-25','practice-1',2,'2026-11-25 08:10:00','2026-11-25 08:11:00',0,'revealed'),
            (3,'2026-11-20','daily',1,'2026-11-24 23:58:00',NULL,NULL,'playing');
        INSERT INTO attempts VALUES (1,1,'2026-11-24 23:59:20'),(2,1,'2026-11-25 00:01:07');
        INSERT INTO feedback VALUES
            ('f1',1,'2026-11-25 00:02:00','yes','owner-only comment'),
            ('f2',2,'2026-11-25 09:00:00','no',''),
            ('f3',NULL,'2026-11-25 09:05:00',NULL,'general comment');
    `);
    // Install the same additive migration *after* real activity already exists.
    const migration = await readFile(new URL('./fixtures/shooting-cache-schema.sql', import.meta.url), 'utf8');
    await execute(db, migration);
    return db;
}

async function ready(read) {
    for (let i = 0; i < 20; i++) {
        const report = await read();
        if (!report.pending) return report;
    }
    assert.fail('Initial summary backfill did not finish');
}

test('Shooting Blanks D1 caches overview and every detail range across refreshes and UTC rollover', async t => {
    const db = await fixture(t);
    const measured = measure(db);
    await raw.shootingReport(measured, 90, now);
    const rawRows = measured.rows;
    assert.ok(rawRows >= 1250);

    const overview = await ready(() => shootingOverview(measured, now));
    assert.deepEqual(overview, await raw.shootingOverview(db, now));
    const warmReads = {};
    for (const days of [1, 7, 28, 90]) {
        const expected = await raw.shootingReport(db, days, now);
        assert.deepEqual(await ready(() => shootingReport(measured, days, now)), expected);
        measured.clear();
        assert.deepEqual(await shootingReport(measured, days, now + 1000), expected);
        assert.equal(measured.rawReads.length, 0, 'Warm report touched raw game data');
        assert.ok(measured.rows <= 4, `Warm ${days}-day report read ${measured.rows} rows`);
        warmReads[days] = measured.rows;
    }
    measured.clear();
    assert.deepEqual(await shootingOverview(measured, now + 1000), overview);
    assert.equal(measured.rawReads.length, 0);
    assert.ok(measured.rows <= 4, `Warm overview read ${measured.rows} rows`);
    t.diagnostic(`D1 rows read, 1,250 visits: previous 90-day report ${rawRows}, warm overview ${measured.rows}, warm reports ${JSON.stringify(warmReads)}`);

    const tomorrow = Date.parse('2026-11-26T00:00:01Z');
    measured.clear();
    assert.deepEqual(await ready(() => shootingOverview(measured, tomorrow)), await raw.shootingOverview(db, tomorrow));
    assert.deepEqual(await ready(() => shootingReport(measured, 7, tomorrow)), await raw.shootingReport(db, 7, tomorrow));
    assert.equal(measured.rawReads.length, 0, 'Rolling the UTC window reread unchanged raw activity');
});

test('Shooting Blanks refresh incorporates late attribution and completed old games without rescanning earlier visit blocks', async t => {
    const db = await fixture(t);
    const measured = measure(db);
    await ready(() => shootingReport(measured, 28, now));
    await execute(db, `
        INSERT INTO visits VALUES ('new','p1','2026-11-25 23:48:00','ref.example');
        INSERT INTO visit_attribution SELECT player_id,id,'late tag','link','campaign' FROM visits WHERE id='v1200';
        INSERT INTO attempts VALUES (3,3,'2026-11-25 23:48:59');
        UPDATE games SET finished_at='2026-11-25 23:48:59',score=25,status='solved' WHERE id=3;
        INSERT INTO feedback VALUES ('new feedback',3,'2026-11-25 23:49:01','no','private');
    `);
    measured.clear();
    const later = now + 6*minute;
    const report = await ready(() => shootingReport(measured, 28, later));
    assert.deepEqual(report, await raw.shootingReport(db, 28, later));
    const visitReads = measured.rawReads.filter(r => /\bFROM\s+visits\b/i.test(r.sql));
    assert.ok(visitReads.length > 0);
    for (const r of visitReads) assert.ok(r.args.some(v => Number(v) >= 1000),
        'Updated last visit block must not scan unchanged first 1,000 visits');
    assert.deepEqual(await ready(() => shootingOverview(measured, later)), await raw.shootingOverview(db, later));

    // Revision guards protect events inserted after a source read and before publication.
    await db.prepare("INSERT INTO visits VALUES ('next','p1','2026-11-25 23:54:00',NULL)").run();
    let injected = false;
    measured.afterNextRawRead(async () => {
        injected = true;
        await db.prepare("INSERT INTO visits VALUES ('racing','new browser','2026-11-25 23:54:01',NULL)").run();
    });
    const rebuilding = later + 5*minute;
    await ready(() => shootingReport(measured, 28, rebuilding));
    assert.ok(injected);
    const settled = rebuilding + 5*minute;
    assert.deepEqual(await ready(() => shootingReport(measured, 28, settled)), await raw.shootingReport(db, 28, settled));
});


test('Shooting Blanks rolls back failed publication and prevents an expired builder overwriting a newer one', async t => {
    const db = await fixture(t);
    const measured = measure(db);
    await ready(() => shootingReport(measured, 28, now));
    const published = async () => {
        const [state, facts, cache] = await db.batch([
            db.prepare('SELECT generation,initial_ready FROM analytics_summary_state'),
            db.prepare('SELECT * FROM analytics_daily_summaries ORDER BY kind,part,day,piece'),
            db.prepare('SELECT * FROM analytics_report_cache ORDER BY days')
        ]);
        return [state.results, facts.results, cache.results];
    };
    const previous = await published();
    const later = now + 6*minute;
    await db.prepare("INSERT INTO visits VALUES ('new','p1','2026-11-25 23:48:00',NULL)").run();
    measured.failNextPublish();
    await assert.rejects(() => shootingReport(measured, 28, later), /CHECK constraint failed/i);
    assert.deepEqual(await published(), previous);
    const state = () => db.prepare('SELECT * FROM analytics_summary_state WHERE id = 1').first();
    assert.equal((await state()).lease_token, null);
    assert.ok(await db.prepare('SELECT 1 FROM analytics_dirty_parts').first());

    let newerGeneration;
    measured.afterNextRawRead(async () => {
        // Another Worker takes over after this builder's one-minute lease expires.
        await db.prepare("INSERT INTO visits VALUES ('during takeover','another browser','2026-11-25 23:53:05',NULL)").run();
        await ready(() => shootingReport(db, 28, later + 2*minute));
        newerGeneration = (await state()).generation;
    });
    const recovered = await ready(() => shootingReport(measured, 28, later));
    assert.deepEqual(recovered, await raw.shootingReport(db, 28, later));
    assert.ok(Number.isInteger(newerGeneration));
    assert.equal((await state()).generation, newerGeneration);
    assert.equal(await db.prepare('SELECT 1 FROM analytics_dirty_parts').first(), null);
});
