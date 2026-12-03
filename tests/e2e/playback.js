// End-to-end check of the player against the offline preview (preview/mock.js stands in for
// Jellyfin): Resume from a title page, the version, quality, audio, and subtitle menus and what
// each choice does, the video in front of the CRT overlay, speed, night mode, the info panel, and
// choices that carry from one episode to the next (web/js/player.js, web/js/playback.js).
// The preview has no real video, so these check what the player asks for, not the picture.
// Usage: node tests/e2e/playback.js [http://127.0.0.1:PORT]   (the repo served as static files; see run.sh)
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');

const BASE = (process.argv[2] || 'http://127.0.0.1:8791') + '/preview/';
const shot = name => path.join(os.tmpdir(), `playback-${name}.png`);
const results = [];
let failed = 0;

async function step(name, fn) {
  try { await fn(); results.push(`ok    ${name}`); console.log(`ok    ${name}`); }
  catch (err) { failed++; console.log(`FAIL  ${name}\n      ${String(err.stack || err).split('\n').slice(0, 6).join('\n      ')}`); }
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
  // The player's menus (hud.js) are lists of buttons, each list in a tab of the menu over the
  // picture: open the tab, then click the choice. A list's .value is the chosen one.
  const TAB = { qual: 'video', ver: 'video', speed: 'video', sleep: 'video', audio: 'audio', subs: 'audio', chap: 'chapters' };
  const openTab = async (page, sel) => {
    const tab = TAB[sel.slice(1)];
    const open = await page.evaluate(t => { const m = document.querySelector('#menu'); return !m.hidden && m.dataset.tab === t; }, tab);
    if (!open) await page.click(`.hud-tab[data-menu="${tab}"]`);
  };
  const choose = async (page, sel, value) => { await openTab(page, sel); await page.click(`${sel} [data-value="${value}"]`); };
  const chosen = (page, sel) => page.$eval(sel, el => el.value);
  const options = (page, sel) => page.$$eval(`${sel} [data-value]`, bs => bs.map(b =>
    [b.querySelector('.hud-item-label').textContent, b.querySelector('.hud-item-meta')?.textContent].filter(Boolean).join(' · ')));
  const values = (page, sel) => page.$$eval(`${sel} [data-value]`, bs => bs.map(b => b.dataset.value));
  const pref = (page, key) => page.evaluate(k => prefs()[k], key);
  const video = (page, key) => page.evaluate(k => document.querySelector('#v')?.dataset[k], key);
  // The text track showing, by its stream index, or null.
  const showing = page => page.evaluate(() => [...document.querySelectorAll('#v track')].find(t => t.track.mode === 'showing')?.dataset.index ?? null);
  // Keys go to the player only when no menu has focus.
  const key = async (page, k) => { await page.evaluate(() => document.activeElement?.blur()); await page.keyboard.press(k); };

  const p = await newPage(BASE + '#/item/m1');

  await step('a half-watched movie offers Resume and Start over', async () => {
    await p.waitForSelector('.hero-actions');
    assert.match(await p.textContent('.hero-actions a[href="#/play/m1"]'), /Resume/);
    assert.match(await p.textContent('.hero-actions a[href="#/play/m1?start=0"]'), /Start over/);
    await p.click('.hero-actions a[href="#/play/m1"]');
    await p.waitForSelector('#v');
    await p.waitForFunction(() => document.querySelector('#v').dataset.level);
  });

  await step('the player loads with its title and its quality, version, audio, and subtitle menus', async () => {
    assert.equal(await p.textContent('.player-bar .title'), 'The Long Night');
    assert.equal(await p.getAttribute('.player-bar a[aria-label="Back"]', 'href'), '#/item/m1');
    const qual = await options(p, '#qual');
    assert.deepEqual(qual.slice(0, 3), ['Auto', 'Maximum', '4K · 120 Mbps'], 'a 4K file offers every level');
    assert.equal(qual.at(-1), '360p · 1.5 Mbps');
    assert.equal(await chosen(p, '#qual'), 'auto');
    await openTab(p, '#ver');
    assert.equal(await p.isVisible('#verBox'), true, 'two versions, so the version menu shows');
    assert.deepEqual(await values(p, '#ver'), ['m1a', 'm1b']);
    await openTab(p, '#audio');
    assert.equal(await p.isVisible('#audioBox'), true);
    assert.deepEqual(await options(p, '#audio'), ['English - AC3 - 5.1 - Default', 'German - AAC - Stereo']);
    assert.deepEqual(await options(p, '#subs'), ['Off', 'English - SUBRIP', 'German - SUBRIP', 'English - PGS · burn-in']);
    assert.equal(await chosen(p, '#subs'), '', 'no subtitle is marked default, so they start off');
    assert.equal(await p.locator('#chap [data-value]').count(), 3, 'its chapters');
    assert.equal(await video(p, 'method'), 'Transcode', 'an MKV remux goes through the server');
    assert.match(await video(p, 'level'), /^Auto · /);
    assert.match(await p.textContent('details.shortcuts'), /Next episode/);
  });

  await step('the video sits in front of the CRT overlay, and the menus in front of the video', async () => {
    const s = await p.evaluate(() => {
      const stage = document.querySelector('.player-stage');
      const cs = getComputedStyle(stage);
      const overlay = getComputedStyle(document.body, '::before');
      // Anything between the stage and <body> that makes its own stacking context would trap the
      // stage's z-index inside it, under the overlay.
      const trapped = [];
      for (let el = stage.parentElement; el && el !== document.body; el = el.parentElement) {
        const c = getComputedStyle(el);
        const flexChild = /flex|grid/.test(getComputedStyle(el.parentElement).display);
        if (c.opacity !== '1' || c.transform !== 'none' || c.filter !== 'none' || c.isolation === 'isolate'
          || c.mixBlendMode !== 'normal' || (c.backdropFilter && c.backdropFilter !== 'none') || /transform|opacity|filter/.test(c.willChange)
          || (c.zIndex !== 'auto' && (c.position !== 'static' || flexChild))) trapped.push(el.id || el.className);
      }
      return { z: cs.zIndex, pos: cs.position, overlayZ: overlay.zIndex, overlayPos: overlay.position, trapped,
        anim: getComputedStyle(document.querySelector('.player')).animationName,
        topBar: getComputedStyle(document.querySelector('.top-bar')).zIndex };
    });
    assert.equal(s.overlayPos, 'fixed');
    assert.notEqual(s.pos, 'static', 'the stage is positioned, so its z-index counts');
    assert.ok(+s.z > +s.overlayZ, `stage z-index ${s.z} above the overlay's ${s.overlayZ}`);
    assert.equal(s.anim, 'none', 'the player page enters without the animation that would trap the stage');
    assert.deepEqual(s.trapped, [], 'nothing between the stage and <body> makes a stacking context');
    assert.ok(+s.topBar > +s.z, 'the top bar stays above the video');
    await p.screenshot({ path: shot('player') });
  });

  await step('styled subtitles stay over the picture in full screen', async () => {
    // JASSUB draws styled subtitles on a canvas in a div it puts right after the video, and takes
    // the div's left edge to be the video's. A test can't go full screen, so this copies the
    // stage's own :fullscreen rules onto it (a flex row) and adds the div as JASSUB does.
    const r = await p.evaluate(() => {
      const stage = document.querySelector('#stage');
      const video = document.querySelector('#v');
      const holder = document.createElement('div');
      holder.className = 'JASSUB';
      holder.style.position = 'relative';
      video.after(holder);
      const all = list => [...list].flatMap(rule => [rule, ...(rule.cssRules ? all(rule.cssRules) : [])]);
      const rules = [...document.styleSheets].flatMap(s => { try { return all(s.cssRules); } catch { return []; } })
        .filter(rule => /^\.player-stage:fullscreen( video)?$/.test(rule.selectorText || ''));
      const was = [stage.style.cssText, video.style.cssText];
      stage.style.cssText = 'position: fixed; inset: 0';
      for (const rule of rules) {
        const el = rule.selectorText.endsWith('video') ? video : stage;
        for (const prop of rule.style) el.style.setProperty(prop, rule.style.getPropertyValue(prop));
      }
      const out = { rules: rules.length, display: getComputedStyle(stage).display,
        video: video.getBoundingClientRect().left, holder: holder.getBoundingClientRect().left };
      holder.remove();
      [stage.style.cssText, video.style.cssText] = was;
      return out;
    });
    assert.equal(r.rules, 2, "the stage's two :fullscreen rules");
    assert.equal(r.display, 'flex');
    assert.equal(r.holder, r.video, "the subtitle canvas's div starts at the video's left edge, not past its right");
  });

  await step('Full on an iPad browser that cannot put the page full screen opens the video full screen', async () => {
    // Opera, Chrome and the rest on an iPad are WebKit in an app that may not turn on element full
    // screen: no requestFullscreen to call, only the video's own iOS player (webkitEnterFullscreen).
    const r = await p.evaluate(() => {
      const proto = Element.prototype;
      const saved = { std: proto.requestFullscreen, wk: proto.webkitRequestFullscreen };
      delete proto.requestFullscreen;
      delete proto.webkitRequestFullscreen;
      const video = document.querySelector('#v');
      let native = 0;
      video.webkitEnterFullscreen = () => { native++; };
      document.querySelector('#fullBtn').click();
      proto.requestFullscreen = saved.std;
      if (saved.wk) proto.webkitRequestFullscreen = saved.wk;
      delete video.webkitEnterFullscreen;
      return native;
    });
    assert.equal(r, 1, "the video's own full screen was asked for");
  });

  await step('quality: 720p transcodes at 720p and is remembered', async () => {
    await choose(p, '#qual', '720p');
    await p.waitForFunction(() => document.querySelector('#v').dataset.level === 'Transcode · 720p · 8 Mbps');
    assert.equal(await video(p, 'method'), 'Transcode');
    assert.equal(await pref(p, 'quality'), '720p');
  });

  await step('audio: German switches the track and becomes the default language', async () => {
    await choose(p, '#audio', '2');
    await p.waitForFunction(() => prefs().audioLang === 'ger');
    await p.waitForFunction(() => document.querySelector('#audio').value === '2');
  });

  await step('subtitles: a text track shows; a picture track is burned in; Off turns them off', async () => {
    await choose(p, '#subs', '3');
    await p.waitForFunction(() => [...document.querySelectorAll('#v track')].some(t => t.dataset.index === '3' && t.track.mode === 'showing'));
    assert.equal(await video(p, 'burn'), 'off');
    assert.equal(await pref(p, 'subLang'), 'eng');
    await choose(p, '#subs', '5');
    await p.waitForFunction(() => document.querySelector('#v').dataset.burn === 'on');
    assert.equal(await showing(p), null, 'the picture track is in the video, not a text track');
    assert.equal(await chosen(p, '#subs'), '5');
    await choose(p, '#subs', '');
    await p.waitForFunction(() => document.querySelector('#v').dataset.burn === 'off');
    assert.equal(await showing(p), null);
    assert.equal(await pref(p, 'subLang'), 'off');
  });

  await step('version: the 1080p file has one audio track, so the audio menu hides', async () => {
    await choose(p, '#ver', 'm1b');
    await p.waitForFunction(() => document.querySelector('#audioBox').hidden);
    assert.equal(await chosen(p, '#ver'), 'm1b');
    assert.deepEqual(await options(p, '#subs'), ['Off', 'English']);
    assert.equal((await values(p, '#qual')).includes('2160p'), false, 'no 4K for a 1080p file');
    assert.equal(await chosen(p, '#qual'), '720p', 'the chosen quality still fits');
  });

  await step('the controls: play, the clock, the timeline with chapter marks, and the menu closing on Esc', async () => {
    assert.match(await p.textContent('#chapName'), /^CH\.0[1-3] /);
    assert.equal(await p.locator('#seek .hud-ticks i').count(), 2, 'a mark where each chapter after the first starts');
    assert.equal(await p.getAttribute('#seek', 'role'), 'slider');
    assert.equal(await p.isVisible('#menu'), true, 'the menu is still open from the last choice');
    await key(p, 'Escape');
    assert.equal(await p.isHidden('#menu'), true);
    await p.click('[data-menu="audio"].hud-btn');
    assert.equal(await p.isVisible('#menu'), true, 'the Audio button opens the same menu');
    assert.equal(await p.getAttribute('.hud-tab[data-menu="audio"]', 'aria-expanded'), 'true');
    await p.click('[data-menu="audio"].hud-btn');
    assert.equal(await p.isHidden('#menu'), true, 'and closes it again');
  });

  await step('the remote: Enter brings focus to the controls, the arrows move between them, OK opens a menu', async () => {
    await key(p, 'Enter');
    assert.equal(await p.evaluate(() => document.activeElement.id), 'playBtn');
    await p.keyboard.press('ArrowRight');
    assert.equal(await p.evaluate(() => document.activeElement.id), 'back10', 'Right goes to the next button, not a seek');
    for (let i = 0; i < 2; i++) await p.keyboard.press('ArrowRight');
    assert.equal(await p.evaluate(() => document.activeElement.dataset.menu), 'audio');
    await p.keyboard.press('Enter');
    await p.waitForFunction(() => !document.querySelector('#menu').hidden && document.querySelector('#menu').contains(document.activeElement));
    await p.keyboard.press('Escape');
    assert.equal(await p.isHidden('#menu'), true);
    assert.equal(await p.evaluate(() => document.activeElement.dataset.menu), 'audio', 'focus goes back to the button that opened it');
    await p.keyboard.press('Escape');
    assert.equal(await p.evaluate(() => document.activeElement === document.body), true, 'a second Esc leaves the controls');
  });

  await step('speed, night mode, and the info panel', async () => {
    await choose(p, '#speed', '1.5');
    assert.equal(await p.evaluate(() => document.querySelector('#v').playbackRate), 1.5);
    await openTab(p, '#speed');
    await p.click('#night');
    assert.equal(await p.getAttribute('#night', 'aria-pressed'), 'true');
    assert.equal(await pref(p, 'nightMode'), true);
    await p.click('#night');
    assert.equal(await p.getAttribute('#night', 'aria-pressed'), 'false');
    await key(p, 'i');
    await p.waitForFunction(() => !document.querySelector('#info').hidden && /Version/.test(document.querySelector('#info').textContent));
    assert.match(await p.textContent('#info'), /1080p · Web/);
    assert.equal(await p.getAttribute('#infoBtn', 'aria-pressed'), 'true');
    await key(p, 'i');
    assert.equal(await p.isHidden('#info'), true);
  });

  await step('leaving the player goes back to the title, and the player stops', async () => {
    await p.click('.player-bar a[aria-label="Back"]');
    await p.waitForFunction(() => location.hash === '#/item/m1' && document.querySelector('.hero-actions'));
    assert.equal(await p.locator('#v').count(), 0);
  });
  await p.context().close();

  const e = await newPage(BASE + '#/play/s1se1e2', { tag: 'episode' });

  await step('an episode: its title, and the file\'s default subtitle', async () => {
    await e.waitForSelector('#v');
    await e.waitForFunction(() => document.querySelector('#v').dataset.level);
    assert.equal(await e.textContent('.player-bar .title'), 'Harbor Lights · S1E2 · The Tide Turns');
    assert.equal(await e.getAttribute('.player-bar a[aria-label="Back"]', 'href'), '#/item/s1', 'back goes to the show');
    assert.equal(await chosen(e, '#subs'), '3', 'the default English track, not SDH');
    assert.match((await options(e, '#subs'))[2], /English \(SDH\)/);
    assert.equal(await chosen(e, '#audio'), '1');
  });

  await step('choices for an episode carry to the next one, and N plays it', async () => {
    await choose(e, '#audio', '2');
    await e.waitForFunction(() => document.querySelector('#audio').value === '2' && seriesMemory().s1?.audio === 'ger');
    await choose(e, '#subs', '');
    await e.waitForFunction(() => seriesMemory().s1?.sub === 'off');
    await key(e, 'n');
    await e.waitForFunction(() => location.hash === '#/play/s1se1e3'
      && document.querySelector('.player-bar .title')?.textContent === 'Harbor Lights · S1E3 · Fog Bell');
    await e.waitForFunction(() => document.querySelector('#v').dataset.level);
    assert.equal(await chosen(e, '#audio'), '2', 'German again');
    assert.equal(await chosen(e, '#subs'), '', 'subtitles still off');
    assert.equal(await pref(e, 'audioLang'), '', "a show's choices leave the movie default alone");
  });
  await e.context().close();

  await step('no script errors on any page', async () => { assert.deepEqual(problems, []); });

  await browser.close();
  console.log(`\n${results.length} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
