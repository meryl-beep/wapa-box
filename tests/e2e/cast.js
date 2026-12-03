// End-to-end check of casting (web/js/cast.js) against the offline preview: preview/mock.js stands
// in for Google's Cast framework (a pretend Chromecast that plays on a clock and keeps what it was
// asked) and for the sign-in service's cast links. The preview has no real video, so a pretend
// <video> stands in, as in syncplay.js. These check: no Cast button until Chrome finds a TV,
// casting from where the video is, the "Playing on" panel, the address the TV gets (a cast link,
// never the token), progress reports for the TV's own play session, seeking with a key and the
// timeline, pause, subtitle and audio changes on the TV, the away-from-home note, Stop (the video
// plays here again, paused, from where the TV was), and the next episode from the TV's end.
// Usage: node tests/e2e/cast.js [http://127.0.0.1:PORT]   (the repo served as static files; see run.sh)
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');

const BASE = (process.argv[2] || 'http://127.0.0.1:8791') + '/preview/';
const shot = name => path.join(os.tmpdir(), `cast-${name}.png`);
const results = [];
let failed = 0;

async function step(name, fn) {
  try { await fn(); results.push(`ok    ${name}`); console.log(`ok    ${name}`); }
  catch (err) { failed++; console.log(`FAIL  ${name}\n      ${String(err.stack || err).split('\n').slice(0, 6).join('\n      ')}`); }
}

// A pretend video: time runs while it plays, loads take a moment, and nothing is fetched.
// Taking the src away empties it, as in a browser, so a load afterwards shows.
function fakeVideo() {
  const P = HTMLMediaElement.prototype;
  const all = new WeakMap();
  const S = el => {
    if (!all.has(el)) all.set(el, { src: '', paused: true, t: 0, since: 0, ready: 0 });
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
  def('currentSrc', function () { return S(this).src; });
  def('paused', function () { return S(this).paused; });
  def('readyState', function () { return S(this).ready; });
  def('seeking', function () { return false; });
  def('duration', function () { return S(this).ready ? 3120 : NaN; });
  def('ended', function () { return false; });
  def('currentTime', function () { return cur(S(this)); }, function (v) {
    const s = S(this);
    s.t = +v;
    s.since = now();
    fire(this, 'seeking');
    setTimeout(() => { fire(this, 'seeked'); fire(this, 'timeupdate'); }, 20);
  });
  P.play = function () {
    const s = S(this);
    if (s.paused && s.src) {
      s.t = cur(s);
      s.since = now();
      s.paused = false;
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
  const removeAttribute = Element.prototype.removeAttribute;
  P.removeAttribute = function (name) {
    if (String(name).toLowerCase() === 'src') Object.assign(S(this), { src: '', ready: 0, t: 0, paused: true });
    return removeAttribute.call(this, name);
  };
}

(async () => {
  const browser = await chromium.launch();
  const problems = [];
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.route(u => !u.host.startsWith('127.0.0.1'), r => r.abort());
  await context.addInitScript(fakeVideo);
  const p = await context.newPage();
  p.on('pageerror', e => problems.push(e.message));
  p.on('console', m => { if (m.type() === 'error' && !/Failed to load resource|ERR_FAILED/.test(m.text())) problems.push(m.text()); });
  await p.goto(BASE + '#/play/s1se1e2', { waitUntil: 'domcontentloaded' });

  const ev = (fn, arg) => p.evaluate(fn, arg);
  const cast = () => ev(() => JSON.parse(JSON.stringify({ ...window.__mock.cast, player: window.__mock.cast.player })));
  const reports = (name, sid) => ev(([n, s]) => window.__mock.reports.filter(r => r.path === n && (!s || r.body.PlaySessionId === s)).map(r => r.body), [name, sid]);
  // Reports and links reach the stand-ins after their pretend network's delay, so these wait.
  const waitReports = async (name, sid, n = 1) => {
    await p.waitForFunction(([nm, s, k]) => window.__mock.reports.filter(r => r.path === nm && (!s || r.body.PlaySessionId === s)).length >= k, [name, sid, n]);
    return reports(name, sid);
  };
  const waitProgress = (sid, t) => p.waitForFunction(([s, x]) => window.__mock.reports.some(r => r.path === '/Sessions/Playing/Progress'
    && r.body.PlaySessionId === s && Math.abs(r.body.PositionTicks / 1e7 - x) < 2), [sid, t]);
  const waitRevoked = id => p.waitForFunction(x => window.__mock.cast.revoked.includes(x), id);
  const state = () => p.textContent('#castPanel [data-cast-state]');
  const waitState = s => p.waitForFunction(x => document.querySelector('#castPanel [data-cast-state]')?.textContent === x, s);
  const near = (a, b, by, what) => assert.ok(Math.abs(a - b) <= by, `${what}: ${a}, not about ${b}`);
  // Keys go to the player only when no button has focus.
  const key = async k => { await ev(() => document.activeElement?.blur()); await p.keyboard.press(k); };
  // While the video plays here, the controls hide after three seconds; a move brings them back.
  const wake = async () => { await p.mouse.move(600, 400); await p.mouse.move(620, 420); };
  const LINK = /^http:\/\/127\.0\.0\.1:\d+\/cast\/([0-9a-f]{32})\//;
  let first = null;   // the first load the TV got

  await step('no Cast button until Chrome finds a TV; then it shows, and the video menu says so', async () => {
    await p.waitForSelector('#v');
    await p.waitForFunction(() => document.querySelector('#v').dataset.level && !document.querySelector('#v').paused);
    await p.waitForFunction(() => /No Chromecast or Google TV found/.test(document.querySelector('#castNote')?.textContent));
    assert.equal(await p.isHidden('#castBtn'), true);
    assert.equal(await p.isHidden('#airplayBtn'), true, 'no AirPlay outside Safari');
    await ev(() => window.__mock.cast.addDevice('Living Room TV'));
    await p.waitForSelector('#castBtn', { state: 'visible' });
    assert.match(await p.textContent('#castNote'), /A Chromecast or Google TV is on this network/);
    assert.equal((await cast()).options.receiverApplicationId, 'CC1AD845', "Google's Default Media Receiver");
  });

  await step('Cast: the TV plays from where the video was, and the panel says where it plays', async () => {
    await ev(() => { document.querySelector('#v').currentTime = 300; });
    assert.equal(await ev(() => document.querySelector('#v').dataset.method), 'DirectPlay');
    await wake();
    await p.click('#castBtn');
    await waitState('Playing');
    assert.match(await p.textContent('#castPanel'), /Playing on/);
    assert.equal(await p.textContent('#castPanel [data-cast-device]'), 'Living Room TV');
    assert.equal(await p.isVisible('#castPanel'), true);
    assert.equal(await ev(() => document.querySelector('#stage').classList.contains('casting')), true);
    assert.equal(await ev(() => document.querySelector('#v').paused), true, 'the video here stops');
    assert.equal(await ev(() => document.querySelector('#v').src), '', 'and stops loading');
    assert.equal(await p.isHidden('#castBtn'), true, 'the panel has the controls now');
    await p.screenshot({ path: shot('panel') });
  });

  await step('the TV gets a cast link for this episode, never the token', async () => {
    const c = await cast();
    assert.equal(c.loads.length, 1);
    first = c.loads[0];
    const [, link] = first.url.match(LINK) || [];
    assert.ok(link, `a cast address: ${first.url}`);
    assert.match(first.url, /\/cast\/[0-9a-f]{32}\/Videos\/s1se1e2\/stream\?static=true&MediaSourceId=s1se1e2&/);
    assert.doesNotMatch(first.url, /api_?key|Token|\bt\b=/i);
    assert.equal(c.links[link], 's1se1e2', 'the link is for this item');
    assert.equal(first.contentType, 'video/mp4');
    near(first.currentTime, 300, 3, 'where the TV starts');
    assert.equal(first.autoplay, true);
    assert.equal(first.title, 'The Tide Turns');
    assert.match(first.poster, new RegExp(`/cast/${link}/Items/s1se1e2/Images/Primary\\?`));
    assert.deepEqual(first.tracks.map(t => t.id), [4, 5, 6], 'the text subtitles, as WebVTT tracks');
    assert.ok(first.tracks.every(t => t.type === 'text/vtt' && t.url.includes(`/cast/${link}/Videos/s1se1e2/s1se1e2/Subtitles/`)));
    assert.deepEqual(first.activeTrackIds, [4], 'the subtitle chosen here shows on the TV');
    assert.equal(first.customData.itemId, 's1se1e2');
  });

  await step("this device's play session ends, and the TV's own one starts at the same moment", async () => {
    const local = (await waitReports('/Sessions/Playing'))[0];
    const sid = first.customData.playSessionId;
    assert.notEqual(sid, local.PlaySessionId, 'the TV has a play session of its own');
    const stopped = await waitReports('/Sessions/Playing/Stopped', local.PlaySessionId);
    assert.equal(stopped.length, 1, 'the one here is reported stopped');
    near(stopped[0].PositionTicks / 1e7, 300, 3, 'stopped at');
    const started = await waitReports('/Sessions/Playing', sid);
    assert.equal(started.length, 1);
    assert.equal(started[0].ItemId, 's1se1e2');
    assert.equal(started[0].PlayMethod, 'DirectPlay');
    assert.equal(started[0].SubtitleStreamIndex, 3);
    near(started[0].PositionTicks / 1e7, 300, 3, 'started at');
  });

  await step('seeking: the right arrow and the timeline move the TV, and Jellyfin hears of it', async () => {
    const sid = first.customData.playSessionId;
    const before = (await cast()).player.currentTime;
    await key('ArrowRight');
    await p.waitForFunction(() => window.__mock.cast.seeks.length === 1);
    near((await cast()).seeks[0], before + 10, 2, 'ten seconds on');
    await waitProgress(sid, (await cast()).seeks[0]);
    await p.click('#castPanel [data-cast-seek]');
    await p.waitForFunction(() => window.__mock.cast.seeks.length === 2);
    near((await cast()).seeks[1], 1560, 160, 'the middle of 52 minutes');
    await waitProgress(sid, (await cast()).seeks[1]);
    await p.waitForFunction(() => /^2\d:\d\d$/.test(document.querySelector('#castPanel [data-cast-clock]').textContent));
  });

  await step('pause and play go to the TV', async () => {
    await p.click('#castPanel [data-cast="play"]');
    await waitState('Paused');
    assert.equal((await cast()).player.isPaused, true);
    await p.waitForFunction(s => window.__mock.reports.some(r => r.path === '/Sessions/Playing/Progress' && r.body.PlaySessionId === s && r.body.IsPaused),
      first.customData.playSessionId);
    assert.equal(await p.getAttribute('#castPanel [data-cast="play"]', 'aria-label'), 'Play');
    await p.click('#castPanel [data-cast="play"]');
    await waitState('Playing');
  });

  await step('a text subtitle changes on the TV as it plays; Off takes it away', async () => {
    await p.click('#castPanel [data-cast-subs] [data-value="4"]');
    await p.waitForFunction(() => window.__mock.cast.tracks.length === 1);
    assert.deepEqual((await cast()).tracks[0], [5]);
    await p.click('#castPanel [data-cast-subs] [data-value=""]');
    await p.waitForFunction(() => window.__mock.cast.tracks.length === 2);
    assert.deepEqual((await cast()).tracks[1], []);
    assert.equal((await cast()).loads.length, 1, 'no new load for a text subtitle');
  });

  await step('another audio track: the TV loads it again from the same moment, on a new link; away from home, the panel says the TV must be on the same network', async () => {
    await ev(() => { window.__mock.cast.home = false; });
    const at = (await cast()).player.currentTime;
    await p.click('#castPanel [data-cast-audio] [data-value="2"]');
    await p.waitForFunction(() => window.__mock.cast.loads.length === 2);
    await waitState('Playing');
    const c = await cast();
    const load = c.loads[1];
    assert.match(load.url, /\/Videos\/s1se1e2\/master\.m3u8\?.*AudioStreamIndex=2/);
    assert.doesNotMatch(load.url, /api_?key/i);
    assert.equal(load.contentType, 'application/x-mpegURL');
    near(load.currentTime, at, 3, 'where the TV carries on');
    const oldLink = first.url.match(LINK)[1];
    assert.notEqual(load.url.match(LINK)[1], oldLink, 'a new link');
    await waitRevoked(oldLink);   // the old link ended
    assert.equal((await waitReports('/Sessions/Playing/Stopped', first.customData.playSessionId)).length, 1, 'the old play session ended');
    await p.waitForSelector('#castPanel [data-cast-note]:not([hidden])');
    assert.match(await p.textContent('#castPanel [data-cast-note]'), /same network as this device/);
    await ev(() => { window.__mock.cast.home = true; });
    // Back to the file's own audio: the TV plays the file itself again.
    await p.click('#castPanel [data-cast-audio] [data-value="1"]');
    await p.waitForFunction(() => window.__mock.cast.loads.length === 3);
    await waitState('Playing');
    assert.equal((await cast()).loads[2].contentType, 'video/mp4');
    assert.equal(await p.isHidden('#castPanel [data-cast-note]'), true, 'at home again');
  });

  await step('Stop: the TV stops, and the video is back here, paused where the TV was', async () => {
    const c = await cast();
    const sid = c.loads[2].customData.playSessionId;
    const link = c.loads[2].url.match(LINK)[1];
    await p.click('#castPanel [data-cast="stop"]');
    await p.waitForSelector('#castPanel', { state: 'hidden' });
    const at = (await waitReports('/Sessions/Playing/Stopped', sid))[0].PositionTicks / 1e7;
    assert.ok(at > 1500, `the TV's session is reported stopped where it was (${at})`);
    assert.equal(await ev(() => document.querySelector('#stage').classList.contains('casting')), false);
    assert.equal((await cast()).ended, 1, 'the session with the TV ended');
    await waitRevoked(link);   // its link ended
    await p.waitForFunction(() => /\/jf\/Videos\/s1se1e2\//.test(document.querySelector('#v').src));
    await p.waitForFunction(a => Math.abs(document.querySelector('#v').currentTime - a) < 2, at);
    assert.equal(await ev(() => document.querySelector('#v').paused), true, 'paused, to go on when wanted');
    assert.equal(await ev(() => document.querySelector('#subs').value), '', 'subtitles off, as chosen on the TV');
    assert.equal(await ev(() => document.querySelector('#v').dataset.method), 'DirectPlay');
    await p.waitForSelector('#castBtn', { state: 'visible' });
    const plays = (await reports('/Sessions/Playing')).length;
    await key('k');
    await p.waitForFunction(n => window.__mock.reports.filter(r => r.path === '/Sessions/Playing').length > n, plays);
    assert.equal(await ev(() => document.querySelector('#v').paused), false, 'and it plays here again');
  });

  await step('the episode ends on the TV: watched, and the next one plays there from the panel', async () => {
    const loads = (await cast()).loads.length;
    await wake();
    await p.click('#castBtn');
    await p.waitForFunction(n => window.__mock.cast.loads.length > n, loads);
    await waitState('Playing');
    const sid = (await cast()).loads.at(-1).customData.playSessionId;
    await ev(() => window.__mock.cast.finish());
    await p.waitForSelector('#castPanel [data-cast-next]:not([hidden])');
    assert.equal(await state(), 'Finished');
    assert.match(await p.textContent('#castPanel [data-cast-next]'), /Fog Bell/);
    const stopped = await waitReports('/Sessions/Playing/Stopped', sid);
    near(stopped.at(-1).PositionTicks / 1e7, 3120, 2, 'stopped at the end');
    await p.click('#castPanel [data-cast-next] [data-next]');
    await p.waitForFunction(() => location.hash === '#/play/s1se1e3');
    await p.waitForFunction(() => window.__mock.cast.loads.at(-1)?.customData.itemId === 's1se1e3');
    await waitState('Playing');
    assert.equal(await p.textContent('#castPanel [data-cast-device]'), 'Living Room TV');
    assert.equal(await ev(() => document.querySelector('#v').paused), true, 'nothing plays here');
    await p.click('#castPanel [data-cast="stop"]');
    await p.waitForSelector('#castPanel', { state: 'hidden' });
    await p.waitForFunction(() => /\/jf\/Videos\/s1se1e3\//.test(document.querySelector('#v').src));
  });

  await step('no script errors', async () => { assert.deepEqual(problems, []); });

  await browser.close();
  console.log(`\n${results.length} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
