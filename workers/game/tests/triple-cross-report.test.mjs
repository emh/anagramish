import {test} from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {Miniflare} from 'miniflare';
import {tripleCounts, triplePeriodReport, tripleReport} from '../../analytics/server/triple-cross.mjs';

test('Triple Cross reports count UTC activity, visitors and finished-round averages across daily and practice puzzles', async t => {
    const dir = resolve('../analytics');
    const mf = new Miniflare({modules: true, modulesRoot: dir, scriptPath: resolve(dir,'dist/server/index.js'),
        compatibilityDate:'2026-08-01', d1Databases:['TRIPLECROSS_DB'], cf:false,
        bindings:{AUTH_MODE:'sites', ADMIN_EMAIL:'owner@example.test'}});
    t.after(() => mf.dispose());
    const db = await mf.getD1Database('TRIPLECROSS_DB');
    const statements = [
        `CREATE TABLE analytics_day_cache(kind TEXT NOT NULL,day TEXT NOT NULL,refreshed_at INTEGER NOT NULL,
            payload TEXT NOT NULL,PRIMARY KEY(kind,day)) WITHOUT ROWID`,
        'CREATE TABLE visits(visitor_id,page,referrer_host,visited_at)',
        'CREATE TABLE games(day,size,started_at,completed_at,moves,hints,elapsed_ms)',
        'CREATE TABLE practice_games(puzzle_id,size,started_at,completed_at,moves,hints,elapsed_ms)',
        'CREATE INDEX visit_time ON visits(visited_at)',
        'CREATE INDEX game_start ON games(started_at)',
        'CREATE INDEX game_finish ON games(completed_at) WHERE completed_at IS NOT NULL',
        'CREATE INDEX practice_start ON practice_games(started_at)',
        'CREATE INDEX practice_finish ON practice_games(completed_at) WHERE completed_at IS NOT NULL',
        'CREATE TABLE puzzles(id PRIMARY KEY,board)',
        'CREATE TABLE daily_puzzles(day,size,puzzle_id,PRIMARY KEY(day,size))',
        `INSERT INTO visits VALUES ('a','play',NULL,'2020-11-29 00:00:00'),('a','play',NULL,'2020-11-29 00:01:00'),
            ('b','home','example.org','2020-11-29 23:59:59')`,
        `INSERT INTO puzzles VALUES ('abc','{"bank":["CAT"]}')`,
        `INSERT INTO daily_puzzles VALUES ('2020-11-25',2,'abc')`,
        `INSERT INTO games VALUES ('2020-11-25',2,'2020-11-28 23:59:59','2020-11-29 00:00:00',8,0,30000),
            ('2020-11-25',2,'2020-11-29 12:00:00',NULL,18,3,90000)`,
        `INSERT INTO practice_games VALUES ('abc',3,'2020-11-29 12:00:00','2020-11-29 12:00:03',0,2,3000),
            ('abc',3,'2020-11-29 23:59:59','2020-11-30 00:00:00',12,4,6000)`
    ];
    await db.batch(statements.map(s => db.prepare(s)));
    const url = 'https://analytics.test/api/triplecross?date=2020-11-29';
    assert.equal((await mf.dispatchFetch(url)).status,403);
    const response = await mf.dispatchFetch(url,{headers:{'oai-authenticated-user-email':'owner@example.test'}});
    assert.equal(response.status,200);
    const report = await response.json();
    assert.deepEqual(report.summary,{day:'2020-11-29',visits:3,visitors:2,starts:3,finishes:2,avg_moves:4,avg_hints:1,avg_elapsed_ms:16500});
    assert.equal(report.daily.length,14);
    assert.equal(report.daily[1].starts,1);
    assert.equal(report.daily[1].avg_moves,null);
    assert.equal(report.puzzles.length,2);
    assert.deepEqual(report.puzzles[0],{mode:'daily',size:2,edition:'2020-11-25',number:578055,
        starts:1,finishes:1,avg_moves:8,avg_hints:0,avg_elapsed_ms:30000});
    assert.equal(report.puzzles[1].mode,'practice');
    assert.equal(report.puzzles[1].starts,2);
    assert.equal(report.puzzles[1].avg_moves,0);
    assert.deepEqual(report.pages[0],{page:'play',visits:2,visitors:1});
    assert.deepEqual(report.sources[0],{source:'Direct / unknown',visits:2,visitors:1});
    const period = await triplePeriodReport(db, '2020-11-30', 7, Date.parse('2020-12-01T00:00:00Z'));
    assert.equal(period.from, '2020-11-24');
    assert.deepEqual(period.puzzles.find(row => row.mode === 'practice'), {
        mode: 'practice', size: 3, edition: null, number: 578055, starts: 2, finishes: 2,
        avg_moves: 6, avg_hints: 3, avg_elapsed_ms: 4500
    });
    const current = await triplePeriodReport(db, '2020-11-29', 1, Date.parse('2020-11-29T12:04:59Z'));
    assert.equal(current.puzzles.some(row => row.mode === 'practice'), false, 'the current day uses the five-minute cutoff');
    const headers = {'oai-authenticated-user-email':'owner@example.test'};
    const rangeResponse = await mf.dispatchFetch('https://analytics.test/api/triplecross?days=28',{headers});
    assert.equal(rangeResponse.status, 200);
    assert.equal((await rangeResponse.json()).days, 28);
    for (const query of ['days=8','days=7&days=28','days=28&date=2020-11-29']) {
        assert.equal((await mf.dispatchFetch('https://analytics.test/api/triplecross?' + query,{headers})).status, 400);
    }
    const counts = await tripleCounts(db,'2020-11-28','2020-11-30');
    assert.deepEqual(counts.get('2020-11-29'),{visits:3,visitors:2,starts:3,finishes:2});
    assert.deepEqual(counts.get('2020-11-30'),{visits:0,visitors:0,starts:0,finishes:1});

    await t.test('overview and report reuse indexed snapshots, refresh live activity and finalize at midnight', async () => {
        const day = '2021-01-01';
        const now = Date.parse(day+'T23:52:00Z');
        const midnight = Date.parse('2021-01-02T00:00:00Z');
        const reportAt = time => tripleReport(db, day, time);
        await tripleCounts(db, day, day, now);
        await db.prepare("INSERT INTO visits VALUES ('a','home',NULL,?)").bind(day+' 23:54:00').run();
        const first = await reportAt(now+60_000);
        assert.equal(first.summary.visits, 0);
        assert.deepEqual(first.pages, []);

        // During a warm read there must be no prepared statement touching a game or visit.
        const cacheOnly = {prepare(sql) {
            assert.match(sql, /^SELECT .* FROM analytics_day_cache/);
            return db.prepare(sql);
        }};
        assert.deepEqual(await tripleReport(cacheOnly,day,now+120_000), first);
        assert.equal((await tripleCounts(cacheOnly,day,day,now+120_000)).get(day).visits, 0);

        const refreshed = await reportAt(now+360_001);
        assert.equal(refreshed.summary.visits, 1);
        assert.equal(refreshed.pages[0].visits, 1);
        await db.prepare("INSERT INTO visits VALUES ('b','home',NULL,?)").bind(day+' 23:59:59').run();
        const final = await reportAt(midnight);
        assert.equal(final.summary.visits, 2);
        assert.equal(final.pages[0].visitors, 2);
        assert.deepEqual(await tripleReport(cacheOnly,day,midnight+86400_000), final);
    });

    await t.test('a quiet refresh uses timestamp indexes and concurrent cold requests only aggregate once', async () => {
        const day = '2021-02-01';
        const now = Date.parse(day+'T12:00:00Z');
        await db.prepare(`WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n<1024)
            INSERT INTO visits SELECT n,'home',NULL,? FROM numbers`).bind(day+' 00:01:00').run();
        const reads = [];
        const measured = {prepare: sql => db.prepare(sql), async batch(statements) {
            const result = await db.batch(statements);
            reads.push(result.reduce((total, r) => total+r.meta.rows_read, 0));
            return result;
        }};
        const reports = await Promise.all([tripleCounts(measured,day,day,now), tripleCounts(measured,day,day,now)]);
        assert.ok(reports.every(rows => rows.get(day).visits === 1024));
        assert.equal(reads.filter(n => n >= 1024).length, 1);
        const first = await tripleReport(measured,day,now);
        reads.length = 0;
        assert.deepEqual(await tripleReport(measured,day,now+600_000), first);
        assert.equal(reads.length,2);
        assert.ok(reads.every(n => n < 50), 'a quiet refresh scanned the earlier visits');
    });
});
