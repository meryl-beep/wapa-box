const { chromium } = require('playwright');
// Usage: node tests/e2e/repair.js [http://127.0.0.1:PORT]   (the repo served as static files; see run.sh)
// The System page's Repair button against the preview's stand-in server: it asks first, runs with
// the update buttons off, lists what needs the owner (the Jellyfin password, typed right there and
// sent in the body, never the address), runs again with it, and shows the end of the output only
// when something failed. Then with the keyboard alone (a TV remote or controller), and at phone width.
const B = (process.argv[2] || 'http://127.0.0.1:8791') + '/preview/'; const out = require('os').tmpdir();
const ran = async pg => { await pg.waitForFunction(() => /Repairing/.test(document.querySelector('#rep-status').textContent), null, { timeout: 5000 }); await pg.waitForFunction(() => /^Repaired/.test(document.querySelector('#rep-status').textContent), null, { timeout: 15000 }); };
let pass = 0, fail = 0; const check = (n, v, d = '') => { console.log(`${v ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); v ? pass++ : fail++; };
(async () => { const b = await chromium.launch(); const e = [];
const p = await b.newPage({ viewport: { width: 1280, height: 1400 } }); p.on('pageerror', x => e.push(x.message));
await p.goto(B + '#/'); await p.waitForTimeout(400);
await p.evaluate(() => { __mock.sys.tick = 120; const f = window.fetch; window.__urls = []; window.fetch = (u, o) => { window.__urls.push(String(u)); return f(u, o); }; });
await p.evaluate(() => { location.hash = '#/system'; }); await p.waitForSelector('#sys-repair'); await p.waitForTimeout(600);
check('Repair sits beside the update buttons', await p.evaluate(() => document.querySelector('#sys-repair').parentElement === document.querySelector('#sys-wapa').parentElement));
const box = await p.textContent('.sys-box[aria-label="System update"]');
check('it says what it does, in plain words', /sets wapa-box up again with the settings it already has/.test(box) && /Nothing is deleted or updated/.test(box));
check('no repair yet: nothing shows', await p.isHidden('#rep-panel'));
// asks first
await p.click('#sys-repair'); await p.waitForSelector('dialog[open]');
const ask = await p.textContent('dialog[open]');
check('asks first: nothing deleted or updated', /Repair wapa-box now\?/.test(ask) && /Nothing is deleted, and nothing is updated/.test(ask));
await p.click('dialog[open] [value=no]'); await p.waitForTimeout(300);
check('Cancel starts nothing', await p.evaluate(() => __mock.sys.repair.posts.length) === 0);
await p.click('#sys-repair'); await p.waitForSelector('dialog[open]'); await p.click('dialog[open] [value=yes]');
await p.waitForTimeout(250);
check('while it runs, the update buttons are off and it says Repairing', await p.isDisabled('#sys-run') && await p.isDisabled('#sys-wapa') && /Repairing/.test(await p.textContent('#sys-repair')));
check('its steps show as they go', await p.isVisible('#rep-panel') && /Repairing since/.test(await p.textContent('#rep-status')));
await p.waitForFunction(() => /^Repaired/.test(document.querySelector('#rep-status').textContent), null, { timeout: 15000 });
check('done: the buttons come back', await p.isEnabled('#sys-run') && /Repair$/.test((await p.textContent('#sys-repair')).trim()));
const steps = await p.textContent('#rep-steps');
check('steps in plain words', /Settings and services/.test(steps) && /Jellyfin/.test(steps) && /Requests \(Jellyseerr\)/.test(steps) && /Check that everything answers/.test(steps), steps.replace(/\s+/g, ' ').slice(0, 200));
check('Jellyseerr is marked as needing you, not failed', await p.getAttribute('[data-rep-step="seerr"]', 'data-state') === 'needs');
check('the summary says one thing needs you', /1 thing needs you/.test(await p.textContent('#rep-status')) && await p.getAttribute('#rep-status', 'data-tone') === 'warn');
const need = await p.textContent('[data-need="jellyfin-password"]');
check('says why it needs the password, and that it isn\'t kept', /doesn't keep your Jellyfin password/.test(need) && /For: Requests \(Jellyseerr\)/.test(need));
check('no output shown when nothing failed', await p.isHidden('#rep-log'));
await p.screenshot({ path: out + '/repair-needs.png', fullPage: true });
// the password, typed right there
await p.click('[data-rep-login] button'); await p.waitForTimeout(200);
check('an empty password sends nothing', await p.evaluate(() => __mock.sys.repair.posts.length) === 1);
await p.fill('[data-rep-login] input[name=pw]', 'hunter2-tv');
await p.click('[data-rep-login] button');
await p.waitForFunction(() => /Everything works/.test(document.querySelector('#rep-status').textContent), null, { timeout: 15000 });
const posts = await p.evaluate(() => __mock.sys.repair.posts);
check('sent once more, the name and password in the body', posts.length === 2 && JSON.parse(posts[1].body).password === 'hunter2-tv' && JSON.parse(posts[1].body).user === 'Test User');
check('the password never went in an address', await p.evaluate(() => !__urls.some(u => u.includes('hunter2'))));
check('with it, everything works and nothing needs you', await p.getAttribute('#rep-status', 'data-tone') === 'ok' && await p.locator('[data-need]').count() === 0);
check('the field is gone, and with it the password', await p.locator('[data-rep-login]').count() === 0);
// something still broken: the end of the output shows
await p.evaluate(() => { __mock.sys.repair.outcome = 'fail'; });
await p.click('#sys-repair'); await p.waitForSelector('dialog[open]'); await p.click('dialog[open] [value=yes]');
await ran(p);
check('a failure says what still doesn\'t work', /still doesn't work: nginx rejects its configuration/.test(await p.textContent('#rep-status')) && await p.getAttribute('#rep-status', 'data-tone') === 'bad');
check('and shows the end of the output', await p.isVisible('#rep-log') && /unknown directive/.test(await p.textContent('#rep-log')));
check('the failed step is marked', await p.getAttribute('[data-rep-step="health"]', 'data-state') === 'failed');
await p.screenshot({ path: out + '/repair-failed.png', fullPage: true });
// another visit shows the last repair
await p.goto(B + '#/'); await p.waitForTimeout(300); await p.evaluate(() => { location.hash = '#/system'; }); await p.waitForSelector('#rep-panel:not([hidden])');
check('the last repair shows on the next visit', /nginx rejects/.test(await p.textContent('#rep-status')));
// refused while an update runs
await p.evaluate(() => { __mock.sys.repair.outcome = 'ok'; }); await p.click('#sys-wapa'); await p.waitForSelector('dialog[open]'); await p.click('dialog[open] [value=yes]'); await p.waitForTimeout(400);
check('Repair is off while an update runs', await p.isDisabled('#sys-repair'));
await p.waitForFunction(() => !document.querySelector('#sys-repair').disabled, null, { timeout: 15000 });
check('no page errors', !e.length, e.join(' | '));
// the keyboard alone: Tab to Repair, Enter, Enter
const k = await b.newPage({ viewport: { width: 1280, height: 900 } }); k.on('pageerror', x => e.push(x.message));
await k.goto(B + '#/'); await k.waitForTimeout(300);
await k.evaluate(() => { __mock.sys.tick = 80; location.hash = '#/system'; }); await k.waitForSelector('#sys-repair');
await k.focus('#sys-repair'); await k.keyboard.press('Enter'); await k.waitForSelector('dialog[open]');
check('keyboard: the dialog takes focus', await k.evaluate(() => !!document.activeElement.closest('dialog[open]')));
await k.focus('dialog[open] [value=yes]'); await k.keyboard.press('Enter');
await ran(k);
await k.focus('[data-rep-login] input[name=pw]'); await k.keyboard.type('pad-pass-1'); await k.keyboard.press('Enter');
await k.waitForFunction(() => /Everything works/.test(document.querySelector('#rep-status').textContent), null, { timeout: 15000 });
check('keyboard: the password form sends with Enter', await k.evaluate(() => __mock.sys.repair.posts.some(x => x.body && JSON.parse(x.body).password === 'pad-pass-1')));
// phone width
const m = await b.newPage({ viewport: { width: 375, height: 760 } }); m.on('pageerror', x => e.push(x.message));
await m.goto(B + '#/'); await m.waitForTimeout(300);
await m.evaluate(() => { __mock.sys.tick = 80; location.hash = '#/system'; }); await m.waitForSelector('#sys-repair');
await m.click('#sys-repair'); await m.waitForSelector('dialog[open]'); await m.click('dialog[open] [value=yes]');
await ran(m); await m.waitForTimeout(600);
const wide = await m.evaluate(() => ({ sw: document.documentElement.scrollWidth, w: innerWidth, out: [...document.querySelectorAll('body *')].filter(el => el.offsetParent && el.getBoundingClientRect().right > innerWidth + 1).slice(0, 5).map(el => `${el.tagName.toLowerCase()}.${[...el.classList].join('.')} right ${Math.round(el.getBoundingClientRect().right)}`) }));
check('phone: no sideways scroll with the result showing', wide.sw <= wide.w, `${wide.sw} > ${wide.w}: ${wide.out.join(', ')}`);
await m.screenshot({ path: out + '/repair-phone.png', fullPage: true });
check('no page errors anywhere', !e.length, e.join(' | '));
console.log(`\n${pass} passed, ${fail} failed`); process.exitCode = fail ? 1 : 0; await b.close(); })();
