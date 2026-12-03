// End-to-end check of watch together (Jellyfin's SyncPlay, web/js/syncplay.js) against the offline
// preview: preview/mock.js stands in for Jellyfin's SyncPlay groups and its socket, with a clock
// 4 seconds ahead of the browser's. The preview has no real video, so a pretend <video> stands in
// (it plays, pauses, seeks and loads on cue), and these check what the player does and asks for:
// starting and joining a group, play, pause and seek going through the group and coming back as
// commands at their moment, the other people's pause and seek, loading holding the group, drift,
// leaving, the account's SyncPlay permission, and joining again after a reload.
// Usage: node tests/e2e/syncplay.js [http://127.0.0.1:PORT]   (the repo served as static files; see run.sh)
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');

const BASE = (process.argv[2] || 'http://127.0.0.1:8791') + '/preview/';
const shot = name => path.join(os.tmpdir(), `syncplay-${name}.png`);
const results = [];
let failed = 0;

async function step(name, fn) {
  try { await fn(); results.push(`ok    ${name}`); console.log(`ok    ${name}`); }
  catch (err) { failed++; console.log(`FAIL  ${name}\n      ${String(err.stack || err).split('\n').slice(0, 6).join('\n      ')}`); }
}

// A pretend video: time runs while it plays, seeks and loads take a moment, and nothing is fetched.
// window.__fake.shift(sec) moves it without a seek (as drift would), .stall() and .resume() load.
function fakeVideo() {
  const P = HTMLMediaElement.prototype;
  const all = new WeakMap();
  const S = el => {
    if (!all.has(el)) all.set(el, { src: '', paused: true, t: 0, since: 0, ready: 0, seeking: false });
    return all.get(el);
  };
  const now = () => performance.now();
  const cur = s => (s.paused || s.ready < 3 ? s.t : s.t + (now() - s.since) / 1000);
  const fire = (el, type) => el.dispatchEvent(new Event(type));
  const def = (name, get, set) => Object.defineProperty(P, name, { configurable: true, get, set });
  def('src', function () { return S(this).src; }, function (v) {
    const s = S(this);
    Object.assign(s, { src: String(v), ready: 0, t: 0, paused: true });
    setTimeout(() => {
      s.ready = 4;
      s.since = now();
      fire(this, 'loadedmetadata');
      fire(this, 'canplay');
      if (this.autoplay) this.play();
    }, 60);
  });
  def('paused', function () { return S(this).paused; });
  def('readyState', function () { return S(this).ready; });
  def('seeking', function () { return S(this).seeking; });
  def('duration', function () { return S(this).ready ? 7200 : NaN; });
  def('ended', function () { return false; });
  def('currentTime', function () { return cur(S(this)); }, function (v) {
    const s = S(this);
    s.t = +v;
    s.since = now();
    s.seeking = true;
    window.__fake.seeks.push(+v);
    fire(this, 'seeking');
    setTimeout(() => { s.seeking = false; fire(this, 'seeked'); fire(this, 'canplay'); }, 40);
  });
  P.play = function () {
    const s = S(this);
    if (s.paused) {
      s.t = cur(s);
      s.since = now();
      s.paused = false;
      window.__fake.plays.push(Date.now());
      fire(this, 'play');
      fire(this, 'playing');
    }
    return Promise.resolve();
  };
  P.pause = function () {
    const s = S(this);
    if (!s.paused) { s.t = cur(s); s.paused = true; fire(this, 'pause'); }
  };
  P.load = function () {};
  const v = () => document.querySelector('#v');
  window.__fake = {
    plays: [],
    seeks: [],
    shift(sec) { const s = S(v()); s.t = cur(s) + sec; s.since = now(); },
    stall() { const s = S(v()); s.t = cur(s); s.ready = 2; fire(v(), 'waiting'); },
    resume() { const s = S(v()); s.ready = 4; s.since = now(); fire(v(), 'canplay'); },
  };
}

(async () => {
  const browser = await chromium.launch();
  const problems = [];
  const newPage = async (url, tag) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.route(u => !u.host.startsWith('127.0.0.1'), r => r.abort());
    await context.addInitScript(fakeVideo);
    const page = await context.newPage();
    page.on('pageerror', e => problems.push(`${tag}: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource|ERR_FAILED/.test(m.text())) problems.push(`${tag}: ${m.text()}`); });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    return page;
  };
  const sp = (page, fn, arg) => page.evaluate(fn, arg);
  const requests = page => sp(page, () => window.__mock.syncplay.requests.map(r => r.name));
  const lastRequest = (page, name) => sp(page, n => window.__mock.syncplay.requests.filter(r => r.name === n).at(-1)?.body ?? null, name);
  const paused = page => sp(page, () => document.querySelector('#v').paused);
  const time = page => sp(page, () => document.querySelector('#v').currentTime);
  const groupState = page => sp(page, () => window.__mock.syncplay.group()?.State ?? null);
  const waitState = (page, state) => page.waitForFunction(s => window.__mock.syncplay.group()?.State === s, state);
  const waitPlaying = page => page.waitForFunction(() => !document.querySelector('#v').paused && window.__mock.syncplay.group()?.State === 'Playing');
  const key = async (page, k) => { await page.evaluate(() => document.activeElement?.blur()); await page.keyboard.press(k); };

  const p = await newPage(BASE + '#/item/m2', 'p');

  await step('a title page offers Watch together, which lists the groups on the server', async () => {
    await p.waitForSelector('.hero-actions [data-together]');
    assert.match(await p.textContent('.hero-actions [data-together]'), /Watch together/);
    await p.click('.hero-actions [data-together]');
    await p.waitForSelector('.sync-dialog [data-sync-join]');
    const row = await p.textContent('.sync-dialog .sync-groups');
    assert.match(row, /Ines's group/);
    assert.match(row, /Ines · Paused/);
    assert.equal(await p.inputValue('#syncName'), "Test User's group");
    assert.match(await p.textContent('[data-sync-new]'), /Start a group with Glasshouse/);
    await p.screenshot({ path: shot('dialog') });
  });

  await step("the clock is measured against Jellyfin's (4 s ahead here), over Jellyfin's socket", async () => {
    await p.waitForFunction(() => Math.abs(syncState.offset - 4000) < 250);
    const sock = await sp(p, () => window.__mock.syncplay.sockets.map(s => s.url));
    assert.equal(sock.length, 1, 'one socket');
    assert.match(sock[0], /^ws:\/\/127\.0\.0\.1:\d+\/jf\/socket\?ApiKey=t&deviceId=[\w-]+$/);
    await p.waitForFunction(() => window.__mock.syncplay.inbound.some(m => m.MessageType === 'KeepAlive'));
  });

  await step('starting a group plays this title for the group: once ready, on the group\'s cue', async () => {
    await p.click('[data-sync-new]');
    await p.waitForFunction(() => location.hash === '#/play/m2');
    await p.waitForSelector('#syncPanel:not([hidden])');
    assert.match(await p.textContent('#syncPanel'), /Test User's group/);
    assert.deepEqual(await sp(p, () => [...document.querySelectorAll('.sync-people li')].map(l => l.textContent)), ['Test User']);
    assert.equal(await p.getAttribute('#syncBtn', 'aria-pressed'), 'true');
    await waitPlaying(p);
    await p.waitForFunction(() => ['New', 'SetNewQueue', 'Ready', 'Ping'].every(r => window.__mock.syncplay.requests.some(x => x.name === r)));
    const q = await lastRequest(p, 'SetNewQueue');
    assert.deepEqual(q.PlayingQueue, ['m2']);
    const ready = await lastRequest(p, 'Ready');
    assert.equal(ready.IsPlaying, false, 'ready, but waiting for the go');
    assert.ok(ready.PlaylistItemId, 'names the video');
    assert.ok(Math.abs(Date.parse(ready.When) - (Date.now() + 4000)) < 2000, "When is on Jellyfin's clock");
    // The play happened at the group's moment (its clock, less the measured offset), not on arrival.
    const { since, skew } = await sp(p, () => ({ since: window.__mock.syncplay.group().since, skew: window.__mock.syncplay.skew }));
    const playedAt = await sp(p, () => window.__fake.plays.at(-1));
    assert.ok(Math.abs(playedAt - (since - skew)) < 200, `played ${playedAt - (since - skew)} ms from the group's moment`);
    assert.equal(await p.evaluate(() => document.querySelector('#speed').disabled), true, 'speed stays at 1× in a group');
    await p.screenshot({ path: shot('player') });
  });

  await step('pausing asks the group, and the pause comes back for everyone', async () => {
    await key(p, 'k');
    await waitState(p, 'Paused');
    assert.ok((await requests(p)).includes('Pause'));
    assert.equal(await paused(p), true);
    await p.waitForFunction(() => /Paused/.test(document.querySelector('.sync-state').textContent));
  });

  await step('play asks the group too, and waits for its go', async () => {
    const before = await sp(p, () => window.__fake.plays.length);
    await key(p, 'k');
    await waitPlaying(p);
    assert.ok((await requests(p)).includes('Unpause'));
    const { since, skew } = await sp(p, () => ({ since: window.__mock.syncplay.group().since, skew: window.__mock.syncplay.skew }));
    const plays = await sp(p, () => window.__fake.plays);
    assert.ok(plays.length > before);
    assert.ok(Math.abs(plays.at(-1) - (since - skew)) < 200, 'played at the group\'s moment');
  });

  await step('seeking asks the group to go there; everyone seeks, reports ready, and plays on', async () => {
    const t = await time(p);
    await key(p, 'l');
    await p.waitForFunction(() => window.__mock.syncplay.requests.some(r => r.name === 'Seek'));
    const seek = await lastRequest(p, 'Seek');
    assert.ok(Math.abs(seek.PositionTicks / 1e7 - (t + 10)) < 1, `asked for ${seek.PositionTicks / 1e7}, about ${t + 10}`);
    await waitPlaying(p);
    assert.ok(Math.abs((await time(p)) - (t + 10)) < 1.5);
  });

  await step("someone joins, and another person's pause and seek move this player", async () => {
    await sp(p, () => window.__mock.syncplay.others.join('Kenji'));
    await p.waitForFunction(() => [...document.querySelectorAll('.sync-people li')].some(l => l.textContent === 'Kenji'));
    await sp(p, () => window.__mock.syncplay.others.pause());
    await p.waitForFunction(() => document.querySelector('#v').paused);
    const groupPos = await sp(p, () => window.__mock.syncplay.group().pos);
    assert.ok(Math.abs((await time(p)) - groupPos) < 0.5, 'paused where the group paused');
    const pauses = (await requests(p)).filter(r => r === 'Pause').length;
    assert.equal(pauses, 1, 'a pause from the group is not sent back as a new request');
    await sp(p, () => window.__mock.syncplay.others.seek(1200));
    await p.waitForFunction(() => Math.abs(document.querySelector('#v').currentTime - 1200) < 0.5);
    await waitState(p, 'Paused');
    assert.equal(await paused(p), true, 'still paused: it was paused before the seek');
    assert.ok(!(await lastRequest(p, 'Seek')) || (await lastRequest(p, 'Seek')).PositionTicks !== 1200e7, 'the seek is not sent back');
    await sp(p, () => window.__mock.syncplay.others.play());
    await waitPlaying(p);
    await sp(p, () => window.__mock.syncplay.others.leave('Kenji'));
    await p.waitForFunction(() => ![...document.querySelectorAll('.sync-people li')].some(l => l.textContent === 'Kenji'));
  });

  await step('loading holds the group, and it plays on once this player is ready', async () => {
    await sp(p, () => window.__fake.stall());
    await waitState(p, 'Waiting');
    assert.ok((await requests(p)).includes('Buffering'));
    await p.waitForFunction(() => /Waiting for everyone/.test(document.querySelector('.sync-state').textContent));
    await sp(p, () => window.__fake.resume());
    await waitPlaying(p);
  });

  await step('a player that drifts more than a second jumps back to where the group is', async () => {
    await p.waitForTimeout(1600);   // the drift check leaves a fresh start alone
    const seeks = await sp(p, () => window.__fake.seeks.length);
    await sp(p, () => window.__fake.shift(-5));
    await p.waitForFunction(n => window.__fake.seeks.length > n, seeks, { timeout: 5000 });
    const { pos, since, skew } = await sp(p, () => ({ ...window.__mock.syncplay.group(), skew: window.__mock.syncplay.skew }));
    const expected = pos + (Date.now() + skew - since) / 1000;
    assert.ok(Math.abs((await time(p)) - expected) < 0.6, `at ${await time(p)}, the group at ${expected}`);
    assert.equal((await requests(p)).filter(r => r === 'Seek').length, 1, 'a drift fix is not a seek for the group');
  });

  await step('leaving the group: the panel goes, the video stays under this viewer\'s control', async () => {
    await p.click('[data-sync-leave]');
    await p.waitForFunction(() => !syncState.group);
    assert.ok((await requests(p)).includes('Leave'));
    assert.equal(await p.isHidden('#syncPanel'), true);
    assert.equal(await p.getAttribute('#syncBtn', 'aria-pressed'), 'false');
    assert.equal(await p.evaluate(() => document.querySelector('#speed').disabled), false);
    await key(p, 'k');
    assert.equal(await paused(p), true, 'pause works locally again');
    const n = (await requests(p)).length;
    await key(p, 'k');
    assert.equal(await paused(p), false, 'and play');
    assert.equal((await requests(p)).length, n, 'without asking anyone');
  });

  await step("joining a group from the player goes to the group's video, where the group is", async () => {
    await p.click('#syncBtn');
    await p.waitForSelector('.sync-dialog [data-sync-join]');
    await p.click('.sync-dialog [data-sync-join]');
    await p.waitForFunction(() => location.hash === '#/play/m4');
    await p.waitForSelector('#syncPanel:not([hidden])');
    await p.waitForFunction(() => Math.abs(document.querySelector('#v').currentTime - 754) < 0.5);
    await waitState(p, 'Paused');
    assert.equal(await paused(p), true, 'the group is paused, so this player is too');
    assert.equal(await sp(p, () => document.querySelector('#v').autoplay), false, "it doesn't start by itself");
    assert.deepEqual(await sp(p, () => [...document.querySelectorAll('.sync-people li')].map(l => l.textContent)), ['Ines', 'Test User']);
    assert.ok((await requests(p)).includes('Join'));
  });

  await step('a reloaded tab joins its group again', async () => {
    await p.reload({ waitUntil: 'domcontentloaded' });
    await p.waitForSelector('#syncPanel:not([hidden])');
    await p.waitForFunction(() => syncState.group?.GroupName === "Ines's group");
    const reqs = await requests(p);
    assert.deepEqual(reqs.filter(r => r === 'Leave' || r === 'Join'), ['Leave', 'Join'], 'leaves (in case Jellyfin still has it), then joins');
  });

  await step("leaving the player leaves the group, so nobody waits for this one", async () => {
    await p.click('.player-bar a[aria-label="Back"]');
    await p.waitForFunction(() => location.hash === '#/item/m4');
    await p.waitForFunction(() => !syncState.group);
    assert.deepEqual(await sp(p, () => window.__mock.syncplay.groups[0].Participants), ['Ines']);
  });

  await step('an account that may only join sees no Start button', async () => {
    await sp(p, () => { window.__mock.syncplay.access = 'JoinGroups'; });
    await p.click('.hero-actions [data-together]');
    await p.waitForSelector('.sync-dialog [data-sync-joinonly]');
    assert.equal(await p.locator('.sync-dialog [data-sync-new]').count(), 0);
    assert.equal(await p.locator('.sync-dialog [data-sync-join]').count(), 1, 'joining is still offered');
    await p.click('.sync-dialog [value=close]');
  });

  await step('an account without SyncPlay is told so, and nothing is offered', async () => {
    await sp(p, () => { window.__mock.syncplay.access = 'None'; });
    await p.click('.hero-actions [data-together]');
    await p.waitForSelector('.sync-dialog [data-sync-denied]');
    assert.match(await p.textContent('.sync-dialog [data-sync-denied]'), /isn't allowed to watch together/);
    assert.equal(await p.locator('.sync-dialog [data-sync-join], .sync-dialog [data-sync-new]').count(), 0);
    await p.click('.sync-dialog [value=close]');
  });

  await step('a refused request says why', async () => {
    // Allowed when the dialog opened, refused by the time Start is pressed.
    await sp(p, () => { window.__mock.syncplay.access = 'CreateAndJoinGroups'; });
    await p.click('.hero-actions [data-together]');
    await p.waitForSelector('.sync-dialog [data-sync-new]');
    await sp(p, () => { window.__mock.syncplay.access = 'JoinGroups'; });
    await p.click('.sync-dialog [data-sync-new]');
    await p.waitForSelector('.sync-dialog .error-text');
    assert.match(await p.textContent('.sync-dialog .error-text'), /isn't allowed/);
    assert.equal(await p.evaluate(() => location.hash), '#/item/m4', 'stays on the title page');
  });
  await p.context().close();

  await step('no script errors', async () => { assert.deepEqual(problems, []); });

  await browser.close();
  console.log(`\n${results.length} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
