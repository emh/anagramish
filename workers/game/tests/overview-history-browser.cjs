const assert = require('node:assert/strict');
const {readFile} = require('node:fs/promises');
const {resolve} = require('node:path');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const start = '2026-04-01T23:55:00Z';
const origin = 'http://analytics.test/';
const cacheKey = 'game-analytics:history:v1:production';
const games = ['anagramish', 'shootingblanks'];
const metrics = ['visitors', 'starts', 'finishes'];

function history(through) {
    const end = Date.parse(through + 'T00:00:00Z');
    const days = Array.from({length: 14}, (_, i) => ({
        day: new Date(end - (13 - i) * 86400000).toISOString().slice(0, 10),
        anagramish: {visitors: i + 4, starts: i + 2, finishes: i + 1},
        shootingblanks: {visitors: 2 * i, starts: i, finishes: Math.floor(i / 2)}
    }));
    return {through, days, environment: 'production'};
}

async function verifyChart(page, expected) {
    const groups = page.locator('#history-chart .history-day');
    await groups.last().waitFor();
    assert.deepEqual(await groups.evaluateAll(days => days.map(day => day.dataset.day)), expected.days.map(d => d.day));
    assert.equal(await groups.locator('.history-bar').count(), 28);
    assert.equal(await groups.locator('.history-bar [data-metric]').count(), 84);

    const final = groups.last();
    const sites = await final.locator('.history-bar').evaluateAll(bars => bars.map(bar => ({
        game: bar.dataset.game, left: bar.getBoundingClientRect().left, right: bar.getBoundingClientRect().right,
        segments: [...bar.querySelectorAll('[data-metric]')].map(node => {
            const {left, right, top, bottom, height} = node.getBoundingClientRect();
            return {metric: node.dataset.metric, left, right, top, bottom, height};
        })
    })));
    assert.deepEqual(sites.map(site => site.game), games);
    assert.ok(sites[0].right <= sites[1].left + 1, 'games appear side by side');
    let unit;
    for (const {game, segments} of sites) {
        assert.deepEqual(segments.map(s => s.metric).sort(), [...metrics].sort());
        segments.sort((a, b) => a.top - b.top);
        for (const [i, segment] of segments.entries()) {
            const count = expected.days.at(-1)[game][segment.metric];
            unit ??= segment.height / count;
            assert.ok(segment.height > 0 && segment.right > segment.left);
            assert.ok(Math.abs(segment.height - count * unit) < 1, 'all counts use the same height scale');
            if (i) {
                assert.ok(Math.abs(segment.left - segments[i - 1].left) < 1);
                assert.ok(Math.abs(segment.top - segments[i - 1].bottom) < 1, 'segments stack vertically');
            }
        }
    }
    const details = page.locator('details').filter({has: page.locator('#history-table')});
    if (!(await details.evaluate(el => el.open))) await details.locator('summary').click();
    const rows = await page.locator('#history-table tbody tr').evaluateAll(nodes =>
        nodes.map(row => [...row.cells].map(cell => cell.textContent.trim())));
    const counts = expected.days.flatMap(day => games.map(game => [
        day.day, game === 'anagramish' ? 'Anagramish' : 'Shooting Blanks',
        ...metrics.map(metric => String(day[game][metric]))
    ]));
    assert.deepEqual(rows, counts, 'every day and game has exact counts, including zero');
}

(async () => {
    const dir = resolve(__dirname, '../../analytics/server');
    const html = (await readFile(resolve(dir, 'overview.html'), 'utf8')).replaceAll('__ANALYTICS_ENVIRONMENT__', 'production');
    const css = await readFile(resolve(dir, 'analytics.css'), 'utf8');
    const browser = await chromium.launch({
        executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', args: ['--no-sandbox']
    });
    const errors = [];

    async function setup({disableStorage = false} = {}) {
        const page = await browser.newPage({timezoneId: 'America/Vancouver', viewport: {width: 1280, height: 960}});
        page.on('pageerror', error => errors.push(error.message));
        await page.clock.install({time: new Date(start)});
        if (disableStorage) await page.addInitScript(() => {
            Object.defineProperty(window, 'localStorage', {get() {throw new DOMException('Storage disabled', 'SecurityError');}});
        });
        const api = {todayReads: 0, historyReads: 0, status: 200, data: history('2026-03-31')};
        await page.route('**/*', async route => {
            const {pathname} = new URL(route.request().url());
            if (pathname === '/') return route.fulfill({contentType: 'text/html', body: html});
            if (pathname === '/assets/analytics.css') return route.fulfill({contentType: 'text/css', body: css});
            if (pathname === '/api/overview') {
                const site = {visitors: ++api.todayReads, starts: 1, finishes: 0, feedback: 0};
                return route.fulfill({json: {today: '2026-04-01', anagramish: site, shootingblanks: site}});
            }
            if (pathname === '/api/history') {
                ++api.historyReads;
                if (api.hold) await api.hold;
                return route.fulfill({status: api.status, json: api.status === 200 ? api.data : {pending: api.status === 202}});
            }
            return route.fulfill({status: 404});
        });
        return {page, api};
    }

    async function refresh(page) {
        await Promise.all([page.waitForResponse('**/api/overview'), page.locator('#refresh').click()]);
        await page.waitForFunction(() => !document.getElementById('refresh').disabled);
    }
    const chartReady = page => page.locator('#history-chart .history-day').last().waitFor();

    try {
        const {page, api} = await setup();
        let release;
        api.hold = new Promise(resolve => {release = resolve;});
        await page.goto(origin);
        await page.locator('#anagramish dd').first().waitFor();
        await refresh(page);
        release();
        await verifyChart(page, api.data);
        assert.equal(api.historyReads, 1, 'refresh joins in-flight history fetch');
        const cached = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), cacheKey);
        assert.deepEqual(cached, api.data);
        await page.reload();
        await chartReady(page);
        await refresh(page);
        assert.equal(api.historyReads, 1, 'same-day reload and refresh serve history locally');

        await page.setViewportSize({width: 390, height: 844});
        await verifyChart(page, api.data);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'mobile page fits viewport');

        api.data = history('2026-04-01');
        await page.clock.fastForward(6 * 60000);
        await page.locator('#history-chart [data-day="2026-04-01"]').waitFor();
        await verifyChart(page, api.data);
        await page.reload();
        await chartReady(page);
        assert.equal(api.historyReads, 2, 'UTC midnight loads one new chart while local date stays the same');

        await page.evaluate(key => localStorage.setItem(key, '{'), cacheKey);
        api.status = 202;
        await Promise.all([page.waitForResponse('**/api/history'), page.reload()]);
        await page.locator('#anagramish dd').first().waitFor();
        await page.locator('#history-status').filter({hasText: /still updating/i}).waitFor();
        assert.equal(await page.locator('#history-chart .history-day').count(), 0);
        api.status = 503;
        await Promise.all([page.waitForResponse('**/api/history'), page.clock.fastForward(61000)]);
        await page.locator('#history-status.error').waitFor();
        assert.equal(await page.locator('#history-chart .history-day').count(), 0);
        api.status = 200;
        await Promise.all([page.waitForResponse('**/api/history'), refresh(page)]);
        await chartReady(page);
        assert.equal(api.historyReads, 5, 'invalid storage, pending and failed requests allow retry');
        await page.close();

        const volatile = await setup({disableStorage: true});
        await volatile.page.goto(origin);
        await chartReady(volatile.page);
        await refresh(volatile.page);
        assert.equal(volatile.api.historyReads, 1, 'refresh reuses in-memory history when localStorage is unavailable');
        assert.deepEqual(errors, []);
        console.log('Overview history passed: grouped stacks, exact daily values, mobile, once-per-UTC-day cache, retries, and unavailable storage.');
    } finally {
        await browser.close();
    }
})().catch(error => {console.error(error); process.exitCode = 1;});
