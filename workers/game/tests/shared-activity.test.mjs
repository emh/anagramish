import {readFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Miniflare} from 'miniflare';
import {activityReport, anagramishWords} from '../../analytics/server/activity.mjs';

test('shared activity uses distinct browsers, UTC events, visit attribution, and successful finishes', async t => {
    const bindings = ['DB', 'SHOOTING_DB', 'TRIPLECROSS_DB', 'ANAGRAMISH_GAME_DB'];
    const worker = new Miniflare({modules: true, script: 'export default {}', d1Databases: bindings});
    t.after(() => worker.dispose());
    const [DB, SHOOTING_DB, TRIPLECROSS_DB, game] = await Promise.all(bindings.map(name => worker.getD1Database(name)));
    await DB.prepare(await readFile(new URL('../../analytics/drizzle/0007_activity_cache.sql', import.meta.url), 'utf8')).run();
    const write = (db, sql) => db.batch(sql.map(statement => db.prepare(statement)));
    await Promise.all([
        write(DB, [
            'CREATE TABLE events(environment,day,kind,mode,player,source,referrer,medium,campaign,country,region,occurred_at INTEGER NOT NULL DEFAULT 0)',
            `INSERT INTO events(environment,day,kind,mode,player,source,referrer,medium,campaign,country,region) VALUES
             ('production','2026-10-01','game_play','practice','old',NULL,NULL,NULL,NULL,NULL,NULL),
             ('production','2026-11-23','game_play','daily','old',NULL,NULL,NULL,NULL,NULL,NULL),
             ('production','2026-11-24','game_play','practice','fresh',NULL,NULL,NULL,NULL,NULL,NULL),
             ('production','2026-11-29','game_play','daily','fresh',NULL,NULL,NULL,NULL,NULL,NULL),
             ('production','2026-11-20','visit',NULL,'a',NULL,NULL,NULL,NULL,NULL,NULL),
             ('production','2026-12-01','visit',NULL,'a','email','site.test','newsletter','launch','CA','British Columbia'),
             ('production','2026-12-02','visit',NULL,'a',NULL,'reddit.test',NULL,NULL,'CA','British Columbia'),
             ('production','2026-12-01','game_start','daily','a',NULL,NULL,NULL,NULL,NULL,NULL),
             ('production','2026-12-01','game_play','daily','a',NULL,NULL,NULL,NULL,NULL,NULL),
             ('production','2026-12-02','game_complete','daily','a',NULL,NULL,NULL,NULL,NULL,NULL),
             ('preview','2026-12-02','visit',NULL,'b',NULL,NULL,NULL,NULL,NULL,NULL)`
        ]),
        write(SHOOTING_DB, [
            'CREATE TABLE visits(id,player_id,referrer_host,visited_at)',
            'CREATE TABLE visit_attribution(visit_id,player_id,source,medium,campaign)',
            'CREATE TABLE visit_locations(visit_id,player_id,country,region)',
            'CREATE TABLE games(player_id,started_at,finished_at,status,score)',
            "INSERT INTO visits VALUES ('a','a','site.test','2026-11-20 00:00:00'),('b','a',NULL,'2026-12-01 10:00:00')",
            "INSERT INTO visit_attribution VALUES ('b','a','forum','social',NULL)",
            "INSERT INTO visit_locations VALUES ('b','a','US','Oregon')",
            `INSERT INTO games VALUES
             ('a','2026-11-30 23:59:59','2026-12-01 00:00:00','solved',20),
             ('a','2026-12-01 00:00:00','2026-12-01 00:12:00','revealed',0),
             ('a','2026-12-01 00:10:30','2026-12-01 00:11:00','solved',0)`
        ]),
        write(TRIPLECROSS_DB, [
            'CREATE TABLE visits(visit_id,visitor_id,referrer_host,visited_at)',
            'CREATE TABLE games(visitor_id,started_at,completed_at)',
            'CREATE TABLE practice_games(visitor_id,started_at,completed_at)',
            "INSERT INTO visits VALUES ('c','a','reddit.test','2026-12-02 00:00:00')",
            "INSERT INTO games VALUES ('a','2026-12-01 23:59:59','2026-12-02 00:00:00')",
            "INSERT INTO practice_games VALUES ('a','2026-12-02 00:00:00','2026-12-02 00:01:00')"
        ]),
        write(game, [
            'CREATE TABLE sessions(pair,mode,hard,started_at,completed_at,seconds)',
            `INSERT INTO sessions VALUES ('["stone","stare"]','practice',1,${Date.parse('2026-12-01')},${Date.parse('2026-12-02')},45),
              ('["stone","stare"]','practice',1,${Date.parse('2026-11-01')},${Date.parse('2026-12-02')},75)`
        ])
    ]);
    const reads = {weekly: 0, reports: 0};
    function observed(db) {
        return {
            prepare(sql) {
                if (sql.includes('player_weeks AS')) reads.weekly++;
                if (sql.includes('WITH visit_events AS')) reads.reports++;
                return db.prepare(sql);
            },
            batch: statements => db.batch(statements)
        };
    }
    const env = {DB: observed(DB), SHOOTING_DB: observed(SHOOTING_DB), TRIPLECROSS_DB: observed(TRIPLECROSS_DB)};
    const today = '2026-12-02';
    const concurrent = await Promise.all(Array.from({length: 3}, () => activityReport(env, {today, days: 7})));
    const report = await activityReport(env, {today, days: 7});
    for (const response of concurrent) {
        if (!response.pending) assert.deepEqual(response, report);
    }
    assert.deepEqual(report.games.anagramish && Object.fromEntries(['visits','visitors','starts','finishes']
        .map(key => [key, report.games.anagramish[key]])), {visits: 2, visitors: 1, starts: 1, finishes: 1});
    assert.ok(report.games.anagramish.sources.some(row => row.source === 'email'));
    assert.deepEqual(report.games.anagramish.locations, [{country: 'CA', region: 'British Columbia', visits: 2, visitors: 1}]);
    assert.deepEqual(report.games.shootingblanks.locations, [{country: 'US', region: 'Oregon', visits: 1, visitors: 1}]);
    assert.equal(report.games.shootingblanks.finishes, 1);
    assert.equal(report.games.triplecross.finishes, 2);
    assert.equal(report.games.triplecross.locations[0].country, 'Unknown');
    assert.equal(report.games.triplecross.sources[0].source, 'reddit.test');
    assert.equal(report.games.shootingblanks.trend.at(-1).day, '2026-12-01');
    assert.equal(report.games.anagramish.trend.length, 7);
    assert.equal(report.games.anagramish.trend.at(-1).average, (7 + 5) / 28);

    assert.deepEqual(report.games.anagramish.weeks, [{week: '2026-11-23', newPlayers: 1, returningPlayers: 1}]);

    assert.deepEqual(reads, {weekly: 3, reports: 3});
    assert.deepEqual(await activityReport(env, {today, days: 7}), report);
    assert.deepEqual(reads, {weekly: 3, reports: 3});
    for (const days of [28, 90]) {
        const other = await activityReport(env, {today, days});
        assert.deepEqual(other.games.anagramish.weeks.at(-1), report.games.anagramish.weeks.at(-1));
    }
    assert.deepEqual(reads, {weekly: 3, reports: 9});
    await DB.prepare("UPDATE analytics_activity_cache SET expires_at=0 WHERE key LIKE '%/period/7'").run();
    assert.deepEqual(await activityReport(env, {today, days: 7}), report);
    assert.deepEqual(reads, {weekly: 3, reports: 12});

    const day = await activityReport(env, {today, date: '2026-12-01'});
    assert.deepEqual(await activityReport(env, {today, date: '2026-12-01'}), day);
    assert.deepEqual(reads, {weekly: 3, reports: 15});
    assert.equal(day.games.triplecross.finishes, 0);
    assert.equal(day.games.shootingblanks.starts, 2);
    assert.equal(day.games.shootingblanks.finishes, 1);
    assert.equal(day.games.anagramish.finishes, 0);
    assert.deepEqual((await anagramishWords(game, today, 7)).rows,
        [{start_word: 'stone', end_word: 'stare', mode: 'practice', hard: 1, starts: 1, finishes: 2, avg_seconds: 60}]);

    await write(DB, [
        `INSERT INTO events(environment,day,kind,mode,player,source,referrer,medium,campaign,country,region) VALUES
         ('production','2026-12-02','visit',NULL,'c',' Playin ',NULL,'directory','one',NULL,NULL),
         ('production','2026-12-02','visit',NULL,'c','https://www.playlin.io/game/word','site.test','referral','two',NULL,NULL),
         ('production','2026-12-02','visit',NULL,'d','other-tag','https://playlin.io/apps/word?ref=home',NULL,'three',NULL,NULL),
         ('production','2026-12-02','visit',NULL,'c',NULL,'www.playlin.io',NULL,NULL,NULL,NULL),
         ('production','2026-12-02','visit',NULL,'c',NULL,'playlin.io.example.test',NULL,NULL,NULL,NULL)`
    ]);
    const normalized = (await activityReport(env, {today, date: today})).games.anagramish.sources;
    assert.deepEqual(normalized[0], {source: 'playlin', visits: 4, visitors: 2});
    assert.ok(normalized.some(row => row.source === 'playlin.io.example.test'));
    await write(TRIPLECROSS_DB, [
        'CREATE TABLE visit_attribution(visitor_id,visit_id,source,medium,campaign,country,region)',
        "INSERT INTO visit_attribution VALUES ('a','c','reddit','social','launch','CA','British Columbia')"
    ]);
    await DB.prepare("DELETE FROM analytics_activity_cache WHERE key LIKE '%/day/2026-12-02'").run();
    const attributed = await activityReport(env, {today, date: today});
    assert.equal(attributed.games.triplecross.sources[0].source, 'reddit');
    assert.equal(attributed.games.triplecross.locations[0].country, 'CA');

    // A source or region below one game's top 50 still needs an accurate pivot cell.
    await write(DB, [`WITH RECURSIVE series(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM series WHERE n<51)
        INSERT INTO events(environment,day,kind,player,source,country,region)
        SELECT 'production','2026-12-02','visit','a','source-' || n,'US','region-' || n FROM series`]);
    await DB.prepare("DELETE FROM analytics_activity_cache WHERE key LIKE '%/day/2026-12-02'").run();
    const complete = (await activityReport(env, {today, date: today})).games.anagramish;
    assert.equal(complete.sources.filter(row => row.source.startsWith('source-')).length, 51);
    assert.equal(complete.locations.filter(row => row.country === 'US').length, 51);

    const previousWeekReads = reads.weekly;
    const arrivalDay = '2026-12-12';
    const sequence = [
        ['2026-12-11 23:58:00', 'one', 'old.reddit.com'],
        ['2026-12-12 00:01:00', 'one', 'internal'],
        ['2026-12-12 00:02:00', 'one', 'internal'],
        ['2026-12-12 00:02:00', 'one', 'google.com', 'newsletter'],
        ['2026-12-12 00:02:00', 'one', 'internal'],
        ['2026-12-12 00:09:00', 'one', 'www.wordleverse.net'],
        ['2026-12-12 00:39:00', 'one', 'internal'],
        ['2026-12-12 00:39:01', 'one', 'internal'],
        ['2026-12-12 00:40:00', 'two', 'internal'],
        ['2026-12-12 01:00:00', 'two', 'reddit.com'],
        ['2026-12-12 01:01:00', 'two', 'internal']
    ];
    const anagramVisits = [], shootingVisits = [], tripleVisits = [];
    for (const [index, [time, player, referrer, tag = null]] of sequence.entries()) {
        const visit = 'arrival-' + index;
        anagramVisits.push(DB.prepare(`INSERT INTO events(environment,day,occurred_at,kind,player,source,referrer)
            VALUES ('production',?,?,'visit',?,?,?)`).bind(time.slice(0,10),
            Date.parse(time.replace(' ','T') + 'Z'), player, tag, referrer === 'internal' ? 'anagramish.com' : referrer));
        shootingVisits.push(SHOOTING_DB.prepare('INSERT INTO visits VALUES (?,?,?,?)').bind(
            visit, player, referrer === 'internal' ? null : referrer, time));
        tripleVisits.push(TRIPLECROSS_DB.prepare('INSERT INTO visits VALUES (?,?,?,?)').bind(
            visit, player, referrer === 'internal' ? 'emh.io' : referrer, time));
        if (tag) {
            shootingVisits.push(SHOOTING_DB.prepare('INSERT INTO visit_attribution(visit_id,player_id,source) VALUES (?,?,?)')
                .bind(visit, player, tag));
            tripleVisits.push(TRIPLECROSS_DB.prepare('INSERT INTO visit_attribution(visit_id,visitor_id,source) VALUES (?,?,?)')
                .bind(visit, player, tag));
        }
    }
    await Promise.all([DB.batch(anagramVisits), SHOOTING_DB.batch(shootingVisits), TRIPLECROSS_DB.batch(tripleVisits)]);
    for (const params of [{date: arrivalDay}, {days: 7}]) {
        const result = await activityReport(env, {today: arrivalDay, ...params});
        for (const game of Object.values(result.games)) {
            const sources = Object.fromEntries(game.sources.map(row => [row.source, [row.visits, row.visitors]]));
            assert.deepEqual(sources, {
                reddit: [params.date ? 4 : 5, 2], newsletter: [2, 1], wordleverse: [2, 1], 'Direct / unknown': [2, 2]
            });
            assert.equal(game.visits, params.date ? 10 : 11);
            assert.equal(game.visitors, 2);
        }
    }
    assert.equal(reads.weekly, previousWeekReads + 3, 'new UTC week rebuilds each weekly snapshot');
});
