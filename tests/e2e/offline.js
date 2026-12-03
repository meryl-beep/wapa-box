const { chromium } = require('playwright');
const fs = require('fs'), path = require('path');
// Usage: node tests/e2e/offline.js [http://127.0.0.1:PORT]   (the repo served as static files; see run.sh)
// The app needs no internet: fonts, icons, and hls.js come from web/vendor. Google Fonts and the
// CDN are blocked here, and anything that still asks them fails the test.
const B = (process.argv[2] || 'http://127.0.0.1:8791') + '/preview/';
let pass = 0, fail = 0; const check = (n, v, d = '') => { console.log(`${v ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); v ? pass++ : fail++; };
// Every icon name the app writes into a .material-symbols-sharp span, plus the ones set from code.
const web = path.join(__dirname, '../../web');
const sources = ['index.html', ...fs.readdirSync(path.join(web, 'js')).map(f => `js/${f}`)].map(f => fs.readFileSync(path.join(web, f), 'utf8')).join('\n');
const icons = [...new Set([...sources.matchAll(/material-symbols-sharp[^>]*>([a-z_]+)</g)].map(m => m[1]).concat(['pause', 'play_arrow']))].sort();
const BLOCKED = /^https?:\/\/(fonts\.googleapis\.com|fonts\.gstatic\.com|cdn\.jsdelivr\.net)\//;
(async () => { const b = await chromium.launch(); const e = [], asked = [], local = [];
const p = await b.newPage({ viewport: { width: 1280, height: 800 } }); p.on('pageerror', x => e.push(x.message));
await p.route(BLOCKED, r => { asked.push(r.request().url()); r.abort(); });
p.on('request', r => local.push(r.url()));
await p.goto(B + '#/'); await p.waitForTimeout(2500);
await p.evaluate(() => document.fonts.ready);
const fonts = await p.evaluate(async () => {
  const want = [['16px "Share Tech Mono"', 'wapa-box'], ['32px "VT323"', 'Recently added'], ['22px "Material Symbols Sharp"', 'search']];
  const out = {};
  for (const [f, t] of want) { await document.fonts.load(f, t); out[f] = document.fonts.check(f, t) && [...document.fonts].some(x => f.includes(x.family.replace(/"/g, '')) && x.status === 'loaded'); }
  return out;
});
for (const [f, ok] of Object.entries(fonts)) check(`font loads from wapa-box: ${f}`, ok);
// A ligature draws an icon name as one square glyph about as wide as the font size; without the
// font, "notifications" spells out across many letters.
const shown = await p.evaluate(() => [...document.querySelectorAll('.material-symbols-sharp')].filter(s => s.offsetParent && s.textContent.trim())
  .map(s => ({ name: s.textContent.trim(), w: s.getBoundingClientRect().width, size: parseFloat(getComputedStyle(s).fontSize) })));
check('icons on the page show as glyphs, not names', shown.length > 0 && shown.every(s => s.w <= s.size * 1.2), JSON.stringify(shown.filter(s => s.w > s.size * 1.2)));
const wide = await p.evaluate(async names => {
  const box = document.createElement('div'); document.body.appendChild(box);
  box.innerHTML = names.map(n => `<span class="material-symbols-sharp" style="font-size:24px">${n}</span>`).join('');
  await document.fonts.ready;
  const bad = [...box.children].filter(s => s.getBoundingClientRect().width > 24 * 1.2).map(s => s.textContent);
  box.remove(); return bad;
}, icons);
check(`all ${icons.length} icon names in the code have a glyph`, icons.length > 20 && !wide.length, wide.join(', '));
await p.screenshot({ path: `${require('os').tmpdir()}/offline-home.png`, clip: { x: 0, y: 0, width: 1280, height: 400 } });
// The 4K MKV version needs a transcode, which plays through hls.js where the browser has no HLS
// of its own (Firefox, most Chromium builds). Make this browser say so, so the hls.js path runs.
const v = await b.newPage(); v.on('pageerror', x => e.push(x.message));
await v.route(BLOCKED, r => { asked.push(r.request().url()); r.abort(); }); v.on('request', r => local.push(r.url()));
await v.addInitScript(() => { const can = HTMLMediaElement.prototype.canPlayType;
  HTMLMediaElement.prototype.canPlayType = function (t) { return /mpegurl/i.test(t) ? '' : can.call(this, t); }; });
await v.goto(B + '#/play/m1'); await v.waitForSelector('video');
await v.waitForFunction(() => window.Hls, null, { timeout: 8000 }).catch(() => {});
check('player loads hls.js 1.5.13 from wapa-box', await v.evaluate(() => typeof window.Hls === 'function' && window.Hls.version === '1.5.13'),
  await v.evaluate(() => window.Hls?.version || 'not loaded'));
check('hls.js came from web/vendor/hls', local.some(u => /\/web\/vendor\/hls\/hls\.min\.js$/.test(u)));
await v.waitForTimeout(1500);
check('hls.js took the stream', local.some(u => /\/Videos\/m1\/master\.m3u8/.test(u)) && !/Could not load the video player library/.test(await v.textContent('body')));
check('nothing asked Google Fonts or the CDN', !asked.length, asked.join(' '));
check('no page errors', !e.length, e.join(' | '));
console.log(`\n${pass} passed, ${fail} failed`); await b.close(); process.exit(fail ? 1 : 0); })();
