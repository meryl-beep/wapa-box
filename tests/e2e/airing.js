// End-to-end check of the Airing page and auto-download's rules against the offline preview
// (preview/mock.js stands in for airing.py's /airing/week and /airing/rules, AniList's covers and
// the account's AniList lists). The clock is held at Wednesday 2 December 2026, 18:16 in Berlin,
// so the mock's week is week 49 and Lowlight's episode 6 airs in 2h 14m.
// Usage: node tests/e2e/airing.js [http://127.0.0.1:PORT]   (the repo served as static files; see run.sh)
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');

const BASE = (process.argv[2] || 'http://127.0.0.1:8791') + '/preview/';
const NOW = new Date(Date.UTC(2026, 11, 2, 17, 16));   // 18:16 in Berlin (CET)
const shot = name => path.join(os.tmpdir(), `airing-${name}.png`);
const results = [];
let failed = 0;

async function step(name, fn) {
  try { await fn(); results.push(name); console.log(`ok    ${name}`); }
  catch (err) { failed++; console.log(`FAIL  ${name}\n      ${String(err.stack || err).split('\n').slice(0, 6).join('\n      ')}`); }
}

(async () => {
  const browser = await chromium.launch();
  const problems = [];
  const newPage = async (url, { viewport = { width: 1440, height: 900 }, tag = 'page' } = {}) => {
    const context = await browser.newContext({ viewport, locale: 'en-US', timezoneId: 'Europe/Berlin' });
    // Nothing off this machine (web fonts, AniList itself), so the run doesn't depend on the network.
    await context.route(u => !u.host.startsWith('127.0.0.1'), r => r.abort());
    const page = await context.newPage();
    await page.clock.setFixedTime(NOW);
    page.on('pageerror', e => problems.push(`${tag}: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource|ERR_FAILED/.test(m.text())) problems.push(`${tag}: ${m.text()}`); });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    return page;
  };
  const row = (page, title) => page.locator('.airing-row', { has: page.locator('.airing-title', { hasText: title }) }).first();
  const tags = (page, title) => row(page, title).locator('.atag').allTextContents();

  const p = await newPage(BASE + '#/airing');

  await step('the head: // Sendeplan, AIRING, the weeks, and the summary line', async () => {
    await p.waitForSelector('.airing-grid');
    assert.equal(await p.textContent('.airing-head .kicker'), '// Sendeplan');
    assert.equal(await p.textContent('.airing-head h1'), 'Airing');
    assert.deepEqual(await p.locator('.airing-weeks a').allTextContents(), ['◂ Last week', 'This week', 'Next week ▸']);
    assert.equal(await p.getAttribute('.airing-weeks a[aria-current="page"]', 'href'), '#/airing');
    assert.equal(await p.textContent('#airing-sum'), 'Week 49 // 17 episodes · 7 you follow · 1 in your library · next in 2h 14m');
    assert.equal(await p.textContent('#airing-sum .airing-soon'), '2h 14m', 'the countdown in the accent text colour');
    assert.equal(await p.getAttribute('[data-nav="airing"]', 'aria-current'), 'page', 'Airing is lit in the menu');
    await p.screenshot({ path: shot('week'), fullPage: true });
  });

  await step('seven days, Monday first; today framed and marked, the days before dimmed', async () => {
    const days = p.locator('.airing-grid > .airing-day');
    assert.equal(await days.count(), 7);
    assert.deepEqual(await p.locator('.airing-dayname').allTextContents(), ['MON 30', 'TUE 1', '▸ WED 2', 'THU 3', 'FRI 4', 'SAT 5', 'SUN 6']);
    assert.equal(await p.locator('.airing-day.is-today').count(), 1);
    assert.equal(await p.getAttribute('.airing-day.is-today', 'data-day'), '2');
    const today = await p.$eval('.airing-day.is-today', el => {
      const s = getComputedStyle(el);
      const head = getComputedStyle(el.querySelector('.airing-dayname'));
      const accent = getComputedStyle(document.documentElement).getPropertyValue('--md-primary-text').trim();
      return { border: s.borderTopWidth, head: head.color, font: head.fontFamily, accent };
    });
    assert.equal(today.border, '2px');
    assert.match(today.font, /VT323/);
    assert.deepEqual(await p.$$eval('.airing-day.is-past', els => els.map(e => e.dataset.day)), ['0', '1']);
    assert.equal(await p.$eval('.airing-day.is-past', el => getComputedStyle(el).opacity), '0.55');
    // Today's episodes that have aired are dimmed too; the next one isn't.
    assert.deepEqual(await p.$$eval('.airing-day.is-today .airing-row.is-aired .airing-title', els => els.map(e => e.textContent)),
      ['Mizu no Kioku', 'Mahou Shoujo Retrograde', 'Kumo no Ue: Tokubetsu-hen']);
    assert.equal(await p.$eval('.airing-day.is-today .airing-row.is-aired', el => getComputedStyle(el).opacity), '0.55');
  });

  await step('the next episode: lit, with its countdown, and a link to the show in the library', async () => {
    const next = p.locator('.airing-row.is-next');
    assert.equal(await next.count(), 1);
    assert.equal(await next.locator('.airing-title').textContent(), 'Lowlight');
    assert.equal(await next.locator('.airing-meta').textContent(), 'EP 06 · 20:30');
    assert.equal(await next.locator('.airing-in').textContent(), 'in 2h 14m');
    assert.equal(await next.getAttribute('href'), '#/item/s3');
    assert.deepEqual(await next.locator('.atag').allTextContents(), ['LIB', 'FOL', 'AUTO']);
  });

  await step('the marks from the mock: followed, auto-download, grabbed, new, specials', async () => {
    assert.deepEqual(await tags(p, 'Chouchin no Hibi'), ['FOL', 'AUTO', '✓']);
    assert.deepEqual(await tags(p, 'Mahou Shoujo Retrograde'), ['NEW']);
    assert.deepEqual(await tags(p, 'Neon Requiem'), ['FOL']);
    assert.deepEqual(await tags(p, 'Ashita no Kaze'), []);
    assert.equal(await row(p, 'Kumo no Ue').locator('.airing-meta').textContent(), 'SP 01 · 17:30');
    assert.equal(await row(p, 'Chouchin no Hibi').evaluate(el => el.tagName), 'BUTTON', 'not in the library: a button');
    const auto = await p.$eval('.atag-auto', el => [getComputedStyle(el).backgroundColor, getComputedStyle(el).fontFamily]);
    assert.notEqual(auto[0], 'rgba(0, 0, 0, 0)');
    assert.match(auto[1], /VT323/);
    assert.equal(await p.$eval('.atag-new', el => getComputedStyle(el).borderTopStyle), 'dashed');
    assert.deepEqual(await p.locator('.airing-legend .atag').allTextContents(), ['LIB', 'FOL', 'AUTO', '✓', 'NEW']);
    // Covers come through the server with the sign-in, and show from memory.
    await p.waitForFunction(() => [...document.querySelectorAll('.airing-cover[data-cover]')].every(el => el.style.backgroundImage.startsWith('url("blob:')));
    assert.ok(await p.evaluate(() => __mock.airing.covers) >= 10);
  });

  await step('a show not in the library offers Find on Nyaa, Request and auto-download', async () => {
    await row(p, 'Ashita no Kaze').click();
    await p.waitForSelector('.airing-dialog[open]');
    assert.equal(await p.textContent('.airing-dialog h2'), 'Ashita no Kaze');
    assert.match(await p.textContent('.airing-dialog .kicker'), /^\/\/ EP 05 · THU 3 18:00$/);
    assert.match(await p.getAttribute('[data-airing-nyaa]', 'href'), /^#\/nyaa\?q=Ashita\+no\+Kaze&al=170108$/);
    assert.match(await p.getAttribute('[data-airing-request]', 'href'), /^#\/requests\?view=discover&q=Ashita\+no\+Kaze$/);
    await p.click('[data-airing-auto]');
    await p.waitForSelector('.airing-auto .ag-form');
    assert.equal(await p.inputValue('.airing-auto [name=from]'), '5', 'from the episode the page showed');
    assert.equal(await p.inputValue('.airing-auto [name=query]'), 'Ashita no Kaze');
    assert.equal(await p.textContent('.airing-auto [type=submit]'), 'Turn on');
    await p.click('.airing-auto [type=submit]');
    await p.waitForSelector('.airing-auto [data-ag-remove]');
    const rule = await p.evaluate(() => __mock.airing.rules[170108]);
    assert.equal(rule.on, true);
    assert.equal(rule.from, 5);
    assert.equal(rule.query, 'Ashita no Kaze');
    assert.equal(rule.resolution, '1080p');
    await p.keyboard.press('Escape');
    assert.equal(await p.locator('.airing-dialog[open]').count(), 0);
  });

  await step('the weeks before and after, by their links', async () => {
    await p.click('.airing-weeks a:has-text("Next week")');
    await p.waitForFunction(() => /^Week 50/.test(document.querySelector('#airing-sum')?.textContent || '') && document.querySelector('.airing-grid'));
    assert.match(p.url(), /#\/airing\?week=1$/);
    assert.match(await p.textContent('#airing-sum'), /^Week 50 \/\/ 16 episodes · /);
    assert.equal(await p.locator('.airing-day.is-today').count(), 0);
    assert.equal(await p.locator('.airing-day.is-past').count(), 0);
    assert.equal(await row(p, 'Lowlight').locator('.airing-meta').textContent(), 'EP 07 · 20:30');
    assert.equal(await p.getAttribute('.airing-weeks a[aria-current="page"]', 'href'), '#/airing?week=1');
    // The links are this week's neighbours, whichever week is shown.
    await p.click('.airing-weeks a:has-text("Last week")');
    await p.waitForFunction(() => /^Week 48/.test(document.querySelector('#airing-sum')?.textContent || '') && document.querySelector('.airing-grid'));
    assert.match(await p.textContent('#airing-sum'), /^Week 48 \/\/ 15 episodes · /);
    assert.doesNotMatch(await p.textContent('#airing-sum'), /next in/);
    assert.equal(await p.locator('.airing-day.is-past').count(), 7);
    assert.deepEqual(await tags(p, 'Lowlight'), ['LIB', 'FOL', 'AUTO', '✓'], 'last week\'s episode, grabbed');
    const asked = await p.evaluate(() => [...new Set(__mock.airing.asked)]);
    assert.equal(asked.length, 3, 'one question per week');
  });

  await step('when the server or AniList is in trouble, the page says so', async () => {
    await p.evaluate(() => { __mock.airing.down = true; location.hash = '#/airing'; });
    await p.waitForSelector('#airing-body .empty');
    assert.match(await p.textContent('#airing-body'), /AniList isn't answering the server/);
    await p.evaluate(() => { __mock.airing.down = false; __mock.airing.stale = true; location.hash = '#/airing?week=0'; });
    await p.waitForSelector('.airing-grid');
    assert.match(await p.textContent('#airing-body'), /AniList didn't answer just now, so this is the schedule as it was at 16:16\./);
    await p.evaluate(() => { __mock.airing.stale = false; __mock.auth.anilist.name = ''; location.hash = '#/airing'; });
    await p.waitForFunction(() => /Link AniList in Settings/.test(document.querySelector('#airing-body')?.textContent || ''));
    assert.equal(await p.textContent('#airing-sum'), 'Week 49 // 17 episodes · 1 in your library · next in 2h 14m', 'no FOL count without AniList');
    assert.deepEqual(await tags(p, 'Neon Requiem'), []);
    await p.evaluate(() => { __mock.auth.anilist.name = 'test_user'; });
  });

  await step('the rules box on an anime\'s page: what is set, what it waits for, the last grab', async () => {
    await p.goto(BASE + '#/item/s3');
    await p.waitForSelector('#autograb .ag-form');
    const box = p.locator('#autograb');
    assert.match(await box.locator('.section-note').textContent(), /New episodes of Lowlight \(AniList 170001\)/);
    assert.equal(await box.locator('[data-ag-on]').getAttribute('aria-pressed'), 'true');
    assert.equal(await box.locator('[name=group]').inputValue(), 'other');
    assert.equal(await box.locator('[name=groups]').inputValue(), 'Lantern');
    assert.ok((await box.locator('[name=group] option').allTextContents()).includes("SeaDex's best: NightOwl"));
    assert.equal(await box.locator('[name=resolution]').inputValue(), '1080p');
    assert.equal(await box.locator('[name=from]').inputValue(), '1');
    assert.equal(await box.locator('.ag-wait').first().textContent(), 'Waiting for episode 6, which airs WED 2 20:30 (in 2h 14m).');
    assert.match(await box.locator('.ag-grabs').textContent(), /Episode 5.*\[Lantern\] Lowlight - 05 \(1080p\)/);
    assert.match(await box.locator('[data-ag-try]').getAttribute('href'), /^#\/nyaa\?q=Lantern\+Lowlight\+1080p&al=170001$/);
    await p.screenshot({ path: shot('rules'), fullPage: true });
    // Changed and saved, then removed.
    await box.locator('[name=resolution]').selectOption('720p');
    assert.match(await box.locator('[data-ag-try]').getAttribute('href'), /q=Lantern\+Lowlight\+720p/);
    await box.locator('[type=submit]').click();
    await p.waitForFunction(() => __mock.airing.rules[170001]?.resolution === '720p');
    await box.locator('[name=group]').selectOption('seadex');
    await box.locator('[type=submit]').click();
    await p.waitForFunction(() => __mock.airing.rules[170001]?.seadex === true);
    assert.deepEqual(await p.evaluate(() => __mock.airing.rules[170001].groups), ['NightOwl']);
    await box.locator('[name=group]').selectOption('other');
    await box.locator('[name=groups]').fill('');
    await box.locator('[type=submit]').click();
    assert.equal(await box.locator('.ag-msg').textContent(), 'Name a release group, or pick Any group.');
    await box.locator('[data-ag-remove]').click();
    await p.waitForFunction(() => !__mock.airing.rules[170001]);
    await box.locator('[type=submit]:has-text("Turn on")').waitFor();
    assert.equal(await box.locator('[data-ag-remove]').count(), 0);
  });

  await step('accounts that can\'t add downloads see no rules box, and the System page says how it went', async () => {
    // The last step left this show open, and setting the same address again doesn't draw the page
    // again, so go Home first.
    await p.evaluate(() => { __mock.who.downloads = 'view'; meState = null; trState = null; trView = false; location.hash = '#/'; });
    await p.waitForFunction(() => !document.querySelector('.hero-actions'));
    await p.evaluate(() => { location.hash = '#/item/s3'; });
    await p.waitForSelector('.hero-actions');
    await p.waitForTimeout(600);
    assert.equal(await p.locator('#autograb').count(), 0);
    await p.evaluate(() => { __mock.who.downloads = 'manage'; meState = null; trState = null; });
    await p.goto(BASE + '#/system');
    await p.waitForFunction(() => /^Auto-download: /.test(document.querySelector('#grab-line')?.textContent || ''));
    assert.match(await p.textContent('#grab-line'), /^Auto-download: \d+ shows? on · last ran .*: Searched 1 show, grabbed 1 episode\.$/);
  });

  await step('TV mode: bigger rows, a clear focus ring, and the arrows move by row and by day', async () => {
    const tv = await newPage(BASE + '?tv#/airing', { viewport: { width: 1920, height: 1080 }, tag: 'tv' });
    await tv.waitForSelector('.airing-grid');
    const cover = await tv.$eval('.airing-cover', el => el.getBoundingClientRect().width);
    assert.ok(cover >= 48, `cover ${cover}px wide`);
    const first = tv.locator('.airing-day.is-today .airing-row').first();
    await first.focus();
    const ring = await first.evaluate(el => getComputedStyle(el).outlineWidth);
    assert.equal(ring, '4px');
    await tv.keyboard.press('ArrowDown');
    assert.equal(await tv.evaluate(() => document.activeElement.closest('.airing-day')?.dataset.day), '2', 'down stays on the day');
    assert.equal(await tv.evaluate(() => document.activeElement.querySelector('.airing-title')?.textContent), 'Mahou Shoujo Retrograde');
    await tv.keyboard.press('ArrowRight');
    assert.equal(await tv.evaluate(() => document.activeElement.closest('.airing-day')?.dataset.day), '3', 'right goes to the next day');
    await tv.keyboard.press('ArrowLeft');
    assert.equal(await tv.evaluate(() => document.activeElement.closest('.airing-day')?.dataset.day), '2');
    await tv.screenshot({ path: shot('tv') });
    await tv.context().close();
  });

  await step('phones: a list of days, today first and open, the days before folded away', async () => {
    const ph = await newPage(BASE + '#/airing', { viewport: { width: 390, height: 844 }, tag: 'phone' });
    await ph.waitForSelector('.airing-list');
    assert.equal(await ph.locator('.airing-grid').count(), 0);
    const days = ph.locator('.airing-list > details.airing-day');
    assert.equal(await days.count(), 5, 'today and the four days after');
    assert.equal(await days.first().getAttribute('data-day'), '2');
    assert.ok(await days.first().evaluate(el => el.open && el.classList.contains('is-today')));
    assert.match(await days.first().locator('summary').textContent(), /^▸ WED 2 5$/);
    const earlier = ph.locator('.airing-list > details.airing-earlier');
    assert.equal(await earlier.count(), 1);
    assert.equal(await earlier.evaluate(el => el.open), false);
    assert.match(await earlier.locator('> summary').textContent(), /^Earlier this week 4$/);
    await earlier.locator('> summary').click();
    assert.equal(await earlier.locator('details.airing-day').count(), 2);
    assert.ok(await ph.locator('.airing-row.is-next .airing-in').isVisible());
    // The bottom bar has no room for Airing; the ARCHIVE head's tabs lead here instead.
    assert.equal(await ph.locator('[data-nav="airing"]').first().isVisible(), false);
    const width = await ph.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(width <= 390, `no sideways scrolling (${width}px)`);
    await ph.screenshot({ path: shot('phone'), fullPage: true });
    await ph.goto(BASE + '#/');
    await ph.waitForSelector('.archive-tabs a[href="#/airing"]');
    await ph.context().close();
  });

  await step('no page errors', async () => {
    assert.deepEqual(problems, []);
  });

  await browser.close();
  console.log(`\n${results.length} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
