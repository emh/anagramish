const assert = require('node:assert/strict');
const {readFile} = require('node:fs/promises');
const {resolve} = require('node:path');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const origin = 'https://analytics.test/';
const today = '2026-12-02';
const yesterday = '2026-12-01';
const sources = {anagramish: 'search.test', shootingblanks: 'directory.test', triplecross: 'reddit.test'};
const games = Object.keys(sources);

async function run() {
    const server = resolve(__dirname, '../../analytics/server');
    const [html, css, script] = await Promise.all(['overview.html', 'analytics.css', 'activity-page.mjs.txt']
        .map(file => readFile(resolve(server, file), 'utf8')));
    const browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
        headless: true, args: ['--no-sandbox']});
    try {
        const page = await browser.newPage({viewport: {width: 1100, height: 820}});
        const errors = [];
        const requests = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.clock.install({time: new Date(today + 'T03:00:00Z')});
        await page.route('https://analytics.test/**', route => {
            const url = new URL(route.request().url());
            if (url.pathname === '/assets/analytics.css') return route.fulfill({contentType: 'text/css', body: css});
            if (url.pathname === '/assets/activity.mjs') return route.fulfill({contentType: 'text/javascript', body: script});
            if (url.pathname !== '/api/activity') return route.fulfill({contentType: 'text/html', body: html});
            const day = url.searchParams.get('date');
            requests.push(day ?? url.searchParams.get('days'));
            const rows = games.map((game, i) => {
                const totals = {visitors: day === yesterday ? i + 1 : i + 10, visits: 19, starts: 11, finishes: 6};
                return [game, {...totals,
                    days: [yesterday, today].map(date => ({...totals, day: date})),
                    trend: [{day: yesterday, average: i + 1}, {day: today, average: null}],
                    sources: [{source: sources[game], visits: 5, visitors: 1}],
                    locations: [{country: 'CA', region: 'British Columbia', visits: 2, visitors: 1}]
                }];
            });
            return route.fulfill({json: {today, from: day ?? '2026-11-05', through: day ?? today, games: Object.fromEntries(rows)}});
        });
        await page.goto(origin);
        await page.locator('#trend-chart g[data-game]').last().waitFor({state:'attached'});
        await page.locator('#day-totals td').getByText('10', {exact: true}).waitFor();
        assert.equal(await page.locator('#trend-chart g[data-game]').count(), 3);
        assert.equal(await page.locator('#activity-chart g[data-game]').count(), 3);
        assert.equal(await page.locator('#next-day').isDisabled(), true);
        assert.match(await page.locator('#sources').innerText(), /reddit.test/);
        await page.getByRole('checkbox', {name: 'Triple Cross', exact: true}).uncheck();
        assert.equal(await page.locator('#trend-chart g[data-game]').count(), 2);
        assert.equal(await page.locator('#activity-chart g[data-game]').count(), 2);
        assert.doesNotMatch(await page.locator('#sources').innerText(), /reddit.test/);
        assert.doesNotMatch(await page.locator('#locations').innerText(), /Triple Cross/);
        assert.doesNotMatch(await page.locator('#day-totals').innerText(), /Triple Cross/);
        await page.getByRole('button', {name:'Previous day'}).click();
        await page.locator('#day-totals td').getByText('1', {exact:true}).waitFor();
        assert.equal(await page.locator('#summary-day').inputValue(), yesterday);
        assert.equal(new URL(page.url()).searchParams.get('date'), yesterday);
        assert.equal(requests.filter(value => value === '28').length, 1);
        await page.getByRole('button', {name:'Next day'}).click();
        await page.locator('#day-totals td').getByText('10', {exact:true}).waitFor();
        await page.locator('#days').selectOption('7');
        await page.locator('#activity-chart g[data-game]').last().waitFor({state:'attached'});
        assert.ok(requests.includes('7'));
        await page.locator('#activity-metric').selectOption('finishes');
        assert.equal(await page.locator('#activity-chart svg').getAttribute('aria-label'), 'Game finishes by UTC day and game');
        await page.setViewportSize({width: 320, height: 780});
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        assert.deepEqual(errors, []);
    } finally {
        await browser.close();
    }
}
run().catch(error => {console.error(error); process.exitCode = 1;});
