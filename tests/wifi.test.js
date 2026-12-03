// The server tools' Network tab: wifi.sh (NetworkManager), its routes in system-trigger.sh and
// nginx.conf, install.sh, and the page's helpers (web/js/wifitools.js). nmcli is a stand-in that
// notes what it was asked.
// Run with: node --test tests/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { wifiHex, wifiPasswordProblem } = require('../web/js/wifitools.js');

const root = path.join(__dirname, '..');
const onPath = t => (process.env.PATH || '').split(':').some(d => fs.existsSync(path.join(d, t)));
const shellOk = process.platform === 'linux' && fs.existsSync('/bin/bash') && ['jq', 'flock'].every(onPath);
const ADMIN = 'a'.repeat(32);
const AS_ADMIN = [`X-Wapa-User-Id: ${ADMIN}`, 'X-Wapa-User: boss'];
const hex = s => Buffer.from(s, 'utf8').toString('hex');

// ---------- The page's helpers ----------

test("a network's name as hex: its UTF-8 bytes, at most 32", () => {
  assert.equal(wifiHex('Home'), '486f6d65');
  assert.equal(wifiHex('Café'), '436166c3a9');
  assert.equal(wifiHex(''), '');
  assert.equal(wifiHex('x'.repeat(33)), '', 'too long for a network name');
  assert.equal(wifiPasswordProblem('12345678'), '');
  assert.match(wifiPasswordProblem('short'), /8 to 63/);
  assert.match(wifiPasswordProblem('x'.repeat(64)), /8 to 63/);
  assert.match(wifiPasswordProblem('line\nbreak!'), /line breaks/);
});

// ---------- A scratch server with a stand-in nmcli ----------

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-wifi-'));
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'log');
  const fx = path.join(dir, 'fx');
  const nm = path.join(dir, 'nm');
  for (const d of [bin, log, fx, nm, path.join(dir, 'state')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(bin, 'sleep'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  // nmcli: two saved networks (Home-5G in use, and Office), three in range, one with ":" in its name.
  fs.writeFileSync(path.join(bin, 'nmcli'), `#!/bin/bash
printf '%s\\n' "$*" >> "$STUB_LOG/nmcli.log"
case "$*" in
  "-t general status") exit 0 ;;
  "-t -f DEVICE,TYPE device") printf 'wlan0:wifi\\neth0:ethernet\\nlo:loopback\\n' ;;
  "-t radio wifi") echo enabled ;;
  "-t -f TYPE,STATE device") printf 'wifi:connected\\nethernet:unavailable\\n' ;;
  "-t -f IN-USE,SSID,SIGNAL,SECURITY device wifi list --rescan no")
    printf '*:Home-5G:82:WPA2\\n:Office:60:WPA2\\n:My\\\\:Net:40:WPA2\\n:Free Cafe:30:\\n::20:WPA2\\n:Home-5G:50:WPA2\\n' ;;
  "-t -f NAME,TYPE connection show") printf 'Home-5G:802-11-wireless\\nOffice:802-11-wireless\\nWired:802-3-ethernet\\n' ;;
  "-g 802-11-wireless.ssid connection show Home-5G") echo Home-5G ;;
  "-g 802-11-wireless.ssid connection show Office") echo Office ;;
  "-t -f UUID,TYPE connection show --active") echo 'uuid-home:802-11-wireless' ;;
  "-t -f NAME connection show --active") echo Home-5G ;;
  *"connection up"*) exit "$(cat "$FX/up.rc" 2>/dev/null || echo 0)" ;;
  *) exit 0 ;;
esac
`, { mode: 0o755 });
  const sb = {
    dir, bin, fx, nm,
    read: n => { try { return fs.readFileSync(path.join(log, n), 'utf8'); } catch { return ''; } },
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, STUB_LOG: log, FX: fx, WAPA_NM_DIR: nm,
      WAPA_STATE: path.join(dir, 'state'), WAPA_TOOLS_LOG: path.join(dir, 'admin-tools.log'), WAPA_ADMIN_LOCK: path.join(dir, 'admin.lock'),
      WAPA_LOCK: path.join(dir, 'update.lock'), WAPA_WIFI_BIN: path.join(bin, 'wapa-wifi') },
  };
  fs.writeFileSync(path.join(bin, 'wapa-wifi'), `#!/bin/bash\nexec bash ${path.join(root, 'wifi.sh')} "$@"\n`, { mode: 0o755 });
  return sb;
}
function run(cmd, args, env, input) {
  return new Promise(resolve => {
    const p = spawn(cmd, args, { env, cwd: root });
    let out = '';
    let err = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; });
    p.stdin.end(input ?? '');
    p.on('close', code => resolve({ code, out, err, all: out + err }));
  });
}
const wifi = (sb, args, input) => run('bash', [path.join(root, 'wifi.sh'), ...args], sb.env, input);
function trigger(sb, line, { headers = AS_ADMIN, body = '' } = {}) {
  const head = [`${line} HTTP/1.0`, 'Host: x', ...headers, ...(body ? [`Content-Length: ${Buffer.byteLength(body)}`] : []), '', ''].join('\r\n');
  return run('bash', [path.join(root, 'system-trigger.sh')], sb.env, head + body).then(r => {
    const [h, ...rest] = r.out.split('\r\n\r\n');
    const text = rest.join('\r\n\r\n');
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: Number(h.split(' ')[1]), text, body: json };
  });
}

// ---------- wifi.sh ----------

test('status: the network in use, saved ones, and each network in range once, strongest first', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const r = await wifi(sb, ['status']);
  assert.equal(r.code, 0, r.all);
  const s = JSON.parse(r.out);
  assert.equal(s.device, 'wlan0');
  assert.equal(s.wired, false);
  assert.deepEqual(s.current, { ssid: 'Home-5G', signal: 82, secure: true, inUse: true });
  assert.deepEqual(s.saved, ['Home-5G', 'Office']);
  assert.deepEqual(s.networks.map(n => [n.ssid, n.signal, n.secure, n.saved]), [
    ['Home-5G', 82, true, true], ['Office', 60, true, true], ['My:Net', 40, true, false], ['Free Cafe', 30, false, false]]);
});

test('join: the password goes in a root-only profile file, never on nmcli\'s command line', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const pw = 'p@ss word\\with;stuff';
  const r = await wifi(sb, ['join', hex('My:Net')], `${pw}\n`);
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /Joined My:Net\n$/);
  const file = path.join(sb.nm, `wapa-box-${hex('My:Net')}.nmconnection`);
  const text = fs.readFileSync(file, 'utf8');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.match(text, /^ssid=77;121;58;78;101;116;$/m, 'the name as its bytes');
  assert.match(text, /^key-mgmt=wpa-psk$/m);
  assert.match(text, /^psk=p@ss word\\\\with;stuff$/m, 'a backslash is escaped for the keyfile');
  assert.ok(!sb.read('nmcli.log').includes('p@ss'), 'not in any nmcli call');
  assert.match(sb.read('nmcli.log'), /^connection reload$[\s\S]*^--wait 20 connection up uuid [0-9a-f-]{36}$/m);
});

test('join: an open network gets no security; a failed join puts the old network back', { skip: !shellOk }, async () => {
  const sb = sandbox();
  let r = await wifi(sb, ['join', hex('Free Cafe')], '\n');
  assert.equal(r.code, 0, r.all);
  assert.doesNotMatch(fs.readFileSync(path.join(sb.nm, `wapa-box-${hex('Free Cafe')}.nmconnection`), 'utf8'), /wifi-security/);
  fs.writeFileSync(path.join(sb.fx, 'up.rc'), '4');
  r = await wifi(sb, ['join', hex('My:Net')], 'wrongpassword\n');
  assert.notEqual(r.code, 0);
  assert.match(r.all, /Couldn't join My:Net\. Check the password/);
  assert.ok(!fs.existsSync(path.join(sb.nm, `wapa-box-${hex('My:Net')}.nmconnection`)), 'the new profile is gone');
  assert.match(sb.read('nmcli.log'), /^--wait 20 connection up uuid uuid-home$/m, 'back to the network it was on');
});

test('join with no password, to a saved network: its own profile, nothing written', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const r = await wifi(sb, ['join', hex('Office')], '\n');
  assert.equal(r.code, 0, r.all);
  assert.match(sb.read('nmcli.log'), /^--wait 20 connection up id Office$/m);
  assert.deepEqual(fs.readdirSync(sb.nm), []);
});

test('forget: a saved network, never the one in use; bad names and passwords are refused', { skip: !shellOk }, async () => {
  const sb = sandbox();
  let r = await wifi(sb, ['forget', hex('Home-5G')]);
  assert.notEqual(r.code, 0);
  assert.match(r.all, /using Home-5G now/);
  r = await wifi(sb, ['forget', hex('Office')]);
  assert.equal(r.code, 0, r.all);
  assert.match(sb.read('nmcli.log'), /^connection delete Office$/m);
  for (const bad of ['zz', '486', '', 'x'.repeat(66)]) assert.notEqual((await wifi(sb, ['join', bad], '\n')).code, 0, bad);
  r = await wifi(sb, ['join', hex('Office')], 'short\n');
  assert.match(r.all, /8 to 63/);
});

// ---------- system-trigger.sh ----------

test('trigger: Wi-Fi routes for admins; the password is the body and reaches wifi.sh on its input', { skip: !shellOk }, async () => {
  const sb = sandbox();
  fs.writeFileSync(path.join(sb.bin, 'wapa-wifi'), `#!/bin/bash\nprintf '%s|' "$@" > "$STUB_LOG/wifi.args"; cat > "$STUB_LOG/wifi.in"; echo "Joined it"\n`, { mode: 0o755 });
  assert.equal((await trigger(sb, 'GET /tools/wifi', { headers: [] })).status, 403);
  let r = await trigger(sb, `POST /tools/wifi/join/${hex('Office')}`, { body: 'secret password' });
  assert.equal(r.status, 200, r.text);
  assert.equal(sb.read('wifi.args'), `join|${hex('Office')}|`);
  assert.equal(sb.read('wifi.in'), 'secret password\n');
  assert.ok(!fs.readFileSync(sb.env.WAPA_TOOLS_LOG, 'utf8').includes('secret'), 'not in the log');
  r = await trigger(sb, `POST /tools/wifi/join/${hex('Office')}`);
  assert.equal(r.status, 200, 'no body: a saved or open network');
  assert.equal((await trigger(sb, `POST /tools/wifi/join/${hex('Office')}`, { body: 'short' })).status, 400);
  assert.equal((await trigger(sb, `POST /tools/wifi/join/${hex('Office')}`, { body: 'x'.repeat(64) })).status, 400);
  assert.equal((await trigger(sb, 'POST /tools/wifi/join/XYZ')).status, 400);
  assert.equal((await trigger(sb, 'POST /tools/wifi/rename/486f')).status, 404);
});

// ---------- install.sh, nginx.conf ----------

test('install.sh installs wifi.sh, and the trigger allows a minute and a half for a join', () => {
  const src = fs.readFileSync(path.join(root, 'install.sh'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(src, /^install -D -m 755 -- "\$SRC\/wifi\.sh" \/usr\/lib\/wapa-box\/wifi$/m);
  assert.match(src, /^ {2}rm -f -- [^\n]*\/usr\/lib\/wapa-box\/wifi$/m);
  assert.match(src.match(/wapa-box-trigger@\.service <<EOF[\s\S]*?\nEOF/)[0], /^RuntimeMaxSec=90$/m);
});

test('nginx: the Wi-Fi location only at home, behind the admin gate, hex names, a small body', () => {
  const conf = fs.readFileSync(path.join(root, 'nginx.conf'), 'utf8').replace(/\r\n/g, '\n');
  const m = /location ~ "(\^\/status\/tools\/\(wifi[^"]*)" \{\n([\s\S]*?)\n {4}\}/.exec(conf);
  assert.ok(m, 'there is a Wi-Fi location');
  const re = new RegExp(m[1]);
  for (const ok of ['wifi', 'wifi/scan', `wifi/join/${hex('Home')}`, `wifi/forget/${hex('x'.repeat(32))}`]) assert.ok(re.test(`/status/tools/${ok}`), ok);
  for (const bad of ['wifi/join/486', 'wifi/join/ZZ', `wifi/join/${hex('x'.repeat(33))}`, 'wifi/rename/486f', 'wifi/join/']) assert.ok(!re.test(`/status/tools/${bad}`), bad);
  assert.match(m[2], /if \(\$wapa_home = 0\) \{\n\s+return 404;/);
  assert.match(m[2], /auth_request \/_admin_tools;/);
  assert.match(m[2], /client_max_body_size 1k;/);
});
