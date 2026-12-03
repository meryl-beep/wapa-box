const { chromium } = require('playwright');
// Usage: node tests/e2e/lockdown.js [http://127.0.0.1:PORT]   (the repo served as static files; see run.sh)
// Jellyfin's lockdown from the daily check (check-updates.sh): the System page's list, what to run
// to fix it, and the admins' notification, told once per problem.
const B = (process.argv[2] || 'http://127.0.0.1:8791') + '/preview/'; const out = require('os').tmpdir();
let pass = 0, fail = 0; const check = (n, v, d = '') => { console.log(`${v ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); v ? pass++ : fail++; };
(async () => { const b = await chromium.launch(); const e = [];
const p = await b.newPage({ viewport: { width: 1280, height: 1400 } }); p.on('pageerror', x => e.push(x.message));

// Away from the System page, the bell hears about remote access being on. (Its list, not the
// pop-ups: only three show at once, and the first look brings more news than that.)
await p.goto(B + '#/'); await p.waitForTimeout(3500);
let t = (await p.evaluate(() => notifyList().map(n => `${n.title}: ${n.text}`))).join(' | ');
check('a notification says the lockdown needs attention', /Jellyfin lockdown needs attention/.test(t) && /Remote access: On/.test(t), t);

// The System page: the list, its state, and what to run.
await p.goto(B + '#/system'); await p.waitForSelector('#lock-box [data-lock]'); await p.waitForTimeout(300);
check('the box says it needs attention', (await p.textContent('#lock-state')) === 'Needs attention');
check('five checks, one of them failed', (await p.$$('#lock-box [data-lock]')).length === 5
  && await p.getAttribute('[data-lock="remote"]', 'data-state') === 'failed'
  && await p.getAttribute('[data-lock="port"]', 'data-state') === 'done');
check('marks: [!!] for the problem, [OK] for the rest', /\[!!\]/.test(await p.textContent('[data-lock="remote"]')) && /\[OK\]/.test(await p.textContent('[data-lock="quickconnect"]')));
const fix = await p.textContent('#lock-body');
check('says what to run to fix it', /To fix Remote access: run \.\/setup\.sh security/.test(fix), fix);

// Fixed on the server: the next check says so.
await p.evaluate(() => { const c = __mock.updates.lockdown.checks.find(x => x.id === 'remote'); Object.assign(c, { state: 'ok', text: 'Off', run: null, since: null }); });
await p.click('#sys-check'); await p.waitForFunction(() => document.querySelector('#lock-state').textContent === 'OK', null, { timeout: 8000 }).catch(() => {});
check('once fixed, it says OK and locked down', (await p.textContent('#lock-state')) === 'OK' && /Locked down/.test(await p.textContent('#lock-body')));
await p.screenshot({ path: out + '/system-lockdown.png', fullPage: true });

// The same problem isn't told twice; one that comes back after being fixed is.
await p.goto(B + '#/'); await p.waitForTimeout(300);
const before = await p.evaluate(() => notifyList().length);
await p.evaluate(() => checkUpdates());
check('nothing new to tell once it is fixed', await p.evaluate(() => notifyList().length) === before);
const told = () => p.evaluate(() => Object.keys(localStorage).filter(k => /lockSeen/.test(k)).map(k => JSON.parse(localStorage[k])).flat());
check('the first problem is remembered as told', (await told()).some(id => /^lock:remote:/.test(id)));
await p.evaluate(() => { const c = __mock.updates.lockdown.checks.find(x => x.id === 'dlna'); Object.assign(c, { state: 'bad', text: 'Installed', fix: 'Remove it in Jellyfin.', since: new Date().toISOString() }); });
await p.evaluate(() => checkUpdates());
await p.evaluate(() => checkUpdates());
const list = await p.evaluate(() => notifyList().filter(n => /lockdown/.test(n.title)).map(n => n.text));
check('a new problem is told, once', list.length === 2 && /DLNA plugin: Installed/.test(list[0]), list.join(' | '));

check('no page errors', !e.length, e.join(' | '));
console.log(`\n${pass} passed, ${fail} failed`); await b.close(); })();
