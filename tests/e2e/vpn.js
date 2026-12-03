const { chromium } = require('playwright');
// Usage: node tests/e2e/vpn.js [http://127.0.0.1:PORT]   (the repo served as static files; see run.sh)
// The VPN for downloads (vpntools.js) against the preview's stand-in server, in its three states:
// not set up (as on a new install: Server tools offers to set it up, and nothing about it shows on
// the System and Downloads pages), set up and off (a switch to turn it on), and on (its status, a
// switch to turn it off that asks first, the System page's box, and the Downloads page's line when
// the tunnel is down). Picking a config file: a bad one is refused with what's wrong, a good one is
// sent as the body (never in an address) and turns it on. At phone width too.
const B = (process.argv[2] || 'http://127.0.0.1:8791') + '/preview/'; const out = require('os').tmpdir();
let pass = 0, fail = 0; const check = (n, v, d = '') => { console.log(`${v ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); v ? pass++ : fail++; };
const KEY = 'aGVsbG8gd2FwYS1ib3ggdGhpcyBpcyBub3QgYSBrZXkh';   // looks like one; never leaves in an address
const conf = (extra = '', fwd = 'on', server = 'CH-SE#4') => `[Interface]
# Key for wapa-box
# NAT-PMP (Port Forwarding) = ${fwd}
PrivateKey = ${KEY}
Address = 10.2.0.2/32
DNS = 10.2.0.1
${extra}
[Peer]
# ${server}
PublicKey = ${KEY}
AllowedIPs = 0.0.0.0/0
Endpoint = 203.0.113.7:51820
`;
(async () => { const b = await chromium.launch(); const e = [];
const p = await b.newPage({ viewport: { width: 1280, height: 1200 } }); p.on('pageerror', x => e.push(x.message));
const snack = () => p.textContent('#snackbar');
const go = async hash => { await p.evaluate(h => { location.hash = '#/'; setTimeout(() => { location.hash = h; }, 50); }, hash); await p.waitForTimeout(700); };
const pickFile = async (button, name, text) => {
  const [chooser] = await Promise.all([p.waitForEvent('filechooser'), (async () => {
    await p.click(button);
    if (await p.locator('dialog[open] [value=yes]').count()) await p.click('dialog[open] [value=yes]');
  })()]);
  await chooser.setFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(text) });
};

await p.goto(B + '#/'); await p.waitForTimeout(500);
await p.evaluate(() => { __mock.auth.enable('u'); __mock.tools.tick = 300; const f = window.fetch; window.__urls = []; window.__bodies = [];
  window.fetch = (u, o) => { window.__urls.push(String(u)); if (o?.body) window.__bodies.push(String(u)); return f(u, o); }; });

// ---------- Not set up: the default ----------
await go('#/system'); await p.waitForSelector('#disk-box');
check('off: the System page shows nothing about the VPN', await p.isHidden('#vpn-box'));
await go('#/downloads'); await p.waitForSelector('#dl-totals'); await p.waitForTimeout(500);
check('off: the Downloads page shows nothing about it', await p.isHidden('#dl-vpn') && !/VPN/.test(await p.textContent('#view')));
await go('#/tools?vpn'); await p.waitForSelector('#vpn-body');
await p.waitForFunction(() => !/Asking the server/.test(document.querySelector('#vpn-body').textContent));
check('?vpn opens the VPN tab', await p.isVisible('[data-tools-tab="vpn"]') && await p.isHidden('[data-tools-tab="packages"]'));
check('not set up: says so, with Proton\'s steps', /Not set up/.test(await p.textContent('#vpn-body')) && /NAT-PMP \(Port Forwarding\)/.test(await p.textContent('#vpn-body')) && /P2P/.test(await p.textContent('#vpn-body')));
check('not set up: no switch yet, and the terminal way is named', await p.locator('#vpn-switch').count() === 0 && /sudo \.\/setup\.sh vpn/.test(await p.textContent('#vpn-body')));
// A config with port forwarding off and wg-quick's own settings: refused, with what's wrong.
await pickFile('#vpn-setup', 'wapa-NL-1.conf', conf('PostUp = iptables -A FORWARD', 'off'));
await p.waitForSelector('.vpn-problems');
const probs = await p.textContent('.vpn-problems');
check('a bad file is refused with what is wrong', /Port forwarding is off/.test(probs) && /PostUp is one of wg-quick/.test(probs), probs.trim().slice(0, 120));
check('still not set up, nothing turned on', await p.evaluate(() => __mock.vpn.state) === 'none' && await p.evaluate(() => __mock.tools.job.action) !== 'vpn-on');
await p.click('#vpn-setup'); await p.waitForSelector('dialog[open]');
check('setting up asks first, and says what it installs', /Set up the VPN for downloads\?/.test(await p.textContent('dialog[open]')) && /wireguard-tools/.test(await p.textContent('dialog[open]')));
await p.click('dialog[open] [value=no]'); await p.waitForTimeout(200);
// A good one: saved, then turned on as a server tools action.
await pickFile('#vpn-setup', 'wapa-CH-SE-4.conf', conf());
await p.waitForFunction(() => __mock.vpn.state === 'on', null, { timeout: 10000 });
await p.waitForFunction(() => /Connected/.test(document.querySelector('#vpn-body')?.textContent || ''), null, { timeout: 10000 });
check('a good file is saved and the VPN turns on', await p.evaluate(() => __mock.tools.log.some(l => l.action === 'vpn-on' && /^ok/.test(l.result))));
check('the file went as the body, never in an address', await p.evaluate(k => __bodies.includes('/status/tools/vpn/config') && !__urls.some(u => u.includes(k) || u.includes('PrivateKey')), KEY));
check('the key is never shown back', !(await p.textContent('#view')).includes(KEY) && !(await p.textContent('#view')).includes('203.0.113.7'));
await p.screenshot({ path: out + '/vpn-on.png', fullPage: true });

// ---------- On ----------
const body = await p.textContent('#vpn-body');
check('on: connected, the exit country by name, the port, the last handshake', /Connected/.test(body) && /Sweden/.test(body) && /45678/.test(body) && /Last handshake/.test(body), body.replace(/\s+/g, ' ').slice(0, 200));
check('on: the switch is on', await p.getAttribute('#vpn-switch', 'aria-pressed') === 'true');
await go('#/system'); await p.waitForSelector('#vpn-box:not([hidden])');
check('on: the System page has the VPN box', /Connected/.test(await p.textContent('#vpn-box')) && /Sweden/.test(await p.textContent('#vpn-box')) && /Server tools/.test(await p.textContent('#vpn-box')));
await go('#/downloads'); await p.waitForSelector('#dl-vpn:not([hidden])');
check('on and up: an admin sees where it comes out', /VPN: connected, through Sweden, port 45678/.test(await p.textContent('#dl-vpn')));
await p.evaluate(() => { __mock.vpn.up = false; }); await go('#/downloads'); await p.waitForFunction(() => /Paused: the VPN is down/.test(document.querySelector('#dl-vpn')?.textContent || ''));
check('down: the Downloads page says why it is paused', await p.getAttribute('#dl-vpn', 'data-tone') === 'bad');
await p.evaluate(() => { __mock.who.admin = false; }); await go('#/downloads'); await p.waitForFunction(() => /Paused: the VPN is down/.test(document.querySelector('#dl-vpn')?.textContent || ''));
check('down: someone who isn\'t an admin sees the line, without the details', !/Sweden|45678|handshake/.test(await p.textContent('#dl-vpn')));
await p.evaluate(() => { __mock.who.admin = true; });
await go('#/system'); await p.waitForSelector('#vpn-box:not([hidden])');
check('down: the System page says so', /Down: downloads are paused/.test(await p.textContent('#vpn-box')) && /Restarted the tunnel/.test(await p.textContent('#vpn-box')));
await p.evaluate(() => { __mock.vpn.up = true; });
// Replacing the config while on: saved, and the tunnel starts again with it.
await go('#/tools?vpn'); await p.waitForSelector('#vpn-switch');
await pickFile('#vpn-replace', 'wapa-NL-123.conf', conf('', 'on', 'NL#123'));
await p.waitForFunction(() => /started again/.test(document.querySelector('#snackbar').textContent));
check('replacing it while on restarts the tunnel with it', await p.evaluate(() => __mock.vpn.server) === 'NL#123');
// Turning it off asks first, in the app's dialog.
await p.click('#vpn-switch'); await p.waitForSelector('dialog[open]');
check('turning it off asks first', /Downloads will use your home connection directly/.test(await p.textContent('dialog[open]')));
await p.click('dialog[open] [value=no]'); await p.waitForTimeout(300);
check('cancel leaves it on', await p.evaluate(() => __mock.vpn.state) === 'on');
await p.click('#vpn-switch'); await p.waitForSelector('dialog[open]'); await p.click('dialog[open] [value=yes]');
await p.waitForFunction(() => __mock.vpn.state === 'off', null, { timeout: 10000 });
await p.waitForFunction(() => document.querySelector('#vpn-switch')?.getAttribute('aria-pressed') === 'false', null, { timeout: 10000 });

// ---------- Set up, off ----------
check('off: the switch to turn it on, the config kept', /Off/.test(await p.textContent('#vpn-body')) && /NL#123/.test(await p.textContent('#vpn-config')));
check('the log has each action, and no key', await p.evaluate(k => __mock.tools.log.map(l => l.action).join(' ').includes('vpn-off') && !JSON.stringify(__mock.tools.log).includes(k), KEY));
await go('#/system'); await p.waitForSelector('#disk-box'); await p.waitForTimeout(300);
check('off again: no System box', await p.isHidden('#vpn-box'));
await go('#/downloads'); await p.waitForSelector('#dl-totals'); await p.waitForTimeout(400);
check('off again: nothing on the Downloads page', await p.isHidden('#dl-vpn'));
await go('#/tools?vpn'); await p.waitForSelector('#vpn-switch');
await p.click('#vpn-switch'); await p.waitForSelector('dialog[open]');
check('turning it on asks first too', /Turn the VPN on\?/.test(await p.textContent('dialog[open]')));
await p.click('dialog[open] [value=yes]');
await p.waitForFunction(() => __mock.vpn.state === 'on', null, { timeout: 10000 });
check('and it is on again', true);
// Removing the config: asks, turns it off, deletes it.
await p.waitForFunction(() => document.querySelector('#vpn-switch')?.getAttribute('aria-pressed') === 'true', null, { timeout: 10000 });
await p.click('#vpn-remove'); await p.waitForSelector('dialog[open]');
check('removing asks first, and says it turns off', /deleted from the server/.test(await p.textContent('dialog[open]')) && /turns off first/.test(await p.textContent('dialog[open]')));
await p.click('dialog[open] [value=yes]');
await p.waitForFunction(() => __mock.vpn.state === 'none', null, { timeout: 10000 });
await p.waitForFunction(() => /Not set up/.test(document.querySelector('#vpn-body')?.textContent || ''), null, { timeout: 10000 });
check('removed: back to not set up', true);
// No Transmission on this server.
await p.evaluate(() => { __mock.vpn.transmission = false; }); await go('#/tools?vpn'); await p.waitForFunction(() => /No Transmission here/.test(document.querySelector('#vpn-body')?.textContent || ''));
check('without a Transmission here, says so', /--with-transmission/.test(await p.textContent('#vpn-body')));
await p.evaluate(() => { __mock.vpn.transmission = true; });
check('no page errors', !e.length, e.join(' | '));

// ---------- Who may: not an admin with two-factor, and away from home ----------
const q = await b.newPage({ viewport: { width: 1280, height: 900 } }); q.on('pageerror', x => e.push(x.message));
await q.goto(B + '#/'); await q.waitForTimeout(400);
await q.evaluate(() => { location.hash = '#/tools?vpn'; }); await q.waitForTimeout(800);
check('without two-factor: the page says to turn it on, no VPN box', /Turn on two-factor first/.test(await q.textContent('#view')) && await q.locator('#vpn-body').count() === 0);
await q.evaluate(() => { __mock.auth.enable('u'); __mock.tools.away = true; location.hash = '#/'; setTimeout(() => { location.hash = '#/tools?vpn'; }, 50); }); await q.waitForTimeout(800);
check('away from home: server tools work from home only', /from home only/.test(await q.textContent('#view')) && await q.locator('#vpn-body').count() === 0);

// ---------- Phone width ----------
const m = await b.newPage({ viewport: { width: 375, height: 760 } }); m.on('pageerror', x => e.push(x.message));
await m.goto(B + '#/'); await m.waitForTimeout(400);
await m.evaluate(() => { __mock.auth.enable('u'); location.hash = '#/tools?vpn'; }); await m.waitForSelector('#vpn-body'); await m.waitForTimeout(700);
check('phone: not set up, without sideways scroll', await m.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
await m.evaluate(() => { Object.assign(__mock.vpn, { state: 'on', up: true }); location.hash = '#/'; setTimeout(() => { location.hash = '#/tools?vpn'; }, 50); }); await m.waitForSelector('#vpn-switch'); await m.waitForTimeout(500);
check('phone: on, without sideways scroll', await m.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
await m.screenshot({ path: out + '/vpn-phone.png', fullPage: true });
check('no page errors on the phone', !e.length, e.join(' | '));
console.log(`\n${pass} passed, ${fail} failed`); process.exitCode = fail ? 1 : 0; await b.close(); })();
