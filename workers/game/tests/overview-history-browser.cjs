const assert = require('node:assert/strict');
const {readFile} = require('node:fs/promises');
const {resolve} = require('node:path');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const start = '2026-04-01T23:55:00Z';
const origin = 'http://analytics.test/';
const cacheKey = 'game-analytics:history:v1:production';
const games = ['anagramish', 'shootingblanks'];
const metrics = ['visitors', 'starts', 'finishes'];
const siteNames = {anagramish: 'Anagramish', shootingblanks: 'Shooting Blanks'};
const metricNames = {visitors: 'Visitors', starts: 'Games started', finishes: 'Games finished'};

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
    const labels = await groups.locator('time').evaluateAll(nodes => nodes.map(time => {
        const date = time.firstElementChild, weekday = time.querySelector('.history-weekday');
        if (!date || !weekday) throw new Error('Missing chart date or weekday');
        return {day: time.dateTime, weekday: weekday.textContent,
            below: weekday.getBoundingClientRect().top >= date.getBoundingClientRect().bottom - 1};
    }));
    const weekday = new Intl.DateTimeFormat('en-US', {timeZone: 'UTC', weekday: 'short'});
    assert.deepEqual(labels, expected.days.map(({day}) => ({
        day, weekday: weekday.format(new Date(day + 'T00:00:00Z')), below: true
    })), 'weekdays appear under their UTC dates, including on a browser in Vancouver');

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
        day.day, siteNames[game],
        ...metrics.map(metric => String(day[game][metric]))
    ]));
    assert.deepEqual(rows, counts, 'every day and game has exact counts, including zero');
}

async function verifyPopup(page, day, game, keys = metrics) {
    const popup = page.getByRole('tooltip');
    await popup.waitFor();
    const text = await popup.innerText();
    assert.ok(text.includes(siteNames[game]));
    const formattedDate = new Intl.DateTimeFormat('en-US', {
        timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric'
    }).format(new Date(day.day + 'T00:00:00Z'));
    assert.ok(text.includes(formattedDate));
    assert.deepEqual(await popup.locator('dt').allTextContents(), keys.map(key => metricNames[key]));
    assert.deepEqual(await popup.locator('dd').allTextContents(), keys.map(key => String(day[game][key])));
    const box = await popup.boundingBox();
    const {width, height} = page.viewportSize();
    assert.ok(box.x >= -1 && box.y >= -1 && box.x + box.width <= width + 1 && box.y + box.height <= height + 1,
        'the popup stays inside the viewport');
}

async function verifyControls(page, data) {
    const chart = page.locator('#history-chart'), popup = page.locator('#history-tooltip');
    const legend = page.locator('.history-legends');
    const toggle = name => legend.getByRole('button', {name, exact: true});
    const last = data.days.at(-1);
    const lastBar = chart.locator(`[data-day="${last.day}"] button.history-bar[data-game="shootingblanks"]`);
    await lastBar.hover();
    await verifyPopup(page, last, 'shootingblanks');
    assert.equal(await lastBar.getAttribute('aria-describedby'), 'history-tooltip');
    const otherBar = chart.locator('button.history-bar[data-game="anagramish"]').last();
    await otherBar.hover();
    await verifyPopup(page, last, 'anagramish');
    await popup.hover();
    await page.clock.runFor(250);
    assert.equal(await popup.isVisible(), true, 'the popup stays open while the pointer is over it');
    await legend.hover();
    await popup.waitFor({state: 'hidden'});
    await lastBar.hover();
    await verifyPopup(page, last, 'shootingblanks');
    await page.keyboard.press('Escape');
    await popup.waitFor({state: 'hidden'});

    // Keyboard focus can inspect a day even when its recorded counts are zero.
    const zeroBar = chart.locator('button.history-bar[data-game="shootingblanks"]').first();
    await zeroBar.focus();
    await verifyPopup(page, data.days[0], 'shootingblanks');
    await page.keyboard.press('Escape');
    await popup.waitFor({state: 'hidden'});

    for (const game of games) {
        const button = toggle(siteNames[game]);
        await button.click();
        assert.equal(await button.getAttribute('aria-pressed'), 'false');
        assert.equal(await chart.locator(`.history-bar[data-game="${game}"]:visible`).count(), 0);
        assert.equal(await chart.locator('.history-bar:visible').count(), 14);
        await button.press('Space');
        assert.equal(await button.getAttribute('aria-pressed'), 'true');
    }
    const scaleMax = chart.locator('.history-scale').first().locator('span').first();
    const originalMax = Number(await scaleMax.textContent());
    for (const key of metrics) {
        const button = toggle(metricNames[key]);
        await button.click();
        assert.equal(await button.getAttribute('aria-pressed'), 'false');
        assert.equal(await chart.locator(`.history-bar [data-metric="${key}"]:visible`).count(), 0);
        assert.ok(Number(await scaleMax.textContent()) < originalMax, 'scale uses visible counts');
        await lastBar.hover();
        await verifyPopup(page, last, 'shootingblanks', metrics.filter(metric => metric !== key));
        await button.click();
        assert.equal(await button.getAttribute('aria-pressed'), 'true');
        assert.equal(Number(await scaleMax.textContent()), originalMax);
    }
    for (const names of [Object.values(siteNames), Object.values(metricNames)]) {
        for (const name of names) await toggle(name).click();
        await page.locator('#history-empty').waitFor();
        assert.equal(await chart.isVisible(), false);
        assert.equal(await page.locator('#history-table tbody tr:visible').count(), 28, 'complete table remains available');
        for (const name of names) await toggle(name).click();
        await chart.waitFor();
    }
}

(async () => {
    const dir = resolve(__dirname, '../../analytics/server');
    const html = (await readFile(resolve(dir, 'overview.html'), 'utf8')).replaceAll('__ANALYTICS_ENVIRONMENT__', 'production');
    const css = await readFile(resolve(dir, 'analytics.css'), 'utf8');
    const browser = await chromium.launch({
        executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', args: ['--no-sandbox']
    });
    const errors = [];

    async function setup({disableStorage = false, touch = false} = {}) {
        const page = await browser.newPage({locale: 'en-US', timezoneId: 'America/Vancouver', hasTouch: touch,
            viewport: touch ? {width: 390, height: 844} : {width: 1280, height: 960}});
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
        await verifyControls(page, api.data);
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

        const volatile = await setup({disableStorage: true, touch: true});
        await volatile.page.goto(origin);
        await chartReady(volatile.page);
        await volatile.page.locator('.history-bar[data-game="anagramish"]').last().tap();
        await verifyPopup(volatile.page, volatile.api.data.days.at(-1), 'anagramish');
        await volatile.page.locator('#history-title').tap();
        await volatile.page.locator('#history-tooltip').waitFor({state: 'hidden'});
        await refresh(volatile.page);
        assert.equal(volatile.api.historyReads, 1, 'refresh reuses in-memory history when localStorage is unavailable');
        assert.deepEqual(errors, []);
        console.log('Overview history passed: interactive legends, mouse/keyboard/touch popups, UTC weekdays, daily counts, and cache behavior.');
    } finally {
        await browser.close();
    }
})().catch(error => {console.error(error); process.exitCode = 1;});
