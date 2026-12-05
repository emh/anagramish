const assert = require('node:assert/strict');
const {readFile} = require('node:fs/promises');
const {resolve} = require('node:path');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const origin = 'https://analytics.test/';
const today = '2026-12-02';
const yesterday = '2026-12-01';
const earlier = '2026-11-30';
const sources = {anagramish: 'search.' + 'long-referral-host'.repeat(6) + '.test', shootingblanks: 'directory.test', triplecross: 'reddit.test'};
const games = Object.keys(sources);

async function run() {
    const server = resolve(__dirname, '../../analytics/server');
    const [html, css, script, loading] = await Promise.all(['overview.html', 'analytics.css', 'activity-page.mjs.txt', 'loading.js.txt']
        .map(file => readFile(resolve(server, file), 'utf8')));
    const browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
        headless: true, args: ['--no-sandbox']});
    try {
        const page = await browser.newPage({viewport: {width: 1100, height: 820}});
        const errors = [];
        const requests = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.clock.install({time: new Date(today + 'T03:00:00Z')});
        let delayedDate;
        await page.route('https://analytics.test/**', async route => {
            const url = new URL(route.request().url());
            if (url.pathname.endsWith('.woff2')) return route.fulfill({contentType: 'font/woff2',
                body: await readFile(resolve(server, 'fonts', url.pathname.split('/').pop()))});
            if (url.pathname === '/assets/analytics.css') return route.fulfill({contentType: 'text/css', body: css});
            if (url.pathname === '/assets/loading.js') return route.fulfill({contentType: 'text/javascript', body: loading});
            if (url.pathname === '/assets/activity.mjs') return route.fulfill({contentType: 'text/javascript', body: script});
            if (url.pathname !== '/api/activity') return route.fulfill({contentType: 'text/html', body: html});
            const day = url.searchParams.get('date');
            requests.push(day ?? url.searchParams.get('days'));
            if (day === yesterday && delayedDate) await delayedDate.promise;
            const rows = games.map((game, i) => {
                if (game === 'triplecross' && url.searchParams.get('days') === '90') return [game, null];
                const totals = {visitors: day === yesterday ? i + 1 : i + 10, visits: 19, starts: 11, finishes: 6};
                return [game, {...totals,
                    days: [earlier, yesterday, today].map(date => ({...totals, day: date, players: i + 9, visitors: date === today ? 9999 : totals.visitors})),
                    weeks: [{week: '2026-11-23', newPlayers: 5 + i, returningPlayers: 12}],
                    trend: [{day: earlier, average: i + 2}, {day: yesterday, average: i + 1}, {day: today, average: 9999}],
                    sources: [{source: sources[game], visits: [3, 11, 2][i], visitors: 1},
                        {source: 'playlin', visits: day ? 3 : 1234, visitors: day ? 1 : 127}],
                    locations: [{country: ['US', 'CA', 'GB'][i], region: ['Oregon','Newfoundland and Labrador','England'][i], visits: 2, visitors: 1},
                        {country: 'CA', region: 'Oregon', visits: 17 + i, visitors: 4 + i}]
                }];
            });
            return route.fulfill({json: {today, from: day ?? '2026-11-05', through: day ?? today, games: Object.fromEntries(rows)}});
        });
        await page.goto(origin);
        await page.locator('#activity-chart g[data-game]').last().waitFor({state:'attached'});
        await page.locator('#day-totals td').getByText('10', {exact: true}).waitFor();
        const fullStats = page.getByRole('region', {name:'Full stats', exact:true});
        assert.equal(await fullStats.getByLabel('Period', {exact:true}).count(), 1);
        assert.deepEqual(await fullStats.getByRole('heading', {level:3}).allTextContents(),
            ['Period totals', 'Starts and finishes', 'Daily players', 'Weekly new and returning players', 'Traffic sources', 'Visitor locations']);
        assert.equal(await fullStats.getByRole('table', {name:'Period totals', exact:true}).count(), 1);
        assert.equal(await fullStats.getByRole('heading', {name:'Today', exact:true}).count(), 0);
        assert.equal(await page.locator('#activity-chart g[data-game]').count(), 3);
        assert.deepEqual(await page.locator('#activity-chart .game-legend span').allTextContents().then(names => names.sort()),
            ['Anagramish', 'Shooting Blanks', 'Triple Cross']);
        assert.match(await page.locator('#activity-caption').innerText(), /Anagramish −1 player\/day/);
        assert.equal(await page.locator('#activity-chart .series-players path').count(), 3);
        assert.match(await page.locator('#activity-chart [data-day]').last().getAttribute('aria-label'), /Anagramish 9 daily · 1 weighted avg/);
        const weeklyBars = page.locator('.weekly-bar');
        assert.equal(await weeklyBars.count(), 3);
        assert.equal(await page.locator('.weekly-group').count(), 1);
        const bottom = await weeklyBars.first().locator('.returningPlayers').boundingBox();
        const top = await weeklyBars.first().locator('.newPlayers').boundingBox();
        assert.ok(Math.abs(top.y + top.height - bottom.y) < 1);
        await weeklyBars.first().hover();
        assert.match(await page.locator('#weekly-players .chart-value-tip').innerText(), /Anagramish.*Returning 12.*New 5.*Total 17/s);
        await weeklyBars.first().focus();
        await page.keyboard.press('Escape');
        assert.equal(await page.locator('#weekly-players .chart-value-tip').isVisible(), false);
        const comparisons = page.locator('#round-chart tbody tr');
        assert.equal(await comparisons.count(), 3);
        assert.deepEqual((await comparisons.first().locator('td').allTextContents()).slice(-2), ['22', '12']);
        await page.getByRole('button', {name: 'About starts and finishes'}).focus();
        assert.equal(await page.locator('#round-info').isVisible(), true);
        assert.equal(await page.locator('#next-day').isDisabled(), true);
        assert.match(await page.locator('#sources').innerText(), /reddit.test/);
        const hits = page.locator('#activity-chart [data-day]');
        assert.deepEqual(await hits.evaluateAll(nodes => nodes.map(el => el.dataset.day)), [earlier, yesterday]);
        await hits.last().hover();
        const tip = page.locator('#activity-chart .chart-value-tip');
        assert.match(await tip.innerText(), /Dec 1, 2026 UTC.*Anagramish.*Shooting Blanks.*Triple Cross/s);
        await hits.first().focus();
        await page.keyboard.press('ArrowRight');
        assert.match(await tip.innerText(), /Dec 1, 2026 UTC/);
        await page.keyboard.press('Escape');
        assert.equal(await tip.isVisible(), false);
        await page.getByRole('button', {name: 'About daily players'}).hover();
        assert.equal(await page.locator('#daily-info').isVisible(), true);
        assert.doesNotMatch(await page.locator('#sources thead').innerText(), /Medium|Campaign/);
        const sourceRows = page.locator('#sources tbody tr');
        assert.deepEqual(await page.locator('#sources thead th').allTextContents(),
            ['Source', 'Anagramish', 'Shooting Blanks', 'Triple Cross']);
        assert.equal(await page.locator('#sources caption').innerText(), 'Visits / visitors');
        assert.equal(await page.locator('#locations caption').innerText(), 'Visitors / visits');
        const sharedSource = sourceRows.filter({has: page.getByRole('rowheader', {name: 'playlin', exact: true})});
        assert.equal(await sharedSource.count(), 1);
        assert.deepEqual(await sharedSource.locator('td').allTextContents(), Array(3).fill('1,234 / 127'));
        assert.match(await sourceRows.first().innerText(), /playlin/, 'default order uses combined visits');
        const shootingColumn = page.locator('#sources').getByRole('button', {name: 'Shooting Blanks', exact: true});
        await shootingColumn.click();
        assert.match(await sourceRows.first().innerText(), /playlin/);
        assert.deepEqual(await sourceRows.nth(1).locator('td').allTextContents(), ['0 / 0', '11 / 1', '0 / 0']);
        await shootingColumn.click();
        assert.match(await sourceRows.last().innerText(), /playlin/);
        await page.locator('#sources').getByRole('button', {name: 'Source', exact: true}).click();
        assert.match(await sourceRows.first().innerText(), /directory.test/);
        const locationRows = page.locator('#locations tbody tr');
        assert.deepEqual(await locationRows.filter({hasText: 'CA · Oregon'}).locator('td').allTextContents(),
            ['4 / 17', '5 / 18', '6 / 19']);
        assert.deepEqual(await locationRows.filter({hasText: 'US · Oregon'}).locator('td').allTextContents(),
            ['1 / 2', '0 / 0', '0 / 0']);
        await page.locator('#locations').getByRole('button', {name: 'Location', exact: true}).click();
        assert.match(await locationRows.first().innerText(), /CA/);
        assert.equal(await page.locator('#locations th[aria-sort]').getAttribute('aria-sort'), 'ascending');
        await page.locator('#locations').getByRole('button', {name: 'Triple Cross', exact: true}).click();
        await page.getByRole('checkbox', {name: 'Triple Cross', exact: true}).uncheck();
        assert.equal(await page.locator('#activity-chart g[data-game]').count(), 2);
        assert.equal(await comparisons.count(), 2);
        assert.equal(await page.locator('#locations th[aria-sort]').count(), 0);
        assert.deepEqual(await sharedSource.locator('td').allTextContents(), Array(2).fill('1,234 / 127'));
        assert.doesNotMatch(await page.locator('#sources').innerText(), /reddit.test/);
        assert.doesNotMatch(await page.locator('#locations').innerText(), /Triple Cross/);
        assert.doesNotMatch(await page.locator('#day-totals').innerText(), /Triple Cross/);
        const sectionPositions = () => page.evaluate(() => ['#day-totals', '#period-title'].map(id =>
            document.querySelector(id).getBoundingClientRect().top + scrollY));
        const before = await sectionPositions();
        const spinner = page.locator('#day-loading .analytics-spinner');
        await page.clock.pauseAt(new Date(today + 'T03:01:00Z'));
        assert.equal(await page.locator('.analytics-spinner').count(), 0, 'fast requests leave no spinner');
        delayedDate = Promise.withResolvers();
        await page.getByRole('button', {name:'Previous day'}).click();
        await page.clock.runFor(249);
        assert.equal(await spinner.count(), 0);
        await page.clock.runFor(1);
        assert.equal(await spinner.isVisible(), true);
        assert.deepEqual(await sectionPositions(), before, 'spinner does not move other content');
        assert.match(await page.locator('#day-totals').innerText(), /10/, 'previous data stays visible during refresh');
        delayedDate.resolve();
        await page.locator('#day-totals td').getByText('1', {exact:true}).waitFor();
        assert.equal(await spinner.count(), 0, 'spinner clears on completion');
        await page.clock.resume();
        assert.equal(await page.locator('#summary-day').inputValue(), yesterday);
        assert.equal(new URL(page.url()).searchParams.get('date'), yesterday);
        assert.equal(requests.filter(value => value === '28').length, 1);
        await page.getByRole('button', {name:'Next day'}).click();
        await page.locator('#day-totals td').getByText('10', {exact:true}).waitFor();
        const periodResponse = page.waitForResponse(response => new URL(response.url()).searchParams.get('days') === '7');
        await page.locator('#days').selectOption('7');
        await periodResponse;
        assert.ok(requests.includes('7'));
        assert.equal(await fullStats.getByRole('combobox').count(), 1);
        assert.equal(await page.locator('#activity-chart svg').getAttribute('aria-label'), 'Daily players and seven-day weighted average by game');
        await page.getByRole('checkbox', {name: 'Triple Cross', exact: true}).check();
        await page.getByText('Sources and locations', {exact: true}).click();
        assert.deepEqual(await page.locator('#day-sources tbody tr').filter({hasText: 'playlin'}).locator('td').allTextContents(),
            Array(3).fill('3 / 1'));
        assert.equal(await page.locator('#day-locations caption').innerText(), 'Visitors / visits');
        await page.evaluate(() => document.fonts.ready);
        for (const width of [1920, 1280, 1024, 820, 375, 320]) {
            await page.setViewportSize({width, height: 800});
            const overflow = await page.locator('.breakdown').evaluateAll(tables =>
                tables.filter(el => el.scrollWidth > el.clientWidth).map(el => el.id));
            assert.deepEqual(overflow, [], 'Tables fit at ' + width + 'px');
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
            const sources = await page.locator('#sources').boundingBox();
            const locations = await page.locator('#locations').boundingBox();
            if (width >= 1280) {
                assert.ok(locations.x >= sources.x + sources.width, 'Tables sit side by side');
                assert.ok(locations.x + locations.width >= width - 50, 'Layout uses the wide viewport');
            } else if (width <= 1024) {
                assert.ok(locations.y >= sources.y + sources.height, 'Tables stack on narrower screens');
            }
        }
        await page.locator('#days').selectOption('90');
        await sharedSource.getByRole('cell', {name: '—', exact: true}).waitFor();
        for (const name of ['Anagramish', 'Shooting Blanks', 'Triple Cross'])
            await page.getByRole('checkbox', {name, exact: true}).uncheck();
        assert.match(await page.locator('#sources').innerText(), /Select a game/);
        assert.deepEqual(errors, []);
    } finally {
        await browser.close();
    }
}
run().catch(error => {console.error(error); process.exitCode = 1;});
