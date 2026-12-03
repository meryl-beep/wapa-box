// End-to-end check of Jellyseerr's jobs and request management against the offline preview
// (preview/mock.js stands in for Jellyseerr and for wapa-box's /seerr-jobs/ route): the Jobs tab
// for admins and trusted accounts only, run, cancel, pause and resume, new schedules (presets and
// checked custom ones), caches, the log of who did what, deleting and declining requests with a
// confirmation, and the Accounts page's Jellyseerr level (web/js/seerrjobs.js).
// Usage: node tests/e2e/seerrjobs.js [http://127.0.0.1:PORT]   (the repo served as static files; see run.sh)
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');

const BASE = (process.argv[2] || 'http://127.0.0.1:8791') + '/preview/';
const shot = name => path.join(os.tmpdir(), `seerrjobs-${name}.png`);
const results = [];
let failed = 0;

async function step(name, fn) {
  try { await fn(); results.push(`ok    ${name}`); console.log(`ok    ${name}`); }
  // The reason goes on the FAIL line too: run.sh passes on only that line.
  catch (err) { failed++; console.log(`FAIL  ${name}  — ${String(err.message || err).split('\n').filter(Boolean).slice(0, 4).join(' / ').slice(0, 400)}\n      ${String(err.stack || err).split('\n').slice(0, 6).join('\n      ')}`); }
}

(async () => {
  const browser = await chromium.launch();
  const problems = [];
  const newPage = async (url, { viewport = { width: 1280, height: 900 }, tag = 'page' } = {}) => {
    const context = await browser.newContext({ viewport });
    await context.route(u => !u.host.startsWith('127.0.0.1'), r => r.abort());
    const page = await context.newPage();
    page.on('pageerror', e => problems.push(`${tag}: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource|ERR_FAILED/.test(m.text())) problems.push(`${tag}: ${m.text()}`); });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    return page;
  };
  const snack = page => page.textContent('#snackbar');
  const settled = page => page.waitForFunction(() => !document.body.classList.contains('busy'));
  const go = async (page, hash, selector) => {
    await page.evaluate(h => { location.hash = h; }, hash);
    await page.waitForFunction(h => location.hash === h, hash);
    if (selector) await page.waitForSelector(selector);
    await settled(page);
  };
  const job = (page, id) => page.locator(`[data-job-row="${id}"]`);
  const tag = (page, id) => job(page, id).locator('.status-tag').textContent();
  const cron = (page, id) => page.evaluate(i => __mock.seerrJobs.find(j => j.id === i).cronSchedule, id);
  // Forget what this page knows about the account, as a new sign-in would.
  let nav = 0;   // each visit a new address, so the page loads again
  const forget = page => page.evaluate(() => { meState = null; seerrState = null; jobsRoute = null; });

  const p = await newPage(BASE + '#/requests');

  await step('admins get a Jobs tab listing every job with its schedule in words', async () => {
    await p.waitForSelector('#requests .request-row');
    await settled(p);
    await p.click('#view a[role=tab][href="#/requests?view=jobs"]');
    await p.waitForSelector('[data-job-row]');
    await settled(p);
    assert.equal(await p.locator('[data-job-row]').count(), 9);
    assert.equal(await p.getAttribute('#view a[role=tab][href="#/requests?view=jobs"]', 'aria-current'), 'true');
    const sonarr = job(p, 'sonarr-scan');
    assert.match(await sonarr.locator('.title').textContent(), /Sonarr Scan/);
    assert.match(await sonarr.locator('.meta').textContent(), /^Every day at 04:30 · Next run in /);
    assert.equal(await tag(p, 'sonarr-scan'), 'Waiting');
    assert.match(await job(p, 'jellyfin-recently-added-scan').locator('.meta').textContent(), /^Every 5 minutes · Next run in 5 minutes/);
    assert.match(await job(p, 'download-sync').locator('.meta').textContent(), /^Every minute/);
    assert.match(await job(p, 'process-blocklisted-tags').locator('.meta').textContent(), /^Every 7 days at 01:30/);
    assert.equal(await sonarr.locator('[data-job-act="cancel"]').count(), 0, 'Cancel only while running');
    await p.screenshot({ path: shot('list'), fullPage: true });
  });

  await step('Run now starts a job; Cancel stops it', async () => {
    await job(p, 'sonarr-scan').locator('[data-job-act="run"]').click();
    await p.waitForFunction(() => document.querySelector('[data-job-row="sonarr-scan"] .status-tag')?.textContent === 'Running');
    assert.match(await snack(p), /Sonarr Scan: started\./);
    await job(p, 'sonarr-scan').locator('[data-job-act="cancel"]').click();
    await p.waitForFunction(() => document.querySelector('[data-job-row="sonarr-scan"] .status-tag')?.textContent === 'Waiting');
    assert.match(await snack(p), /Sonarr Scan: stopped\./);
    assert.equal(await p.evaluate(() => __mock.seerrJobs.find(j => j.id === 'sonarr-scan').runningUntil), 0);
  });

  await step('a running job is seen finishing without reloading the page', async () => {
    await job(p, 'radarr-scan').locator('[data-job-act="run"]').click();
    await p.waitForFunction(() => document.querySelector('[data-job-row="radarr-scan"] .status-tag')?.textContent === 'Running');
    // It runs 3 seconds; the page looks again every 5 while something runs.
    await p.waitForFunction(() => document.querySelector('[data-job-row="radarr-scan"] .status-tag')?.textContent === 'Waiting', null, { timeout: 12000 });
  });

  await step('Pause moves the job to the leap-day schedule; Resume brings back the one before', async () => {
    await p.evaluate(() => { __mock.seerrJobs.find(j => j.id === 'sonarr-scan').cronSchedule = '0 0 */2 * * *'; });
    await go(p, `#/requests?view=jobs&n=${++nav}`, '[data-job-row]');
    assert.match(await job(p, 'sonarr-scan').locator('.meta').textContent(), /^Every 2 hours/);
    await job(p, 'sonarr-scan').locator('[data-job-act="pause"]').click();
    await p.waitForFunction(() => document.querySelector('[data-job-row="sonarr-scan"] .status-tag')?.textContent === 'Paused');
    assert.equal(await cron(p, 'sonarr-scan'), '0 0 4 29 2 *');
    assert.equal(await job(p, 'sonarr-scan').locator('.meta').textContent(), "Won't run until it's resumed");
    assert.match(await snack(p), /Sonarr Scan: paused/);
    assert.equal(await job(p, 'sonarr-scan').locator('[data-job-act="resume"]').count(), 1);
    await job(p, 'sonarr-scan').locator('[data-job-act="resume"]').click();
    await p.waitForFunction(() => document.querySelector('[data-job-row="sonarr-scan"] .status-tag')?.textContent === 'Waiting');
    assert.equal(await cron(p, 'sonarr-scan'), '0 0 */2 * * *', 'the schedule from before the pause');
    assert.match(await snack(p), /Sonarr Scan: resumed, every 2 hours\./);
    assert.equal(await p.evaluate(() => localStorage.getItem('wapa.seerrJobs.before')), '{}');
  });

  await step('a job paused elsewhere resumes to Jellyseerr\'s default', async () => {
    await p.evaluate(() => { __mock.seerrJobs.find(j => j.id === 'availability-sync').cronSchedule = '0 0 4 29 2 *'; });
    await go(p, `#/requests?view=jobs&n=${++nav}`, '[data-job-row]');
    assert.equal(await tag(p, 'availability-sync'), 'Paused');
    await job(p, 'availability-sync').locator('[data-job-act="resume"]').click();
    await p.waitForFunction(() => document.querySelector('[data-job-row="availability-sync"] .status-tag')?.textContent === 'Waiting');
    assert.equal(await cron(p, 'availability-sync'), '0 0 5 * * *');
  });

  await step('Schedule: a preset, a custom one, and a date that never comes is refused here', async () => {
    await job(p, 'radarr-scan').locator('[data-job-act="schedule"]').click();
    await p.waitForSelector('dialog[open] #sj-form');
    assert.match(await p.textContent('dialog[open]'), /Now: Every day at 04:00\./);
    // 4 am isn't one of the presets, so it shows as a custom schedule.
    assert.equal(await p.inputValue('dialog[open] [name=preset]'), 'custom');
    assert.equal(await p.inputValue('dialog[open] [name=cron]'), '0 0 4 * * *');
    await p.selectOption('dialog[open] [name=preset]', '0 0 */6 * * *');
    assert.equal(await p.isHidden('dialog[open] [name=cron]'), true, 'the cron box only for Custom');
    assert.match(await p.textContent('#sj-words'), /Runs: every 6 hours\./);
    await p.click('dialog[open] [value=save]');
    await p.waitForFunction(() => !document.querySelector('dialog[open]'));
    assert.equal(await cron(p, 'radarr-scan'), '0 0 */6 * * *');
    await p.waitForFunction(() => /^Every 6 hours/.test(document.querySelector('[data-job-row="radarr-scan"] .meta')?.textContent));

    await job(p, 'radarr-scan').locator('[data-job-act="schedule"]').click();
    await p.selectOption('dialog[open] [name=preset]', 'custom');
    await p.fill('dialog[open] [name=cron]', '0 0 0 31 2 *');
    assert.match(await p.textContent('dialog[open] .error-text'), /never comes/);
    const before = await p.evaluate(() => __mock.seerrJobLog.length);
    await p.click('dialog[open] [value=save]');
    assert.equal(await p.evaluate(() => __mock.seerrJobLog.length), before, 'not sent');
    await p.fill('dialog[open] [name=cron]', '0 0 2 * *');
    assert.match(await p.textContent('dialog[open] .error-text'), /six parts/);
    await p.fill('dialog[open] [name=cron]', '0 0 2 * * 1');
    assert.equal(await p.textContent('dialog[open] .error-text'), '');
    assert.match(await p.textContent('#sj-words'), /every monday at 02:00/);
    await p.click('dialog[open] [value=save]');
    await p.waitForFunction(() => !document.querySelector('dialog[open]'));
    assert.equal(await cron(p, 'radarr-scan'), '0 0 2 * * 1');
    assert.match(await snack(p), /Radarr Scan: every monday at 02:00\./);
  });

  await step('caches: hits and misses, and Flush', async () => {
    await p.waitForSelector('#sj-caches [data-flush]');
    assert.match(await p.textContent('#sj-caches'), /TMDb API.*196 kept · 1840 hits · 212 misses/s);
    assert.match(await p.textContent('#sj-caches'), /812 posters/);
    await p.click('#sj-caches [data-flush="tmdb"]');
    await p.waitForFunction(() => /TMDb API\s*0 kept/.test(document.querySelector('#sj-caches').textContent));
    assert.match(await snack(p), /Cache flushed\./);
  });

  await step('the log says who changed which job, newest first', async () => {
    await go(p, `#/requests?view=jobs&n=${++nav}`, '#sj-log li');
    const lines = await p.locator('#sj-log li').allTextContents();
    assert.match(lines[0], /Test User scheduled: every monday at 02:00 radarr-scan/);
    assert.ok(lines.some(l => /Test User paused sonarr-scan/.test(l)), lines.join(' | '));
    assert.ok(lines.some(l => /Test User ran now sonarr-scan/.test(l)));
    assert.ok(lines.some(l => /Test User cancelled sonarr-scan/.test(l)));
  });

  await step('Requests: Delete and Decline ask first', async () => {
    await go(p, '#/requests', '#requests .request-row');
    const n = await p.locator('#requests .request-row').count();
    await p.locator('#requests .request-row', { hasText: 'The Long Night' }).locator('[data-act="delete"]').click();
    await p.waitForSelector('dialog[open]');
    assert.match(await p.textContent('dialog[open]'), /Delete the request for The Long Night\?/);
    await p.click('dialog[open] [value=no]');
    await p.waitForTimeout(400);
    assert.equal(await p.locator('#requests .request-row').count(), n, 'kept');
    await p.locator('#requests .request-row', { hasText: 'The Long Night' }).locator('[data-act="delete"]').click();
    await p.click('dialog[open] [value=yes]');
    await p.waitForFunction(k => document.querySelectorAll('#requests .request-row').length === k - 1, n);
    assert.match(await snack(p), /Request deleted\./);
    assert.equal(await p.evaluate(() => __mock.seerrUsers.length), 2);

    await p.locator('#requests .request-row', { hasText: 'Iron Lullaby' }).locator('[data-act="decline"]').click();
    assert.match(await p.textContent('dialog[open]'), /Decline Iron Lullaby\?/);
    await p.click('dialog[open] [value=yes]');
    await p.waitForFunction(() => [...document.querySelectorAll('#requests .request-row')]
      .some(r => /Iron Lullaby/.test(r.textContent) && r.querySelector('.status-tag').textContent === 'Declined'));
  });

  await step('Accounts: an admin sets Jellyseerr levels, kept in step with Jellyseerr', async () => {
    const B = 'b'.repeat(32), C = 'c'.repeat(32);
    await go(p, '#/accounts', `[data-seerr-level="${B}"]`);
    assert.match(await p.textContent('.acc-row[data-id="u"]'), /Requests and jobs \(admins always can\)/);
    assert.equal(await p.inputValue(`[data-seerr-level="${B}"]`), 'none');
    await p.selectOption(`[data-seerr-level="${B}"]`, 'requests');
    await p.waitForFunction(b => __mock.perms.seerr[b] === 'requests', B);
    assert.equal(await p.evaluate(() => __mock.seerrUsers[1].permissions), 32 | 16, 'Manage Requests on her Jellyseerr user');
    assert.match(await snack(p), /Ines: Also approves, declines/);
    await p.selectOption(`[data-seerr-level="${B}"]`, 'jobs');
    await p.waitForFunction(b => __mock.perms.seerr[b] === 'jobs', B);
    assert.equal(await p.evaluate(() => __mock.seerrUsers[1].permissions), 32 | 16);
    await p.selectOption(`[data-seerr-level="${B}"]`, 'none');
    await p.waitForFunction(b => __mock.perms.seerr[b] === 'none', B);
    assert.equal(await p.evaluate(() => __mock.seerrUsers[1].permissions), 32, 'taken away again');
    // Kenji has never opened Jellyseerr: nothing to give the permission to, and it says so.
    await p.selectOption(`[data-seerr-level="${C}"]`, 'jobs');
    await p.waitForFunction(() => /hasn't signed in to Jellyseerr yet/.test(document.querySelector('#snackbar').textContent));
    assert.equal(await p.evaluate(c => __mock.perms.seerr[c], C), undefined, 'not saved');
    assert.equal(await p.inputValue(`[data-seerr-level="${C}"]`), 'none');
    await p.screenshot({ path: shot('accounts'), fullPage: true });
  });

  await step('a trusted account (not an admin anywhere) manages jobs through wapa-box', async () => {
    await p.evaluate(() => {
      Object.assign(__mock.who, { admin: false, seerr: 'jobs' });
      __mock.seerrUser.permissions = 32 | 16;
    });
    await forget(p);
    await go(p, '#/requests', '#requests .request-row');
    await p.click('#view a[role=tab][href="#/requests?view=jobs"]');
    await p.waitForSelector('[data-job-row]');
    await settled(p);
    assert.equal(await p.locator('#sj-caches').count(), 0, "caches are Jellyseerr's admins' only");
    assert.equal(await p.locator('#sj-log').count(), 0, 'the log is for admins');
    await job(p, 'image-cache-cleanup').locator('[data-job-act="run"]').click();
    await p.waitForFunction(() => document.querySelector('[data-job-row="image-cache-cleanup"] .status-tag')?.textContent === 'Running');
    // Jellyseerr's Manage Requests lets her approve and delete.
    await go(p, '#/requests', '#requests .request-row');
    assert.ok(await p.locator('#requests [data-act="delete"]').count() > 0);
  });

  await step('from outside without two-factor, it says why', async () => {
    await p.evaluate(() => { __mock.seerrJobsProxy.outsideNoTwoFactor = true; });
    await go(p, `#/requests?view=jobs&n=${++nav}`, '#sj-list');
    await p.waitForFunction(() => /needs a sign-in with two-factor/.test(document.querySelector('#sj-list').textContent));
    await p.evaluate(() => { __mock.seerrJobsProxy.outsideNoTwoFactor = false; });
  });

  await step('without the jobs level there is no Jobs tab, and the route refuses', async () => {
    await p.evaluate(() => { __mock.who.seerr = 'requests'; __mock.seerrUser.permissions = 32; });
    await forget(p);
    await go(p, '#/requests', '#requests .request-row');
    assert.equal(await p.locator('#view a[role=tab][href="#/requests?view=jobs"]').count(), 0);
    await go(p, `#/requests?view=jobs&n=${++nav}`, '#requests .request-row');
    assert.equal(await p.locator('[data-job-row]').count(), 0, 'the list instead');
    const st = await p.evaluate(() => fetch('/seerr-jobs/settings/jobs/sonarr-scan/run', { method: 'POST', headers: { Authorization: authHeader(session.token) } }).then(r => r.status));
    assert.equal(st, 403);
  });

  await step('a Jellyseerr elsewhere (no route): its admins use their own session; others are told why', async () => {
    await p.evaluate(() => { Object.assign(__mock.who, { admin: false, seerr: 'jobs' }); __mock.seerrJobsProxy.on = false; __mock.seerrUser.permissions = 2; });
    await forget(p);
    await go(p, `#/requests?view=jobs&n=${++nav}`, '[data-job-row]');
    await job(p, 'download-sync-reset').locator('[data-job-act="pause"]').click();
    await p.waitForFunction(() => document.querySelector('[data-job-row="download-sync-reset"] .status-tag')?.textContent === 'Paused');
    assert.equal(await p.evaluate(() => jobsRoute), 'direct');
    await p.evaluate(() => { __mock.seerrUser.permissions = 32; });
    await forget(p);
    await go(p, `#/requests?view=jobs&n=${++nav}`, '#sj-list');
    await p.waitForFunction(() => /API key isn't on this machine/.test(document.querySelector('#sj-list').textContent));
    await p.evaluate(() => { Object.assign(__mock.who, { admin: true, seerr: 'jobs' }); __mock.seerrJobsProxy.on = true; __mock.seerrUser.permissions = 2; });
    await forget(p);
  });
  await p.context().close();

  await step('phone: the jobs without sideways scroll', async () => {
    const m = await newPage(BASE + '#/requests?view=jobs', { viewport: { width: 380, height: 760 }, tag: 'phone' });
    await m.waitForSelector('[data-job-row]');
    await settled(m);
    assert.equal(await m.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await m.screenshot({ path: shot('phone'), fullPage: true });
    await m.context().close();
  });

  await step('no script errors on any page', async () => { assert.deepEqual(problems, []); });

  await browser.close();
  console.log(`\n${results.length} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
