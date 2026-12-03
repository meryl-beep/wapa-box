// End-to-end check of Saved on this device against the offline preview (preview/mock.js stands in
// for Jellyfin's file download and its MP4 copies): the button on title pages and when it hides,
// the dialog's choices and sizes, saving the original with a pause and a resume from the same byte,
// the files in the browser's private storage, the Saved page, playing the saved copy from this
// device with its subtitles, watching with no connection and the place reaching Jellyfin later,
// Save season (a line, at 720p, with one cancelled while it waits), deleting, and the service
// worker opening the Saved page with no connection (web/js/saved.js, web/sw.js).
// Each browser gets its own profile folder, so the private storage and the worker behave as they
// would for a person. The saved copy that plays is a real WebM, recorded in the page from a canvas,
// as Playwright's Chromium has no H.264.
// Usage: node tests/e2e/saved.js [http://127.0.0.1:PORT]   (the repo served as static files; see run.sh)
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const BASE = (process.argv[2] || 'http://127.0.0.1:8791') + '/preview/';
const results = [];
let failed = 0;

async function step(name, fn) {
  try { await fn(); results.push(`ok    ${name}`); console.log(`ok    ${name}`); }
  catch (err) { failed++; console.log(`FAIL  ${name}\n      ${String(err.stack || err).split('\n').slice(0, 6).join('\n      ')}`); }
}

// Polls fn (in node) until it gives something truthy.
async function until(fn, what, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 100));
  }
}

(async () => {
  const problems = [];
  const dirs = [];
  const contexts = [];
  const open = async ({ tag = 'page', init } = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-saved-e2e-'));
    dirs.push(dir);
    const context = await chromium.launchPersistentContext(dir, { viewport: { width: 1280, height: 900 } });
    contexts.push(context);
    await context.route(u => !u.host.startsWith('127.0.0.1'), r => r.abort());
    if (init) await context.addInitScript(init);
    const page = await context.newPage();
    // The offline steps make every server call fail on purpose; those failures aren't problems.
    const expected = /Failed to load resource|ERR_FAILED|ERR_INTERNET_DISCONNECTED|Failed to fetch|network error/;
    page.on('pageerror', e => { if (!expected.test(e.message)) problems.push(`${tag}: ${e.message}`); });
    page.on('console', m => { if (m.type() === 'error' && !expected.test(m.text())) problems.push(`${tag}: ${m.text()}`); });
    return { context, page };
  };
  const go = (page, hash) => page.evaluate(h => { location.hash = h; }, hash);
  const snackSays = (page, re) => page.waitForFunction(r => new RegExp(r).test(document.querySelector('#snackbar')?.textContent || ''), re.source);
  const dialogClosed = page => page.waitForFunction(() => !document.querySelector('dialog.request-dialog[open]'));
  const confirmYes = async page => { await page.click('dialog.request-dialog[open] [value="yes"]'); await dialogClosed(page); };
  // A saved title's record, as saved.js keeps it, or null.
  const rec = (page, id) => page.evaluate(i => savedGet(i).then(r => (r ? JSON.parse(JSON.stringify(r)) : null)), id);
  // A file in the private storage (wapa-saved/<user>/<item>/<name>): its size and, for subtitles, its text. null if missing.
  const opfs = (page, item, name) => page.evaluate(async ([i, n]) => {
    try {
      const root = await navigator.storage.getDirectory();
      const dir = await (await (await root.getDirectoryHandle('wapa-saved')).getDirectoryHandle('u')).getDirectoryHandle(i);
      const f = await (await dir.getFileHandle(n)).getFile();
      return { size: f.size, text: n.endsWith('.vtt') ? await f.text() : '', head: [...new Uint8Array(await f.slice(0, 4).arrayBuffer())] };
    } catch {
      return null;
    }
  }, [item, name]);
  // The item folders kept for the test account.
  const folders = page => page.evaluate(async () => {
    try {
      const root = await navigator.storage.getDirectory();
      const mine = await (await root.getDirectoryHandle('wapa-saved')).getDirectoryHandle('u');
      const out = [];
      for await (const name of mine.keys()) out.push(name);
      return out.sort();
    } catch {
      return [];
    }
  });
  const button = page => page.locator('.hero-actions [data-save-title]');
  const buttonState = page => page.getAttribute('.hero-actions [data-save-title]', 'data-state');
  const choices = page => page.$$eval('dialog.save-dialog[open] .save-quality label', ls => ls.map(l => {
    const i = l.querySelector('input');
    return [i.value, l.querySelector('span').textContent, l.querySelector('.support').textContent, i.disabled];
  }));
  const checked = page => page.$eval('dialog.save-dialog[open] [name="quality"]:checked', i => i.value);
  const showing = page => page.evaluate(() => [...document.querySelectorAll('#v track')].find(t => t.track.mode === 'showing')?.dataset.index ?? null);

  const { context: ctx, page: p } = await open();
  await p.goto(BASE + '#/item/m1', { waitUntil: 'domcontentloaded' });

  await step('a movie page offers Save to this device (the preview is a secure page)', async () => {
    await p.waitForSelector('.hero-actions [data-save-title]');
    assert.equal(await p.evaluate(() => isSecureContext), true);
    assert.match(await button(p).textContent(), /Save to this device$/);
    assert.equal(await buttonState(p), 'none');
    assert.equal(await p.isHidden('[data-nav="saved"]'), true, 'nothing saved, so no Saved in the menu');
  });

  await step('the button hides when the account may not download', async () => {
    await p.evaluate(() => localStorage.setItem('mock:noContentDownloads', '1'));
    await p.reload({ waitUntil: 'domcontentloaded' });
    await p.waitForSelector('.hero-actions');
    assert.equal(await p.evaluate(() => savedAllowed()), false);
    await p.waitForTimeout(400);
    assert.equal(await button(p).count(), 0);
    await p.evaluate(() => localStorage.removeItem('mock:noContentDownloads'));
  });

  await step('the button hides in TV mode', async () => {
    await p.goto(BASE + '?tv#/item/m1', { waitUntil: 'domcontentloaded' });
    await p.waitForSelector('.hero-actions');
    await p.waitForTimeout(800);
    assert.equal(await p.evaluate(() => tvOn()), true);
    assert.equal(await button(p).count(), 0);
    await p.evaluate(() => localStorage.removeItem('tvMode'));
    await p.goto(BASE + '#/item/m1', { waitUntil: 'domcontentloaded' });
    await p.waitForSelector('.hero-actions [data-save-title]');
  });

  await step('the dialog lists each version\'s choices with their sizes', async () => {
    await button(p).click();
    await p.waitForSelector('dialog.save-dialog[open] .save-quality');
    assert.match(await p.textContent('dialog.save-dialog[open] h2'), /The Long Night/);
    // The 4K remux (MKV) doesn't play here as it is: only smaller copies, with estimates.
    assert.deepEqual(await choices(p), [
      ['1080p', '1080p', 'about 5.4 GB', false],
      ['720p', '720p', 'about 2.1 GB', false],
      ['480p', '480p', 'about 1.1 GB', false],
    ]);
    assert.equal(await checked(p), '720p');
    const subs = await p.$$eval('dialog.save-dialog[open] select[name="sub"] option', os => os.map(o => o.textContent));
    assert.deepEqual(subs, ['Off', 'English - SUBRIP', 'German - SUBRIP', 'English - PGS · burned in']);
    // The 1080p web file (MP4) plays as it is: the original first, with its exact size.
    await p.selectOption('dialog.save-dialog[open] select[name="version"]', 'm1b');
    await p.waitForFunction(() => document.querySelector('dialog.save-dialog[open] [name="quality"][value="original"]'));
    assert.deepEqual(await choices(p), [
      ['original', 'Original file', '5.9 GB', false],
      ['1080p', '1080p', 'about 5.4 GB', false],
      ['720p', '720p', 'about 2.1 GB', false],
      ['480p', '480p', 'about 1.1 GB', false],
    ]);
    assert.equal(await checked(p), '720p', 'the original is much bigger than a 720p copy, so 720p starts picked');
    assert.match(await p.textContent('dialog.save-dialog[open] .save-notes'), /The text subtitle is saved too/);
    assert.match(await p.textContent('dialog.save-dialog[open] .save-notes'), /Free on this device: /);
  });

  let pausedAt = 0;
  await step('saving the original shows progress, pauses, and carries on from the same byte', async () => {
    await p.evaluate(() => { __mock.saved.delay = 150; __mock.saved.requests.length = 0; });
    await p.check('dialog.save-dialog[open] [name="quality"][value="original"]');
    await p.click('dialog.save-dialog[open] [value="save"]');
    await dialogClosed(p);
    await snackSays(p, /Saving to this device\. Follow it on the Saved page\./);
    await p.waitForFunction(() => document.querySelector('[data-save-title]')?.dataset.state === 'saving');
    await p.waitForFunction(() => /Saving · \d+%/.test(document.querySelector('[data-save-title]').textContent));
    await button(p).click();
    await p.waitForFunction(() => location.hash === '#/saved');
    const row = p.locator('#saved-going-list .saved-going[data-key="u:m1"]');
    await row.waitFor();
    assert.equal(await p.isVisible('[data-nav="saved"]'), true);
    await until(async () => (await rec(p, 'm1'))?.bytes > 400000, 'some of the file to arrive');
    assert.equal(await row.getAttribute('data-state'), 'down');
    assert.equal(await row.locator('.dl-state').textContent(), 'Saving');
    assert.match(await row.locator('.dl-name').textContent(), /^The Long Night$/);
    // Clicked straight on the button: in CI's headless browser, waiting for it to hold still while the
    // save moves the progress bar beside it can outlast the save (checked by hand in the preview).
    await row.locator('[data-act="toggle"]').dispatchEvent('click');
    await p.waitForFunction(() => document.querySelector('.saved-going[data-key="u:m1"]')?.dataset.state === 'paused');
    assert.equal(await row.locator('.dl-state').textContent(), 'Paused');
    assert.equal(await row.locator('[data-act="toggle"]').getAttribute('aria-label'), 'Resume The Long Night');
    const r = await rec(p, 'm1');
    assert.equal(r.state, 'paused');
    pausedAt = r.bytes;
    assert.ok(pausedAt > 0 && pausedAt < 3e6, `paused part way (${pausedAt} bytes)`);
    assert.equal((await opfs(p, 'm1', 'video')).size, pausedAt, 'what arrived before the pause is on the device');
    await p.evaluate(() => { __mock.saved.delay = 20; });
    await row.locator('[data-act="toggle"]').dispatchEvent('click');
    await until(async () => (await rec(p, 'm1'))?.state === 'done', 'the save to finish');
    const asked = (await p.evaluate(() => __mock.saved.requests)).filter(x => x.kind === 'file');
    assert.equal(asked.length, 2, 'asked once, then once more from where it stopped');
    assert.deepEqual(asked.map(x => x.url), ['/jf/Items/m1b/Download', '/jf/Items/m1b/Download']);
    assert.equal(asked[0].range, '');
    assert.equal(asked[1].range, `bytes=${pausedAt}-`);
    assert.equal(asked[1].ifRange, '"mock-file-1"', 'a changed file would start over');
    assert.ok(asked.every(x => x.signedIn), 'the sign-in goes in the header');
    assert.ok(asked.every(x => !/api_?key|token/i.test(x.url)), 'never in the address');
  });

  await step('the whole file is on the device, with its subtitle, its poster and its record', async () => {
    const video = await opfs(p, 'm1', 'video');
    assert.equal(video.size, 3e6);
    // The stand-in's bytes count up (k % 251): any gap or repeat at the resume would show.
    const whole = await p.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const dir = await (await (await root.getDirectoryHandle('wapa-saved')).getDirectoryHandle('u')).getDirectoryHandle('m1');
      const b = new Uint8Array(await (await (await dir.getFileHandle('video')).getFile()).arrayBuffer());
      for (let k = 0; k < b.length; k++) if (b[k] !== k % 251) return k;
      return -1;
    });
    assert.equal(whole, -1, 'the file matches byte for byte');
    const sub = await opfs(p, 'm1', 'sub-2.vtt');
    assert.match(sub.text, /^WEBVTT/);
    assert.match(sub.text, /Stand-in subtitle, track 2/);
    assert.ok((await opfs(p, 'm1', 'poster'))?.size > 0, 'the poster');
    const r = await rec(p, 'm1');
    assert.equal(r.size, 3e6);
    assert.equal(r.plan.direct, true);
    assert.equal(r.plan.sourceId, 'm1b');
    assert.deepEqual(r.subs.map(s => s.file), ['sub-2.vtt']);
    assert.equal(r.poster, 'image/svg+xml');
    assert.equal(r.type, 'Movie');
    assert.equal(r.runtime, 88 * 60);
  });

  await step('the Saved page lists it, and the movie page says it is saved', async () => {
    const item = p.locator('#saved-list .saved-item[data-key="u:m1"]');
    await item.waitFor();
    assert.equal(await p.isHidden('#saved-going'), true, 'nothing still coming');
    assert.equal(await item.locator('.title').textContent(), 'The Long Night');
    assert.equal(await item.locator('.meta').textContent(), '2024 · 88 min · 3.0 MB · Original');
    assert.equal(await item.locator('a.list-item').getAttribute('href'), '#/play/m1');
    await p.waitForFunction(() => /blob:/.test(document.querySelector('.saved-item[data-key="u:m1"] .saved-thumb')?.style.backgroundImage || ''));
    await p.waitForFunction(() => /Saved here: 3\.0 MB/.test(document.querySelector('#saved-status').textContent));
    assert.equal(await p.getAttribute('[data-nav="saved"]', 'aria-current'), 'page');
    await go(p, '#/item/m1');
    await p.waitForFunction(() => document.querySelector('[data-save-title]')?.dataset.state === 'done');
    assert.match(await button(p).textContent(), /Saved on this device$/);
  });

  await step('a saved episode plays from this device, with its subtitles, and asks Jellyfin for nothing to play', async () => {
    // A real video to play: a few seconds of a canvas, recorded as WebM.
    const size = await p.evaluate(async () => {
      const c = document.createElement('canvas');
      c.width = 320;
      c.height = 180;
      c.style.cssText = 'position:fixed;left:0;top:0;width:32px;height:18px;opacity:0.01;pointer-events:none';
      document.body.append(c);
      const g = c.getContext('2d');
      const type = ['video/webm;codecs=vp8', 'video/webm;codecs=vp9', 'video/webm'].find(t => MediaRecorder.isTypeSupported(t));
      const recorder = new MediaRecorder(c.captureStream(25), { mimeType: type });
      const parts = [];
      recorder.ondataavailable = e => { if (e.data.size) parts.push(e.data); };
      let n = 0;
      const draw = () => { g.fillStyle = `hsl(${(n++ * 9) % 360} 60% 40%)`; g.fillRect(0, 0, 320, 180); };
      draw();
      const timer = setInterval(draw, 40);
      const stopped = new Promise(r => { recorder.onstop = r; });
      recorder.start(500);
      await new Promise(r => setTimeout(r, 6000));
      recorder.stop();
      await stopped;
      clearInterval(timer);
      c.remove();
      __mock.saved.body = new Blob(parts, { type: 'video/webm' });
      return __mock.saved.body.size;
    });
    assert.ok(size > 1000, `a recording (${size} bytes)`);
    await go(p, '#/item/s2se1e3');
    await p.waitForFunction(() => document.querySelector('[data-save-title]')?.dataset.state === 'none');
    await button(p).click();
    await p.waitForSelector('dialog.save-dialog[open] [name="quality"][value="original"]');
    assert.match(await p.textContent('dialog.save-dialog[open] h2'), /Undertow · S1E3/);
    await p.check('dialog.save-dialog[open] [name="quality"][value="original"]');
    await p.click('dialog.save-dialog[open] [value="save"]');
    await dialogClosed(p);
    await until(async () => (await rec(p, 's2se1e3'))?.state === 'done', 'the episode to be saved');
    const video = await opfs(p, 's2se1e3', 'video');
    assert.equal(video.size, size);
    assert.deepEqual(video.head, [0x1a, 0x45, 0xdf, 0xa3], 'a WebM file');
    assert.deepEqual((await rec(p, 's2se1e3')).subs.map(s => s.index), [3, 4, 5]);

    // Every request from here on, to show nothing asks the server for the video.
    await p.evaluate(() => {
      window.__calls = [];
      const f = window.fetch;
      window.fetch = (u, o) => { window.__calls.push(String(u)); return f(u, o); };
    });
    const before = await p.evaluate(() => __mock.reports.length);
    await go(p, '#/play/s2se1e3');
    await p.waitForSelector('.saved-player #v');
    await p.waitForFunction(() => document.querySelector('#v').readyState >= 1, null, { timeout: 15000 });
    assert.match(await p.evaluate(() => document.querySelector('#v').currentSrc), /^blob:/);
    assert.equal(await p.textContent('.saved-heading .title'), 'Undertow · S1E3 · Fog Bell');
    assert.deepEqual(await p.$$eval('#v track', ts => ts.map(t => t.dataset.index)), ['3', '4', '5']);
    assert.equal(await showing(p), '3', "the episode's default subtitle shows");
    assert.equal(await p.getAttribute('[data-stream]', 'href'), '#/play/s2se1e3?stream=1');
    assert.equal(await p.isVisible('[data-stream]'), true);
    assert.equal(await p.textContent('.saved-note'), 'Playing the copy on this device.');
    assert.equal(await p.evaluate(async () => { const v = document.querySelector('#v'); v.muted = true; await v.play(); return v.paused; }), false);
    await p.waitForFunction(() => document.querySelector('#v').currentTime > 0.3, null, { timeout: 15000 });
    await until(() => p.evaluate(n => __mock.reports.slice(n).some(r => r.path === '/Sessions/Playing' && r.body.ItemId === 's2se1e3'
      && r.body.PlayMethod === 'DirectPlay'), before), 'Jellyfin to hear it playing');
    await p.evaluate(() => document.querySelector('#v').pause());
    const calls = await p.evaluate(() => window.__calls);
    assert.deepEqual(calls.filter(u => /PlaybackInfo|stream\.mp4|\/Download|\/Videos\//.test(u)), []);
    // Leaving sends where it stopped, as the server can be reached.
    await go(p, '#/saved');
    await until(async () => (await rec(p, 's2se1e3'))?.posAt > 0 && !(await rec(p, 's2se1e3')).pending, 'the place to reach Jellyfin');
  });

  await step('with no connection the saved copy still plays, and where it stopped reaches Jellyfin later', async () => {
    const before = await p.evaluate(() => __mock.reports.length);
    await ctx.setOffline(true);
    await go(p, '#/play/s2se1e3');
    await p.waitForFunction(() => /^No connection: playing the copy on this device\./.test(document.querySelector('.saved-note')?.textContent || ''));
    assert.equal(await p.isHidden('[data-stream]'), true, 'no Stream from the server with no server');
    await p.waitForFunction(() => document.querySelector('#v').readyState >= 1, null, { timeout: 15000 });
    await p.evaluate(async () => { const v = document.querySelector('#v'); v.muted = true; await v.play(); });
    await p.waitForFunction(() => document.querySelector('#v').currentTime > 0.8, null, { timeout: 15000 });
    await p.evaluate(() => document.querySelector('#v').pause());
    await until(async () => (await rec(p, 's2se1e3'))?.pending, 'the place to be kept on the device');
    await go(p, '#/saved');
    await p.waitForFunction(() => /^No connection/.test(document.querySelector('#saved-status')?.textContent || ''));
    assert.match(await p.textContent('.saved-item[data-key="u:s2se1e3"]'), /Where you stopped goes to the server once it can be reached\./);
    const r = await rec(p, 's2se1e3');
    assert.ok(r.pos > 0.5, `the place (${r.pos} s)`);
    assert.equal(await p.evaluate(() => __mock.reports.length), before, 'nothing reached the server while offline');
    await ctx.setOffline(false);
    const stopped = await until(() => p.evaluate(n => __mock.reports.slice(n)
      .find(x => x.path === '/Sessions/Playing/Stopped' && x.body.ItemId === 's2se1e3'), before), 'the place to be sent');
    assert.ok(stopped.body.PositionTicks > 0.5e7, `the place in ticks (${stopped.body.PositionTicks})`);
    assert.equal(stopped.body.PlayMethod, 'DirectPlay');
    await until(async () => !(await rec(p, 's2se1e3')).pending, 'the record to be marked sent');
    await p.waitForFunction(() => !/Where you stopped/.test(document.querySelector('.saved-item[data-key="u:s2se1e3"]')?.textContent || 'x'));
  });

  await step('Save season saves the picked episodes at 720p, one after another; one waiting is cancelled', async () => {
    await p.evaluate(() => { __mock.saved.body = null; __mock.saved.delay = 150; __mock.saved.requests.length = 0; });
    await go(p, '#/item/s2');
    await p.waitForSelector('.saved-season [data-save-season]');
    await p.waitForFunction(() => /1 of 6 saved on this device/.test(document.querySelector('.saved-season-note')?.textContent || ''));
    assert.equal(await p.locator('#list a[href="#/play/s2se1e3"] .saved-mark[data-state="done"]').count(), 1);
    await p.click('.saved-season [data-save-season]');
    await p.waitForSelector('dialog.save-dialog[open] .save-eps');
    const eps = await p.$$eval('dialog.save-dialog[open] .save-eps label', ls => ls.map(l =>
      [l.querySelector('input').value, l.querySelector('input').checked, l.querySelector('input').disabled, l.querySelector('.support').textContent]));
    assert.deepEqual(eps.map(e => e[0]), ['s2se1e1', 's2se1e2', 's2se1e3', 's2se1e4', 's2se1e5', 's2se1e6']);
    assert.deepEqual(eps[2], ['s2se1e3', false, true, 'Saved'], 'the saved one is ticked off');
    assert.ok(eps.filter(e => e[0] !== 's2se1e3').every(e => e[1] && !e[2]), 'the rest start ticked');
    await p.uncheck('dialog.save-dialog[open] .save-eps input[value="s2se1e1"]');
    await p.uncheck('dialog.save-dialog[open] .save-eps input[value="s2se1e2"]');
    await p.check('dialog.save-dialog[open] [name="quality"][value="720p"]');
    // Three 52-minute episodes: 3 × (3 Mbps + 192 kbps) / 8 × 3120 s.
    assert.equal(await p.textContent('dialog.save-dialog[open] [data-size="720p"]'), 'about 3.7 GB');
    assert.equal(await p.textContent('dialog.save-dialog[open] [data-size="480p"]'), 'about 2.0 GB');
    await p.click('dialog.save-dialog[open] [value="save"]');
    await dialogClosed(p);
    await snackSays(p, /Saving 3 episodes to this device, one after another\./);
    await go(p, '#/saved');
    await p.waitForFunction(() => document.querySelectorAll('#saved-going-list .saved-going').length === 3);
    assert.deepEqual(await p.$$eval('#saved-going-list .saved-going', rs => rs.map(r => r.dataset.key)),
      ['u:s2se1e4', 'u:s2se1e5', 'u:s2se1e6'], 'in episode order');
    const last = p.locator('.saved-going[data-key="u:s2se1e6"]');
    assert.equal(await last.locator('.dl-state').textContent(), 'Waiting');
    await last.locator('[data-act="cancel"]').click();
    await confirmYes(p);
    await p.waitForFunction(() => !document.querySelector('.saved-going[data-key="u:s2se1e6"]'));
    // One at a time: while the first saves, the next waits (read in one go, so the rows agree).
    const rows = await p.evaluate(() => [...document.querySelectorAll('#saved-going-list .saved-going')]
      .map(r => [r.dataset.key, r.querySelector('.dl-state').textContent]));
    // (Episode 4 may already be done on a slow machine, leaving 5 saving alone.)
    if (rows[0]?.[0] === 'u:s2se1e4' && rows[0][1] === 'Saving') assert.deepEqual(rows[1], ['u:s2se1e5', 'Waiting']);
    let most = 0;
    await until(async () => {
      const s = await p.evaluate(async () => (await savedMine()).map(r => [r.itemId, r.state]));
      most = Math.max(most, s.filter(x => x[1] === 'saving').length);
      return ['s2se1e4', 's2se1e5'].every(id => s.find(x => x[0] === id)?.[1] === 'done');
    }, 'both episodes', 40000);
    assert.equal(most, 1, 'never two saving at once');
    assert.equal(await rec(p, 's2se1e6'), null, 'the cancelled one is gone');
    const copies = (await p.evaluate(() => __mock.saved.requests)).filter(x => x.kind === 'copy');
    assert.deepEqual(copies.map(x => x.url.match(/\/Videos\/(\w+)\//)[1]), ['s2se1e4', 's2se1e5'], 'one after another, in order');
    for (const x of copies) {
      const q = new URL(x.url, 'http://x').searchParams;
      assert.equal(q.get('MaxHeight'), '720');
      assert.equal(q.get('VideoBitRate'), '3000000');
      assert.equal(q.get('VideoCodec'), 'h264');
      assert.equal(q.get('AudioCodec'), 'aac');
      assert.ok(q.get('PlaySessionId'), 'a play session for the copy');
      assert.equal(x.signedIn, true);
      assert.doesNotMatch(x.url, /api_?key|token/i);
    }
    const r = await rec(p, 's2se1e4');
    assert.equal(r.plan.direct, false);
    assert.equal(r.plan.level.id, '720p');
    assert.equal(r.size, 1e6);
    assert.equal(r.subs.length, 3);
    await go(p, '#/item/s2');
    await p.waitForFunction(() => /3 of 6 saved on this device/.test(document.querySelector('.saved-season-note')?.textContent || ''));
    assert.equal(await p.locator('#list .saved-mark[data-state="done"]').count(), 3);
  });

  await step('deleting one title, then everything', async () => {
    await go(p, '#/saved');
    await p.waitForFunction(() => document.querySelectorAll('#saved-list .saved-item').length === 4);
    assert.deepEqual(await p.$$eval('#saved-list .saved-item', rs => rs.map(r => r.dataset.key)),
      ['u:m1', 'u:s2se1e3', 'u:s2se1e4', 'u:s2se1e5'], 'films and shows by name, then season and episode');
    assert.deepEqual(await folders(p), ['m1', 's2se1e3', 's2se1e4', 's2se1e5']);
    await p.click('[data-del="u:s2se1e4"]');
    assert.match(await p.textContent('dialog.request-dialog[open]'), /Delete Undertow · S1E4 · Slack Water\?/);
    await confirmYes(p);
    await snackSays(p, /Deleted from this device\./);
    await p.waitForFunction(() => document.querySelectorAll('#saved-list .saved-item').length === 3);
    assert.deepEqual(await folders(p), ['m1', 's2se1e3', 's2se1e5']);
    await p.click('[data-del-all]');
    assert.match(await p.textContent('dialog.request-dialog[open]'), /3 titles/);
    await confirmYes(p);
    await snackSays(p, /Everything saved here is deleted\./);
    await p.waitForFunction(() => /Nothing saved yet/.test(document.querySelector('#saved-list').textContent));
    assert.deepEqual(await folders(p), []);
    assert.equal(await p.evaluate(async () => (await savedMine()).length), 0);
    assert.equal(await p.isHidden('#saved-actions'), true);
  });

  // A second browser, with the service worker on (the preview stubs it unless mock:sw is set).
  const { context: ctx2, page: q } = await open({ tag: 'worker', init: () => { try { localStorage.setItem('mock:sw', '1'); } catch {} } });

  await step('the service worker keeps the app, and with no connection it opens on the Saved page', async () => {
    await q.goto(BASE + '#/', { waitUntil: 'domcontentloaded' });
    await q.waitForSelector('#view .section, #view .empty', { timeout: 15000 }).catch(() => {});
    await q.waitForFunction(() => navigator.serviceWorker.controller, null, { timeout: 20000 });
    assert.match(await q.evaluate(() => navigator.serviceWorker.controller.scriptURL), /\/preview\/sw\.js$/);
    const keys = await until(async () => {
      const k = await q.evaluate(async () => (await caches.has('wapa-app-1')) ? (await (await caches.open('wapa-app-1')).keys()).map(r => r.url) : []);
      return k.some(u => u.endsWith('/web/js/saved.js')) && k;
    }, 'the app files to be kept');
    const origin = new URL(BASE).origin;
    assert.ok(keys.includes(`${origin}/preview/`), 'the page');
    for (const f of ['/preview/mock.js', '/web/js/core.js', '/web/js/router.js', '/web/css/components.css', '/web/css/fonts.css']) {
      assert.ok(keys.includes(origin + f), f);
    }
    assert.ok(keys.some(u => /\/web\/vendor\/fonts\/[^/]+\.woff2$/.test(u)), 'the fonts the style sheets name');
    // A file the server doesn't have, only the worker's copy: proof the copy is what answers offline.
    await q.evaluate(async () => {
      const c = await caches.open('wapa-app-1');
      await c.put(new URL('../web/js/kept-only.js', location.href).href, new Response('// kept', { headers: { 'Content-Type': 'text/javascript' } }));
    });
    await ctx2.setOffline(true);
    assert.equal(await q.evaluate(async () => (await fetch('../web/js/kept-only.js')).text()), '// kept');
    await q.reload({ waitUntil: 'domcontentloaded' });
    await q.waitForFunction(() => location.hash === '#/saved' && /^No connection/.test(document.querySelector('#saved-status')?.textContent || ''),
      null, { timeout: 20000 });
    await snackSays(q, /Can't reach the server\. Here's what's saved on this device\./);
    assert.match(await q.textContent('#saved-list'), /Nothing saved yet/);
    await ctx2.setOffline(false);
    const after = await q.evaluate(async () => (await (await caches.open('wapa-app-1')).keys()).map(r => r.url));
    assert.deepEqual(after.filter(u => /\/(jf|auth|seerr|tr|cast)\/|\?/.test(new URL(u).pathname + new URL(u).search)), [],
      'nothing from Jellyfin, the sign-in or the other services, and no address with a query');
  });

  await step('no page errors', async () => {
    assert.deepEqual(problems, []);
  });

  for (const c of contexts) await c.close().catch(() => {});
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  console.log(`\n${results.length} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
