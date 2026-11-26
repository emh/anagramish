import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {shootingOverview, shootingReport, shootingFeedback} from '../../analytics/server/shooting-blanks.mjs';

const now = Date.parse('2026-11-25T12:00:00Z');

function database(t) {
    const sqlite = new DatabaseSync(':memory:');
    t.after(() => sqlite.close());
    // These are the columns the dashboard reads from the Shooting Blanks game.
    sqlite.exec(`
        CREATE TABLE visits (id TEXT, player_id TEXT, visited_at TEXT, referrer_host TEXT,
            PRIMARY KEY(player_id, id));
        CREATE TABLE visit_attribution (player_id TEXT, visit_id TEXT, source TEXT, medium TEXT, campaign TEXT,
            PRIMARY KEY(player_id, visit_id));
        CREATE TABLE puzzles (id INTEGER PRIMARY KEY, phrase TEXT);
        CREATE TABLE games (id INTEGER PRIMARY KEY, day TEXT, slot TEXT, puzzle_id INTEGER,
            started_at TEXT, finished_at TEXT, score INTEGER, status TEXT);
        CREATE TABLE attempts (game_id INTEGER, attempted_at TEXT);
        CREATE TABLE feedback (id TEXT PRIMARY KEY, game_id INTEGER, created_at TEXT, heard_before TEXT, comment TEXT);
    `);
    sqlite.exec(readFileSync(new URL('./fixtures/shooting-cache-schema.sql', import.meta.url), 'utf8'));
    const db = {
        prepare(sql) {
            const statement = sqlite.prepare(sql);
            let params = [];
            return {
                bind(...values) {
                    params = /\?\d/.test(sql) ? [Object.fromEntries(values.map((v, i) => ['?' + (i+1), v]))] : values;
                    return this;
                },
                first: () => statement.get(...params) ?? null,
                all: () => ({results: statement.all(...params).map(row => ({...row}))}),
                run: () => statement.run(...params)
            };
        },
        batch: statements => statements.map(statement => statement.all())
    };
    return {sqlite, db};
}

test('overview uses the actual UTC date for each visit, start, guess, finish and feedback response', async t => {
    const {sqlite, db} = database(t);
    sqlite.exec(`
        INSERT INTO puzzles VALUES (1, 'first phrase'), (2, 'second phrase');
        INSERT INTO visits VALUES
            ('v1', 'p1', '2026-11-24 09:00:00', NULL),
            ('v2', 'p3', '2026-11-24 10:00:00', NULL),
            ('v3', 'p1', '2026-11-25 00:00:00', 'old.example'),
            ('v4', 'p1', '2026-11-25 08:00:00', 'ref.example'),
            ('v3', 'p2', '2026-11-25 09:00:00', NULL),
            ('v5', 'p4', '2026-11-26 00:00:00', NULL);
        INSERT INTO visit_attribution VALUES ('p1', 'v4', 'newsletter', 'email', 'launch');
        INSERT INTO games VALUES
            (1, '2026-11-20', 'daily', 1, '2026-11-24 23:59:00', '2026-11-25 00:02:00', 100, 'solved'),
            (2, '2026-11-25', 'practice-uuid', 2, '2026-11-25 09:00:00', '2026-11-25 09:01:00', 0, 'revealed'),
            (3, '2026-11-22', 'daily', 1, '2026-11-25 10:00:00', NULL, NULL, 'playing');
        INSERT INTO attempts VALUES
            (1, '2026-11-24 23:59:50'), (1, '2026-11-25 00:02:00'),
            (2, '2026-11-25 09:00:10'), (3, '2026-11-25 10:01:00');
        INSERT INTO feedback VALUES
            ('a', 1, '2026-11-25 00:03:00', 'yes', ''),
            ('b', 2, '2026-11-25 09:02:00', 'no', 'New to me'),
            ('c', NULL, '2026-11-25 11:00:00', NULL, 'General comment');
    `);
    const {day, ...counts} = await shootingOverview(db, now);
    assert.equal(day, '2026-11-25');
    assert.deepEqual(counts, {starts: 2, attempts: 3, finishes: 2, solved: 1, revealed: 1,
        avg_score: 50, avg_seconds: 120, heard_yes: 1, heard_no: 1, feedback: 3, visits: 3, visitors: 2});
    const report = await shootingReport(db, 1, now);
    assert.deepEqual(report.summary, counts);
    assert.deepEqual(report.daily, [{day, ...counts}]);
    assert.deepEqual(report.modes.map(r => [r.mode, r.starts, r.attempts, r.finishes, r.avg_score, r.avg_seconds]), [
        ['daily', 1, 2, 1, 100, 180], ['practice', 1, 1, 1, 0, 60]
    ]);
    assert.deepEqual(report.sources.map(r => [r.source, r.medium, r.campaign, r.visits, r.visitors]), [
        ['Direct / unknown', '', '', 1, 1], ['newsletter', 'email', 'launch', 1, 1], ['old.example', '', '', 1, 1]
    ]);
    assert.deepEqual(report.phrases.map(r => [r.phrase, r.attempts, r.heard_yes, r.heard_no]), [
        ['first phrase', 2, 1, 0], ['second phrase', 1, 0, 1]
    ]);
    const {items} = await shootingFeedback(db, 1, now);
    assert.deepEqual(items.map(r => [r.phrase, r.mode, r.heard_before, r.comment]), [
        [null, null, null, 'General comment'], ['second phrase', 'practice', 'no', 'New to me']
    ]);
    const week = await shootingReport(db, 7, now);
    assert.deepEqual([week.from, week.days, week.daily.length], ['2026-11-19', 7, 7]);
    assert.deepEqual([week.summary.visits, week.summary.visitors, week.summary.starts, week.summary.attempts], [5, 3, 3, 4]);
    assert.deepEqual([week.daily[0].visits, week.daily[0].avg_seconds], [0, null]);
});

test('empty databases return zero counts, null averages and a complete UTC calendar', async t => {
    const {db} = database(t);
    const earlier = Date.parse('2026-01-01T00:00:00Z');
    const home = await shootingOverview(db, earlier);
    assert.equal(home.day, '2026-01-01');
    assert.equal(home.visitors, 0);
    assert.equal(home.avg_score, null);
    for (const [days, expected] of [[1, 1], [7, 7], [28, 28], ['90', 90], [100000, 28]]) {
        const report = await shootingReport(db, days, earlier);
        assert.equal(report.days, expected);
        assert.equal(report.daily.length, expected);
        assert.equal(report.daily.at(-1).day, home.day);
        assert.deepEqual(report.modes.map(r => [r.mode, r.finishes, r.avg_score]), [
            ['daily', 0, null], ['practice', 0, null]
        ]);
        assert.ok(!('comments' in report));
        assert.deepEqual((await shootingFeedback(db, days, earlier)).items, []);
    }
});

test('limits comments and grouped dimensions without dropping activity from totals', async t => {
    const {sqlite, db} = database(t);
    sqlite.exec(`
        WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<51)
        INSERT INTO puzzles SELECT i, 'phrase' || i FROM n;
        INSERT INTO games SELECT id, '2026-11-25', 'daily', id, '2026-11-25 08:00:00', NULL, NULL, 'playing' FROM puzzles;
        INSERT INTO feedback SELECT printf('%02d', id), id, '2026-11-25 09:00:00', NULL, 'comment' || id FROM puzzles;
        INSERT INTO visits SELECT 'visit' || id, 'p1', '2026-11-25 08:00:00', 'ref' || id FROM puzzles;
    `);
    const report = await shootingReport(db, 1, now);
    const first = await shootingFeedback(db, 1, now);
    assert.equal(first.items.length, 30);
    assert.equal(first.items[0].comment, 'comment51');
    const next = await shootingFeedback(db, 1, now, first.next_cursor);
    assert.equal(next.items.length, 21);
    assert.equal(next.items[0].comment, 'comment21');
    assert.equal(next.next_cursor, null);
    for (const cursor of ['bad json', '{}', 'null', '123', '["2020-01-01 00:00:00", "x"]']) {
        assert.equal((await shootingFeedback(db, 1, now, cursor)).status, 400);
    }
    assert.equal(report.phrases.length, 50);
    assert.equal(report.sources.length, 50);
    assert.deepEqual([report.summary.starts, report.summary.feedback, report.summary.visits, report.summary.visitors], [51, 51, 51, 1]);
});
