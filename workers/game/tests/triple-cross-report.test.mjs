import {test} from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {Miniflare} from 'miniflare';
import {tripleCounts} from '../../analytics/server/triple-cross.mjs';

test('Triple Cross reports count UTC activity, visitors and finished-round averages across daily and practice puzzles', async t => {
    const dir = resolve('../analytics');
    const mf = new Miniflare({modules: true, modulesRoot: dir, scriptPath: resolve(dir,'dist/server/index.js'),
        compatibilityDate:'2026-08-01', d1Databases:['TRIPLECROSS_DB'], cf:false,
        bindings:{AUTH_MODE:'sites', ADMIN_EMAIL:'owner@example.test'}});
    t.after(() => mf.dispose());
    const db = await mf.getD1Database('TRIPLECROSS_DB');
    const statements = [
        'CREATE TABLE visits(visitor_id,page,referrer_host,visited_at)',
        'CREATE TABLE games(day,size,started_at,completed_at,moves,hints,elapsed_ms)',
        'CREATE TABLE practice_games(puzzle_id,size,started_at,completed_at,moves,hints,elapsed_ms)',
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
    const counts = await tripleCounts(db,'2020-11-28','2020-11-30');
    assert.deepEqual(counts.get('2020-11-29'),{visits:3,visitors:2,starts:3,finishes:2});
    assert.deepEqual(counts.get('2020-11-30'),{visits:0,visitors:0,starts:0,finishes:1});
});
