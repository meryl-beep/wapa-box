const { chromium } = require('playwright');
// Usage: node tests/e2e/connection.js [http://127.0.0.1:PORT]   (the repo served as static files; see run.sh)
const B = (process.argv[2] || 'http://127.0.0.1:8791') + '/preview/'; const out = require('os').tmpdir();
let pass = 0, fail = 0; const check = (n, v, d = '') => { console.log(`${v ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); v ? pass++ : fail++; };
(async () => { const b = await chromium.launch(); const e = [];
const p = await b.newPage({ viewport: { width: 1280, height: 800 } }); p.on('pageerror', x => e.push(x.message));
const shot = n => p.screenshot({ path: `${out}/${n}.png`, clip: { x: 0, y: 0, width: 640, height: 56 } });
await p.goto(B + '#/'); await p.waitForTimeout(2500);
check('good connection: level ok with ms shown', await p.getAttribute('#vitals', 'data-link') === 'ok' && /^\d+ms$/.test(await p.textContent('.vitals-state')), await p.textContent('.vitals-state'));
check('trace drawn from real samples', (await p.getAttribute('.trace-beat', 'points')).split(' ').length > 10);
await shot('link-ok');
await p.click('#vitals'); const panel = await p.textContent('#link-panel');
check('click opens the numbers', await p.isVisible('#link-panel') && /Answer time/.test(panel) && /Unanswered/.test(panel) && /Nothing played yet/.test(panel));
await p.screenshot({ path: `${out}/link-panel.png`, clip: { x: 0, y: 0, width: 640, height: 420 } });
await p.keyboard.press('Escape'); check('Escape closes it', await p.isHidden('#link-panel'));
// slow
await p.evaluate(() => { __mock.net.lag = 400; }); for (const h of ['#/library/movies', '#/library/shows', '#/', '#/requests']) { await p.goto(B + h); await p.waitForTimeout(1500); }
check('slow answers read Slow', await p.getAttribute('#vitals', 'data-link') === 'slow' && /slow/i.test(await p.textContent('.vitals-state')), await p.getAttribute('#vitals', 'data-link')); await shot('link-slow');
await p.evaluate(() => { __mock.net.lag = 1100; }); for (const h of ['#/library/movies', '#/library/shows', '#/']) { await p.goto(B + h); await p.waitForTimeout(2600); }
check('very slow answers read Weak', await p.getAttribute('#vitals', 'data-link') === 'weak', await p.getAttribute('#vitals', 'data-link')); await shot('link-weak');
// lost
await p.evaluate(async () => { __mock.net.lag = 0; __mock.net.down = true; await api('/Users/u/Items/Latest', { track: false }).catch(() => {}); await api('/Users/u/Items/Latest', { track: false }).catch(() => {}); });
check('no answers read Lost, beat stops', await p.getAttribute('#vitals', 'data-link') === 'lost' && await p.evaluate(() => getComputedStyle(document.querySelector('.trace-beat')).animationName) === 'none'); await shot('link-lost');
await p.click('#vitals'); check('panel explains lost', /isn't answering/.test(await p.textContent('#link-panel'))); await p.keyboard.press('Escape');
await p.evaluate(async () => { __mock.net.down = false; for (let i = 0; i < 6; i++) await api('/System/Info/Public', { track: false }); });
check('recovers to ok', await p.getAttribute('#vitals', 'data-link') === 'ok');
// stutters
await p.goto(B + '#/play/m1'); await p.waitForSelector('video'); await p.waitForTimeout(1500);
await p.evaluate(() => { const v = document.querySelector('video'); Object.defineProperty(v, 'currentTime', { get: () => 30, configurable: true }); v.dispatchEvent(new Event('waiting')); v.dispatchEvent(new Event('waiting')); });
await p.goto(B + '#/'); await p.waitForTimeout(1200);
check('stutters lower the level', await p.getAttribute('#vitals', 'data-link') === 'slow'); await shot('link-stutter');
await p.click('#vitals'); const pn = await p.textContent('#link-panel'); check('panel counts stutters for the video', /2 while playing/.test(pn), pn.match(/Stutters[^.]*/)?.[0]);
check('no page errors', !e.length, e.join(' | '));
const m = await b.newPage({ viewport: { width: 380, height: 760 } }); await m.goto(B + '#/'); await m.waitForTimeout(2500);
check('phone: status shows, compact, no sideways scroll', await m.isVisible('#vitals') && await m.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
await m.click('#vitals'); check('phone: panel fits', await m.evaluate(() => { const r = document.querySelector('#link-panel').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth; }));
await m.screenshot({ path: `${out}/link-phone.png`, clip: { x: 0, y: 0, width: 380, height: 380 } });
console.log(`\n${pass} passed, ${fail} failed`); await b.close(); })();
