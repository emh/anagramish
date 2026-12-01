import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import worker from '../dist/server/index.js';

test('signed guesses work without D1 while legacy guesses and completion use the saved session', async t => {
    const sqlite = new DatabaseSync(':memory:');
    t.after(() => sqlite.close());
    sqlite.exec(readFileSync(new URL('../drizzle/0000_normal_anita_blake.sql', import.meta.url), 'utf8'));
    const DB = {
        prepare(sql) {
            const stmt = sqlite.prepare(sql);
            return {bind: (...args) => ({first: () => stmt.get(...args), run: () => stmt.run(...args)})};
        },
        batch(statements) {
            sqlite.exec('BEGIN');
            try {
                const results = statements.map(stmt => stmt.run());
                sqlite.exec('COMMIT');
                return results;
            } catch (error) {
                sqlite.exec('ROLLBACK');
                throw error;
            }
        }
    };
    const env = {TRAFFIC_ENV: 'production', PLAYER_SIGNING_KEY: 'test-secret-for-signed-guess-validation', DB};
    const call = (path, body, playerToken, bindings = env) => worker.fetch(new Request('https://game.test/api/' + path, {
        method: body ? 'POST' : 'GET',
        headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + (playerToken ?? '')},
        body: JSON.stringify(body)
    }), bindings, {waitUntil() {}});
    const player = (await (await call('config')).json()).playerToken;
    const other = (await (await call('config')).json()).playerToken;
    const id = crypto.randomUUID();
    const start = {id, mode: 'practice', hard: true, savedPair: ['caulk', 'horse']};
    const {guessToken} = await (await call('start', start, player)).json();
    assert.equal(typeof guessToken, 'string');
    const resumed = await (await call('start', {...start, savedPair: ['sleep', 'chart']}, player)).json();
    assert.equal(resumed.guessToken, guessToken);
    assert.deepEqual(resumed.pair, start.savedPair);

    const guess = {id, guessToken, words: ['lacks']};
    const withoutDB = {...env, DB: undefined};
    const check = (changes, owner = player) => call('guess', {...guess, ...changes}, owner, withoutDB);
    assert.deepEqual(await (await check({})).json(), {valid: true});
    for (const words of [['zzzzz'], ['horse'], ['lacks', 'slack']]) {
        assert.equal((await (await check({words})).json()).valid, false);
    }
    assert.equal((await check({}, other)).status, 403);
    assert.equal((await check({id: crypto.randomUUID()})).status, 403);
    for (const forged of [guessToken.replace('.caulk.', '.sleep.'), guessToken.replace('.1.', '.0.'), player, null]) {
        assert.equal((await check({guessToken: forged})).status, 403);
    }
    assert.deepEqual(await (await call('guess', {id, words: guess.words}, player)).json(), {valid: true});
    const completion = {...guess, words: ['lacks','hacks','shake','share'], seconds: 20, mistakes: 0};
    assert.equal((await (await call('complete', completion, player)).json()).saved, true);
    assert.equal(sqlite.prepare('SELECT seconds FROM sessions WHERE id=?').get(id).seconds, 20);
    sqlite.prepare('DELETE FROM sessions WHERE id=?').run(id);
    assert.equal((await call('complete', completion, player)).status, 404);
});
