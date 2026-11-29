const assert = require('node:assert/strict');
const {readFile} = require('node:fs/promises');
const {resolve} = require('node:path');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const start = '2026-04-01T23:55:00Z';
const origin = 'http://analytics.test/';
const cacheKey = 'game-analytics:history:v2:production';
const games = ['anagramish', 'shootingblanks', 'triplecross'];
const metrics = ['visitors', 'starts', 'finishes'];
const siteNames = {anagramish: 'Anagramish', shootingblanks: 'Shooting Blanks', triplecross: 'Triple Cross'};
const metricNames = {visitors: 'Visitors', starts: 'Games started', finishes: 'Games finished'};

function history(through) {
    const end = Date.parse(through + 'T00:00:00Z');
    const days = Array.from({length: 14}, (_, i) => ({
        day: new Date(end - (13 - i) * 86400000).toISOString().slice(0, 10),
        anagramish: {visitors: i + 4, starts: i + 2, finishes: i + 1},
        triplecross: {visitors: i, starts: i + 1, finishes: i},
        shootingblanks: {visitors: 2 * i, starts: i, finishes: Math.floor(i / 2)}
    }));
    return {through, days, environment: 'production'};
}

function dayOverview(date, today) {
    const day = Math.floor(Date.parse(date + 'T00:00:00Z') / 86400000) % 90;
    return {date, today, pending: false,
        anagramish: {visitors: day + 10, starts: day + 6, finishes: day + 2, feedback: day % 4},
        triplecross: {visitors: day, starts: day + 1, finishes: day, visits: day + 2},
        shootingblanks: date === '2026-02-28' ? {visitors: 0, starts: 0, finishes: 0, feedback: 0}
            : {visitors: day + 4, starts: day + 3, finishes: day + 1, feedback: day % 3}};
}

async function verifyDayPicker(setup) {
    const {page, api} = await setup({touch: true});
    const picker = page.locator('#summary-day');
    const previous = page.locator('#previous-day'), next = page.locator('#next-day');
    const spinner = page.locator('#summary-spinner');
    const chartDays = () => page.locator('#history-chart .history-day').evaluateAll(nodes => nodes.map(n => n.dataset.day));
    const old = '2026-02-28', yesterday = '2026-03-31';
    const reads = day => api.cardReads.filter(d => d === day).length;
    async function expectDay(date) {
        const data = dayOverview(date, api.today);
        for (const game of games) {
            const card = page.locator('#' + game);
            await card.locator('dd').first().filter({hasText: new RegExp('^' + data[game].visitors + '$')}).waitFor();
            assert.deepEqual(await card.locator('dt').allTextContents(), [...Object.values(metricNames), game === 'triplecross' ? 'Page loads' : 'Feedback responses']);
            assert.deepEqual(await card.locator('dd').allTextContents(), Object.values(data[game]).map(String));
        }
        assert.equal(await picker.inputValue(), date);
        assert.equal(new URL(page.url()).searchParams.get('date'), date === api.today ? null : date);
        const title = new Intl.DateTimeFormat('en-US', {timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric'});
        assert.ok((await page.locator('#date').innerText()).includes(title.format(new Date(date + 'T00:00:00Z'))));
        assert.equal(await next.isDisabled(), date === api.today);
    }

    const firstLoad = Promise.withResolvers();
    api.interceptDay = async () => { await firstLoad.promise; return false; };
    await page.goto(origin + '?date=' + old);
    await spinner.waitFor();
    assert.equal(await page.locator('#status').innerText(), '');
    assert.equal(await page.locator('.site-grid dd').count(), 12, 'first load reserves space for every metric');
    api.interceptDay = null;
    firstLoad.resolve();
    await expectDay(old);
    await spinner.waitFor({state: 'hidden'});
    await page.locator('.history-day').last().waitFor();
    const chart = await chartDays();
    assert.ok(old < chart[0], 'a deep link can open dates before the chart');
    assert.deepEqual(api.cardReads, [old]);
    assert.equal(await picker.getAttribute('max'), api.today);
    await page.setViewportSize({width: 320, height: 780});
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'date controls fit on mobile');
    await page.locator('#refresh').click();
    await next.click();
    await expectDay('2026-03-01');
    await previous.click();
    await expectDay(old);
    assert.equal(await spinner.isVisible(), false, 'cached selection needs no spinner');
    await page.reload();
    await expectDay(old);
    assert.equal(reads(old), 1, 'completed day is reused across refreshes, navigation and reload');

    await picker.fill(yesterday);
    await expectDay(yesterday);
    await next.click();
    await expectDay(api.today);
    await page.goBack();
    await expectDay(yesterday);
    await page.goForward();
    await expectDay(api.today);
    assert.equal(reads(yesterday), 1);
    assert.equal(await picker.getAttribute('max'), api.today);
    assert.deepEqual(await chartDays(), chart);
    assert.equal(api.historyReads, 1, 'day selection and card refresh leave the 14-day chart cached');

    // The picker follows the requested day immediately. The cards and their
    // own date caption stay together until the latest selection is ready.
    async function displayedCards() {
        return page.evaluate(() => {
            const top = selector => document.querySelector(selector).getBoundingClientRect().top + scrollY;
            return {
                date: document.querySelector('#date').textContent,
                counts: [...document.querySelectorAll('.site-grid dd')].map(node => node.textContent),
                tops: ['.site-grid', '#anagramish-title', '#shootingblanks-title', '#history-title'].map(top)
            };
        });
    }
    const before = await displayedCards();
    const held = new Map(['2026-03-06', '2026-03-07'].map(day => [day, Promise.withResolvers()]));
    api.interceptDay = async (route, day) => {
        await held.get(day).promise;
        await route.fulfill({json: dayOverview(day, api.today)});
        return true;
    };
    await Promise.all([page.waitForRequest('**/api/overview?date=2026-03-06'), picker.fill('2026-03-06')]);
    await spinner.waitFor();
    assert.ok(await spinner.evaluate(el => !!el.closest('.summary-controls')), 'spinner is beside the date controls');
    assert.equal(await page.locator('#status').innerText(), '');
    assert.equal(await picker.inputValue(), '2026-03-06');
    assert.deepEqual(await displayedCards(), before, 'pending selection preserves card values, caption and page geometry');

    await Promise.all([page.waitForRequest('**/api/overview?date=2026-03-07'), picker.fill('2026-03-07')]);
    held.get('2026-03-06').resolve();
    await page.clock.runFor(100);
    assert.ok(await spinner.isVisible(), 'an earlier request cannot clear the active spinner');
    assert.deepEqual(await displayedCards(), before);
    held.get('2026-03-07').resolve();
    await expectDay('2026-03-07');
    await spinner.waitFor({state: 'hidden'});

    // A partly available day remains retryable even after a reload.
    const partial = '2026-03-08';
    api.interceptDay = async (route, day) => {
        await route.fulfill({json: {...dayOverview(day, api.today), shootingblanks: null}});
        return true;
    };
    await picker.fill(partial);
    await page.locator('#shootingblanks .empty').waitFor();
    assert.equal(await page.locator('#anagramish dd').count(), 4);
    api.interceptDay = null;
    await page.reload();
    await expectDay(partial);
    assert.equal(reads(partial), 2);

    const retry = '2026-03-09';
    const lastGood = await displayedCards();
    api.interceptDay = async route => {
        await route.fulfill({status: 503, json: {error: 'Unavailable'}});
        return true;
    };
    await picker.fill(retry);
    await page.locator('#status.error').waitFor();
    await spinner.waitFor({state: 'hidden'});
    assert.equal(await page.locator('#date').innerText(), lastGood.date);
    assert.deepEqual(await page.locator('.site-grid dd').allTextContents(), lastGood.counts);
    api.interceptDay = null;
    await page.locator('#refresh').click();
    await expectDay(retry);
    assert.equal(reads(retry), 2);

    const pending = '2026-03-10';
    const beforeRetry = await displayedCards();
    api.interceptDay = async (route, day) => {
        await route.fulfill({json: {...dayOverview(day, api.today), pending: true, anagramish_pending: true, anagramish: null}});
        return true;
    };
    await Promise.all([page.waitForResponse('**/api/overview?date=' + pending), picker.fill(pending)]);
    await page.clock.runFor(100);
    assert.deepEqual(await displayedCards(), beforeRetry, 'pending summaries keep both previous cards while waiting to retry');
    assert.equal(await page.locator('#status').innerText(), '');
    assert.ok(await spinner.isVisible());
    api.interceptDay = null;
    await Promise.all([page.waitForResponse('**/api/overview?date=' + pending), page.clock.fastForward(16000)]);
    await expectDay(pending);
    await spinner.waitFor({state: 'hidden'});
    assert.equal(reads(pending), 2);

    api.today = '2026-04-02';
    api.data = history('2026-04-01');
    await Promise.all([page.waitForResponse('**/api/overview?date=' + pending), page.clock.fastForward(6 * 60000)]);
    await page.locator('#history-chart [data-day="2026-04-01"]').waitFor();
    await expectDay(pending);
    assert.equal(reads(pending), 3, 'historical cards refresh after their cached UTC day ends');
    assert.equal(await picker.getAttribute('max'), api.today);
    await page.locator('#today').click();
    await expectDay(api.today);
    for (const invalid of ['2026-04-03', '2026-02-30']) {
        await page.goto(origin + '?date=' + invalid);
        await expectDay(api.today);
        assert.equal(reads(invalid), 0, 'a future or impossible deep link resolves to today');
    }
    await page.close();
}

async function verifyChart(page, expected) {
    const groups = page.locator('#history-chart .history-day');
    await groups.last().waitFor();
    assert.deepEqual(await groups.evaluateAll(days => days.map(day => day.dataset.day)), expected.days.map(d => d.day));
    assert.equal(await groups.locator('.history-bar').count(), 42);
    assert.equal(await groups.locator('.history-bar [data-metric]').count(), 126);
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
        assert.equal(await chart.locator('.history-bar:visible').count(), 28);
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
        assert.equal(await page.locator('#history-table tbody tr:visible').count(), 42, 'complete table remains available');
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
        const api = {today: '2026-04-01', cardReads: [], historyReads: 0, status: 200, data: history('2026-03-31')};
        await page.route('**/*', async route => {
            const {pathname, searchParams} = new URL(route.request().url());
            if (pathname === '/') return route.fulfill({contentType: 'text/html', body: html});
            if (pathname === '/assets/analytics.css') return route.fulfill({contentType: 'text/css', body: css});
            if (pathname === '/api/overview') {
                const day = searchParams.get('date') || api.today;
                api.cardReads.push(day);
                if (api.interceptDay && await api.interceptDay(route, day)) return;
                return route.fulfill({json: dayOverview(day, api.today)});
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

        api.today = '2026-04-02';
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
        await verifyDayPicker(setup);
        assert.deepEqual(errors, []);
        console.log('Overview passed: UTC day navigation, per-game counts, interactive stacks, and cache behavior.');
    } finally {
        await browser.close();
    }
})().catch(error => {console.error(error); process.exitCode = 1;});
