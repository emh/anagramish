import assert from 'node:assert/strict';

export async function run(page, baseURL = 'http://127.0.0.1:4173') {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {writeText: async text => {window.copiedShare = text;}}});
        Object.defineProperty(navigator, 'canShare', {configurable: true, value: () => window.useNativeShare === true});
        Object.defineProperty(navigator, 'share', {configurable: true, value: async data => {window.nativeShare = data.text;}});
    });
    await page.goto(baseURL);
    await page.waitForFunction(() => document.querySelector('#play')?.disabled === false);

    const checkDifficulty = async (difficulty, screen = 'finish') => {
        assert.ok(Number.isInteger(difficulty) && difficulty >= 1 && difficulty <= 5);
        const stars = page.getByRole('img', {name: `${difficulty} out of 5 for difficulty`, exact: true});
        await stars.waitFor();
        if (screen === 'play') {
            assert.equal(await stars.textContent(), '⭐⭐⭐⭐⭐');
            assert.equal((await stars.locator('.white-stars').allTextContents()).join(''), '⭐'.repeat(5 - difficulty));
            assert.doesNotMatch(await page.locator('main').innerText(), /\bdifficulty\b/i);
        } else {
            assert.equal(await stars.textContent(), '⭐'.repeat(difficulty));
            assert.equal(await stars.locator('.white-stars').count(), 0);
            const stats = page.locator('#finish-stats');
            assert.deepEqual((await stats.locator('dt').allTextContents()).slice(-2), ['Style:', 'Difficulty:']);
            assert.equal(await stats.locator('dd').last().locator('#difficulty-rating').count(), 1);
            const styleBox = await stats.getByText('Style:', {exact: true}).boundingBox();
            const labelBox = await stats.getByText('Difficulty:', {exact: true}).boundingBox();
            const starsBox = await stars.boundingBox();
            assert.ok(labelBox.y >= styleBox.y + styleBox.height, 'Difficulty appears below Style');
            assert.ok(starsBox.x >= labelBox.x + labelBox.width && starsBox.y < labelBox.y + labelBox.height
                && labelBox.y < starsBox.y + starsBox.height, 'Stars appear alongside their label');
        }
        return stars;
    };
    // Start a daily puzzle through the real API and check the value the player sees.
    for (const viewport of [{width: 375, height: 667}, {width: 320, height: 568}]) {
        await page.setViewportSize(viewport);
        const dailyStart = page.waitForResponse(response => new URL(response.url()).pathname === '/api/start');
        await page.getByRole('button', {name: 'Play', exact: true}).click();
        const daily = await (await dailyStart).json();
        const dailyStars = await checkDifficulty(daily.difficulty, 'play');
        const boardBox = await page.locator('.board.interactive').boundingBox();
        const starsBox = await dailyStars.boundingBox();
        assert.ok(starsBox.y + starsBox.height <= boardBox.y, 'Difficulty appears above the board');
        assert.ok(await dailyStars.evaluate(el => {
            const {x, y, width, height} = el.getBoundingClientRect();
            return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
        }), `Initial stars are visible at ${viewport.width} × ${viewport.height}`);
        await page.getByRole('button', {name: 'Home', exact: true}).click();
    }

    const seed = async ({legacy = false, hard = false, pair = ['caulk', 'horse'], puzzleNumber = 73,
        solutionCount = 53770, words = ['lacks', 'hacks', 'shake', 'share']} = {}) => {
        await page.evaluate(({legacy, hard, pair, puzzleNumber, solutionCount, words}) => {
            const d = new Date();
            const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
            const game = {pair, puzzleNumber, numSeconds: 42, mistakes: 0};
            Object.assign(game, legacy ? {pair: ['caulk', 'horse', '73'], finished: true, words: ['caulk', ...words, 'horse']}
                : {version: 2, state: 'finished', words, solutionCount, difficulty: 2}); // Prior scale gave this puzzle two stars.
            localStorage.setItem('history', JSON.stringify({[date]: game}));
            localStorage.setItem('hard-mode', String(hard));
        }, {legacy, hard, pair, puzzleNumber, solutionCount, words});
        await page.reload();
        await page.waitForFunction(() => document.querySelector('#play')?.disabled === false);
        await page.getByRole('button', {name: 'Play', exact: true}).click();
        await page.locator('#style-rating').waitFor();
    };

    // Catalog lookup for synthetic saves from before counts were cached on-device.
    const puzzleRoute = '**/api/puzzle?date=*';
    let lookups = 0;
    await page.route(puzzleRoute, route => {
        lookups++;
        return route.fulfill({json: {pair: ['caulk', 'horse'], puzzleNumber: 73, solutionCount: 53770, difficulty: 1}});
    });
    await seed();
    assert.equal(await page.locator('#style-rating').textContent(), '💅💅💅');
    await checkDifficulty(1);
    assert.equal(lookups, 0);
    assert.equal(await page.locator('.stats').getByText('Style:', {exact: true}).count(), 1);
    assert.equal(await page.locator('#style-rating').getAttribute('aria-label'), '3 out of 5 for style');
    await page.getByRole('button', {name: 'Copy', exact: true}).click();
    const copied = await page.evaluate(() => window.copiedShare);
    assert.match(copied, /^Anagramish \d{4}\.\d{2}\.\d{2}\n#73 in 00:42\n/);
    assert.deepEqual(copied.split('\n').slice(2, -2), ['🟦🟦🟦🟦🟧', '🟧🟦🟦🟦🟧', '🟧🟧🟦🟦🟧', '🟧🟧🟦🟧🟧']);
    assert.equal(copied.split('\n').at(-2), '⭐');
    assert.doesNotMatch(copied, /\bdifficulty\b/i);
    assert.equal(copied.split('\n').at(-1), '💅💅💅');
    await page.evaluate(() => {window.copiedShare = null;});
    await page.getByRole('button', {name: 'Share', exact: true}).click();
    assert.equal(await page.evaluate(() => window.copiedShare), copied);
    await page.evaluate(() => {window.useNativeShare = true;});
    await page.getByRole('button', {name: 'Share', exact: true}).click();
    assert.equal(await page.evaluate(() => window.nativeShare), copied);

    // RODEO → ANVIL has 22,167 shortest solutions and earns two gold stars.
    await seed({pair: ['rodeo', 'anvil'], puzzleNumber: 92278, solutionCount: 22167, words: ['drone', 'anode', 'laden', 'navel']});
    await checkDifficulty(2);
    await page.getByRole('button', {name: 'Copy', exact: true}).click();
    assert.equal((await page.evaluate(() => window.copiedShare)).split('\n').at(-2), '⭐⭐');

    await seed({legacy: true, hard: true});
    await checkDifficulty(1);
    assert.equal(lookups, 1);
    assert.equal(await page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('history')))[0].solutionCount), 53770);
    assert.equal(await page.locator('#style-rating').textContent(), '💅💅💅');
    await page.getByRole('button', {name: 'Copy', exact: true}).click();
    const hardShare = await page.evaluate(() => window.copiedShare);
    assert.match(hardShare, /#73 in 00:42 💪\n/);
    assert.equal(hardShare.split('\n').at(-2), '⭐');
    assert.equal(hardShare.split('\n').at(-1), '💅💅💅');
    await seed({solutionCount: null});
    await checkDifficulty(1);
    assert.equal(lookups, 2);
    assert.equal(await page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('history')))[0].solutionCount), 53770);
    await page.unroute(puzzleRoute);

    for (const unavailableRating of [
        {json: {pair: ['sleep', 'chart'], puzzleNumber: 0, solutionCount: 936335, difficulty: 1}},
        {status: 503, json: {error: 'Service temporarily unavailable.'}}
    ]) {
        await page.route(puzzleRoute, route => route.fulfill(unavailableRating));
        const lookup = page.waitForResponse(response => new URL(response.url()).pathname === '/api/puzzle');
        await seed({solutionCount: null});
        await lookup;
        await page.getByRole('button', {name: 'Copy', exact: true}).click();
        assert.equal(await page.locator('#difficulty-rating').count(), 0);
        assert.equal(await page.getByText('Difficulty:', {exact: true}).count(), 0);
        assert.equal(await page.evaluate(() => /[⭐☆]/u.test(window.copiedShare)), false);
        await page.unroute(puzzleRoute);
    }

    await seed({words: ['lacks', 'hacks', 'shack', 'shake', 'share']});
    const longerScore = await page.locator('#style-rating').textContent();
    assert.equal(longerScore, '💅');
    assert.equal(await page.locator('.board .cell').count(), 35);
    await page.getByRole('button', {name: 'Copy', exact: true}).click();
    const longerShare = await page.evaluate(() => window.copiedShare);
    assert.equal(longerShare.split('\n').at(-1), longerScore);
    assert.equal(longerShare.split('\n').at(-2), '⭐');
    assert.equal(longerShare.split('\n').length, 9);

    for (const words of [['backs', 'hacks', 'shake', 'share'], ['lacks', 'backs', 'hacks', 'shake', 'share']]) {
        await seed({words});
        assert.equal(await page.locator('#style-rating').textContent(), '0/5');
        assert.equal(await page.locator('#style-rating').getAttribute('aria-label'), '0 out of 5 for style');
        await page.getByRole('button', {name: 'Copy', exact: true}).click();
        const zeroStyleShare = await page.evaluate(() => window.copiedShare);
        assert.doesNotMatch(zeroStyleShare, /0\/5|💅|\n$/u);
        assert.equal(zeroStyleShare.split('\n').at(-1), '⭐');
        assert.equal(zeroStyleShare.split('\n').length, words.length + 3);
        await page.evaluate(() => {window.useNativeShare = true;});
        await page.getByRole('button', {name: 'Share', exact: true}).click();
        assert.equal(await page.evaluate(() => window.nativeShare), zeroStyleShare);
    }

    // A rated hard-mode pattern still receives its observed score in both modes.
    for (const hard of [false, true]) {
        await seed({hard, pair: ['bbbbb', 'ooooo'], words: ['bbbbo', 'bbboo', 'bbooo', 'boooo']});
        assert.equal(await page.locator('#style-rating').textContent(), '💅💅💅💅💅');
        await page.getByRole('button', {name: 'Copy', exact: true}).click();
        assert.equal((await page.evaluate(() => window.copiedShare)).split('\n').at(-1), '💅💅💅💅💅');
    }
    await seed();

    // Complete a real practice ladder to exercise the live finish transition.
    await page.getByRole('button', {name: 'Home', exact: true}).click();
    await page.evaluate(() => localStorage.setItem('practice', JSON.stringify({version: 2, pair: ['caulk', 'horse'], state: 'playing', numSeconds: 0, words: [], mistakes: 0})));
    await page.getByRole('button', {name: 'Practice', exact: true}).click();
    await page.waitForSelector('.board.interactive');
    await checkDifficulty(1, 'play');
    for (const [i, word] of ['lacks', 'hacks', 'shake', 'share'].entries()) {
        await page.keyboard.type(word);
        await page.keyboard.press('Enter');
        if (i < 3) await page.waitForFunction(y => document.querySelector('.current')?.dataset.y === String(y), i + 2);
    }
    await page.locator('#style-rating').waitFor();
    await checkDifficulty(1);
    assert.equal(await page.locator('#style-rating').textContent(), '💅💅💅');
    assert.equal(await page.locator('#share').isVisible(), false);
    assert.equal(await page.locator('#copy').isVisible(), false);

    await seed();
    for (const width of [320, 390, 1100]) {
        await page.setViewportSize({width, height: 844});
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
        assert.equal(await page.locator('#style-rating').isVisible(), true);
        assert.equal(await page.locator('#difficulty-rating').isVisible(), true);
    }
    assert.deepEqual(errors, []);
    return 'Passed daily and practice difficulty, final-screen emoji ratings, copy, native share, share fallback, legacy saves, hard mode, longer boards, practice completion, and mobile layout.';
}

if (process.argv[1]?.endsWith('/style-share-browser.mjs')) {
    const {createRequire} = await import('node:module');
    const require = createRequire(import.meta.url);
    const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
    const browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true});
    try {console.log(await run(await browser.newPage(), process.env.BASE_URL));}
    finally {await browser.close();}
}
