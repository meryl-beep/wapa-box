// The server tools' Bluetooth tab: bluetooth.sh (the adapter, devices, pairing), its routes in
// system-trigger.sh and nginx.conf, install.sh, and the page's helpers (web/js/bttools.js).
// bluetoothctl, systemctl, rfkill and sleep are stand-ins that note what they were asked.
// Run with: node --test tests/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { btKind, btMacOk, btUseful } = require('../web/js/bttools.js');

const root = path.join(__dirname, '..');
const onPath = t => (process.env.PATH || '').split(':').some(d => fs.existsSync(path.join(d, t)));
const shellOk = process.platform === 'linux' && fs.existsSync('/bin/bash') && ['jq', 'flock'].every(onPath);
const ADMIN = 'a'.repeat(32);
const AS_ADMIN = [`X-Wapa-User-Id: ${ADMIN}`, 'X-Wapa-User: boss'];
const PAD = 'E4:17:D8:5A:90:12';
const REMOTE = 'A0:B1:C2:D3:E4:F5';

// ---------- The page's helpers ----------

test('addresses: six pairs of upper-case hex with dashes, nothing else', () => {
  for (const ok of ['E4-17-D8-5A-90-12', '00-00-00-00-00-00']) assert.equal(btMacOk(ok), true, ok);
  for (const bad of ['e4-17-d8-5a-90-12', 'E4:17:D8:5A:90:12', 'E4-17-D8-5A-90', 'E4-17-D8-5A-90-12-00', '../x', '', null]) assert.equal(btMacOk(bad), false, String(bad));
});

test("a device's kind from BlueZ's icon; controllers, remotes and headphones come first", () => {
  assert.deepEqual(btKind('input-gaming'), ['Controller', 'sports_esports']);
  assert.equal(btKind('input-keyboard')[0], 'Keyboard or remote');
  assert.equal(btKind('audio-headset')[1], 'headphones');
  assert.deepEqual(btKind(null), ['Device', 'bluetooth']);
  assert.equal(btUseful({ icon: 'input-gaming' }), true);
  assert.equal(btUseful({ icon: 'phone' }), false);
  assert.equal(btUseful({ icon: null }), true, 'remotes often name no icon');
});

// ---------- A scratch server with stand-in commands ----------

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-bt-'));
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'log');
  const fx = path.join(dir, 'fx');
  for (const d of [bin, log, fx, path.join(dir, 'state')]) fs.mkdirSync(d, { recursive: true });
  const stub = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/bash\nprintf '%s\\n' "$*" >> "$STUB_LOG/${name}.log"\n${body}\n`, { mode: 0o755 });
  stub('sleep', 'exit 0');
  stub('rfkill', 'echo "0: hci0: Bluetooth"; echo "	Soft blocked: no"; echo "	Hard blocked: no"');
  stub('pacman', 'exit 0');
  // systemctl: only BlueZ's service is running (an update running would refuse every job).
  stub('systemctl', '[[ $1 == is-active ]] || exit 0; [[ ${@: -1} == bluetooth.service ]] || exit 3; exit "$(cat "$FX/inactive" 2>/dev/null || echo 0)"');
  // bluetoothctl: with no arguments it's the interactive one, reading a script; "pair X" in the
  // script pairs X when fx/pairs says it will.
  stub('bluetoothctl', `if [[ $# == 0 ]]; then
  cat >> "$STUB_LOG/bluetoothctl.in"
  m=$(grep -oE '^pair [0-9A-F:]{17}$' "$STUB_LOG/bluetoothctl.in" | tail -n 1 | cut -d' ' -f2)
  [[ -n $m && -f $FX/pairs ]] && touch "$FX/paired-$m"
  exit 0
fi
case $1 in
  show) cat "$FX/show" 2>/dev/null ;;
  devices) cat "$FX/devices" 2>/dev/null ;;
  info) p=no; [[ -f $FX/paired-$2 ]] && p=yes; sed "s/@PAIRED@/$p/" "$FX/info-$2" 2>/dev/null ;;
  remove) [[ -f $FX/info-$2 ]] ;;
  *) exit "$(cat "$FX/rc" 2>/dev/null || echo 0)" ;;
esac`);
  fs.writeFileSync(path.join(fx, 'show'), 'Controller 8C:B8:7E:10:22:31 (public)\n\tName: wapa-box\n\tAlias: wapa-box\n\tPowered: yes\n\tDiscovering: no\n');
  fs.writeFileSync(path.join(fx, 'devices'), `Device ${PAD} Xbox Wireless Controller\nDevice ${REMOTE} G20S PRO Remote\nDevice 11:22:33:44:55:66 11-22-33-44-55-66\n`);
  fs.writeFileSync(path.join(fx, `info-${PAD}`), `Device ${PAD} (public)\n\tName: Xbox Wireless Controller\n\tIcon: input-gaming\n\tPaired: yes\n\tTrusted: yes\n\tConnected: yes\n\tBattery Percentage: 0x50 (80)\n`);
  fs.writeFileSync(path.join(fx, `info-${REMOTE}`), `Device ${REMOTE} (public)\n\tName: G20S PRO Remote\n\tIcon: input-keyboard\n\tPaired: @PAIRED@\n\tTrusted: @PAIRED@\n\tConnected: @PAIRED@\n`);
  fs.writeFileSync(path.join(fx, 'info-11:22:33:44:55:66'), 'Device 11:22:33:44:55:66 (random)\n\tPaired: no\n\tConnected: no\n');
  const sb = {
    dir, bin, fx,
    read: n => { try { return fs.readFileSync(path.join(log, n), 'utf8'); } catch { return ''; } },
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, STUB_LOG: log, FX: fx,
      WAPA_STATE: path.join(dir, 'state'), WAPA_TOOLS_LOG: path.join(dir, 'admin-tools.log'), WAPA_ADMIN_LOCK: path.join(dir, 'admin.lock'),
      WAPA_LOCK: path.join(dir, 'update.lock'), WAPA_BT_BIN: path.join(bin, 'wapa-bluetooth') },
  };
  fs.writeFileSync(path.join(bin, 'wapa-bluetooth'), `#!/bin/bash\nexec bash ${path.join(root, 'bluetooth.sh')} "$@"\n`, { mode: 0o755 });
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
const bt = (sb, args) => run('bash', [path.join(root, 'bluetooth.sh'), ...args], sb.env);
function trigger(sb, line, { headers = AS_ADMIN } = {}) {
  const head = [`${line} HTTP/1.0`, 'Host: x', ...headers, '', ''].join('\r\n');
  return run('bash', [path.join(root, 'system-trigger.sh')], sb.env, head).then(r => {
    const [h, ...rest] = r.out.split('\r\n\r\n');
    const text = rest.join('\r\n\r\n');
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: Number(h.split(' ')[1]), text, body: json };
  });
}

// ---------- bluetooth.sh ----------

test('status: the adapter and devices, paired and connected first, unnamed strangers left out', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const r = await bt(sb, ['status']);
  assert.equal(r.code, 0, r.all);
  const s = JSON.parse(r.out);
  assert.equal(s.installed, true);
  assert.equal(s.running, true);
  assert.deepEqual(s.adapter, { address: '8C:B8:7E:10:22:31', name: 'wapa-box', powered: true, discovering: false, blocked: false });
  assert.deepEqual(s.devices.map(d => [d.address, d.name, d.icon, d.paired, d.connected, d.battery]), [
    ['E4-17-D8-5A-90-12', 'Xbox Wireless Controller', 'input-gaming', true, true, 80],
    ['A0-B1-C2-D3-E4-F5', 'G20S PRO Remote', 'input-keyboard', false, false, null],
  ]);
});

test('status without BlueZ running: no adapter, no devices, and it says so', { skip: !shellOk }, async () => {
  const sb = sandbox();
  fs.writeFileSync(path.join(sb.fx, 'inactive'), '3');
  const s = JSON.parse((await bt(sb, ['status'])).out);
  assert.equal(s.running, false);
  assert.equal(s.adapter, null);
  assert.deepEqual(s.devices, []);
});

test('pair: an agent with nothing to type, scanning on, then pair, trust and connect; a failure says to try again', { skip: !shellOk }, async () => {
  const sb = sandbox();
  let r = await bt(sb, ['pair', 'A0-B1-C2-D3-E4-F5']);
  assert.notEqual(r.code, 0);
  assert.match(r.all, /G20S PRO Remote didn't pair\. Put it in pairing mode again/);
  const script = sb.read('bluetoothctl.in');
  assert.equal(script, `agent NoInputNoOutput\ndefault-agent\nscan on\npair ${REMOTE}\ntrust ${REMOTE}\nconnect ${REMOTE}\nscan off\nquit\n`);
  fs.writeFileSync(path.join(sb.fx, 'pairs'), '');
  r = await bt(sb, ['pair', 'A0-B1-C2-D3-E4-F5']);
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /G20S PRO Remote is paired and connected\n$/);
});

test('connect, disconnect, forget and power reach bluetoothctl with colons; bad addresses never do', { skip: !shellOk }, async () => {
  const sb = sandbox();
  assert.equal((await bt(sb, ['disconnect', 'E4-17-D8-5A-90-12'])).code, 0);
  assert.equal((await bt(sb, ['forget', 'E4-17-D8-5A-90-12'])).code, 0);
  assert.match(sb.read('bluetoothctl.log'), new RegExp(`^disconnect ${PAD}$[\\s\\S]*^remove ${PAD}$`, 'm'));
  const p = await bt(sb, ['power', 'off']);
  assert.equal(p.code, 0, p.all);
  assert.equal(JSON.parse(p.out).adapter.name, 'wapa-box', 'answers with the status');
  for (const bad of ['E4:17:D8:5A:90:12', 'E4-17-D8-5A-90', '-x', '']) {
    const r = await bt(sb, ['connect', bad]);
    assert.notEqual(r.code, 0, bad);
    assert.match(r.all, /isn't a Bluetooth address/);
  }
  assert.doesNotMatch(sb.read('bluetoothctl.log'), /^connect/m);
  fs.writeFileSync(path.join(sb.fx, 'rc'), '1');
  const c = await bt(sb, ['connect', 'E4-17-D8-5A-90-12']);
  assert.match(c.all, /didn't connect\. Is it on, and near the server\?/);
});

test('setup: installs BlueZ only when bluetoothctl is missing, starts it, switches the adapter on', { skip: !shellOk }, async () => {
  const sb = sandbox();
  let r = await bt(sb, ['setup']);
  assert.equal(r.code, 0, r.all);
  assert.equal(sb.read('pacman.log'), '', 'already installed');
  assert.match(sb.read('systemctl.log'), /^enable --now bluetooth\.service$/m);
  assert.match(sb.read('rfkill.log'), /^unblock bluetooth$/m);
  assert.match(sb.read('bluetoothctl.log'), /^power on$/m);
  assert.match(r.out, /Bluetooth is on\n$/);
  // No adapter: it says what would help.
  fs.writeFileSync(path.join(sb.fx, 'show'), 'No default controller available\n');
  r = await bt(sb, ['setup']);
  assert.notEqual(r.code, 0);
  assert.match(r.all, /no Bluetooth adapter\. A USB Bluetooth adapter works too/);
});

// ---------- system-trigger.sh ----------

test('trigger: Bluetooth routes for admins, addresses in one shape, long actions as jobs', { skip: !shellOk }, async () => {
  const sb = sandbox();
  fs.writeFileSync(path.join(sb.bin, 'systemd-run'), `#!/bin/bash\nprintf '%s\\n' "$*" >> "$STUB_LOG/systemd-run.log"\n`, { mode: 0o755 });
  assert.equal((await trigger(sb, 'GET /tools/bluetooth', { headers: [] })).status, 403);
  let r = await trigger(sb, 'GET /tools/bluetooth');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.devices.length, 2);
  r = await trigger(sb, 'POST /tools/bluetooth/power/off');
  assert.equal(r.status, 200, r.text);
  assert.match(fs.readFileSync(sb.env.WAPA_TOOLS_LOG, 'utf8'), /\tbt-power\toff\tok$/m);
  r = await trigger(sb, 'POST /tools/bluetooth/pair/A0-B1-C2-D3-E4-F5');
  assert.equal(r.status, 202, r.text);
  assert.match(sb.read('systemd-run.log'), new RegExp(`-- \\S*system-trigger.sh job \\S+ bt-pair A0-B1-C2-D3-E4-F5 ${ADMIN} boss$`, 'm'));
  for (const bad of ['pair/a0-b1-c2-d3-e4-f5', 'pair/A0:B1:C2:D3:E4:F5', 'pair/..', 'unpair/A0-B1-C2-D3-E4-F5', 'power/maybe']) {
    const b = await trigger(sb, `POST /tools/bluetooth/${bad}`);
    assert.ok([400, 404].includes(b.status), `${bad}: ${b.status}`);
  }
  assert.equal(sb.read('systemd-run.log').split('\n').filter(Boolean).length, 1, 'only the good one started');
});

test('trigger job: runs bluetooth.sh with the address, and its last line is the result', { skip: !shellOk }, async () => {
  const sb = sandbox();
  fs.writeFileSync(path.join(sb.bin, 'wapa-bluetooth'), `#!/bin/bash\nprintf '%s|' "$@" > "$STUB_LOG/bt.args"; echo "Pairing"; echo "G20S PRO Remote is paired and connected"\n`, { mode: 0o755 });
  const id = `${Math.floor(Date.now() / 1000)}-1`;
  fs.writeFileSync(path.join(sb.dir, 'state', 'admin-job.json'), JSON.stringify({ id, state: 'queued', started: new Date().toISOString() }));
  const r = await run('bash', [path.join(root, 'system-trigger.sh'), 'job', id, 'bt-pair', 'A0-B1-C2-D3-E4-F5', ADMIN, 'boss'], sb.env);
  assert.equal(r.code, 0, r.all);
  assert.equal(sb.read('bt.args'), 'pair|A0-B1-C2-D3-E4-F5|');
  const job = JSON.parse(fs.readFileSync(path.join(sb.dir, 'state', 'admin-job.json'), 'utf8'));
  assert.equal(job.state, 'done');
  assert.equal(job.detail, 'G20S PRO Remote is paired and connected');
  const scan = await run('bash', [path.join(root, 'system-trigger.sh'), 'job', id, 'bt-scan', '-', ADMIN, 'boss'], sb.env);
  assert.equal(scan.code, 0, scan.all);
  assert.equal(sb.read('bt.args'), 'scan|', 'no target for a scan');
  const bad = await run('bash', [path.join(root, 'system-trigger.sh'), 'job', id, 'bt-pair', 'A0-B1;reboot', ADMIN, 'boss'], sb.env);
  assert.notEqual(bad.code, 0);
});

// ---------- install.sh, nginx.conf ----------

test('install.sh installs bluetooth.sh and --uninstall removes it; BlueZ is installed only when set up', () => {
  const src = fs.readFileSync(path.join(root, 'install.sh'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(src, /^install -D -m 755 -- "\$SRC\/bluetooth\.sh" \/usr\/lib\/wapa-box\/bluetooth$/m);
  assert.match(src, /^ {2}rm -f -- [^\n]*\/usr\/lib\/wapa-box\/bluetooth( |$)/m);
  assert.doesNotMatch(src.match(/^PACKAGES=\(.*\)$/m)[0], /bluez/, 'so updates need no new packages');
});

test("nginx: the Bluetooth location only at home, behind the admin gate, in fixed shapes", () => {
  const conf = fs.readFileSync(path.join(root, 'nginx.conf'), 'utf8').replace(/\r\n/g, '\n');
  const m = /location ~ "(\^\/status\/tools\/\(bluetooth[^"]*)" \{\n([\s\S]*?)\n {4}\}/.exec(conf);
  assert.ok(m, 'there is a Bluetooth location');
  const re = new RegExp(m[1]);
  for (const ok of ['bluetooth', 'bluetooth/setup', 'bluetooth/scan', 'bluetooth/power/on', 'bluetooth/pair/A0-B1-C2-D3-E4-F5', 'bluetooth/forget/00-11-22-33-44-55']) {
    assert.ok(re.test(`/status/tools/${ok}`), ok);
  }
  for (const bad of ['bluetooth/pair/a0-b1-c2-d3-e4-f5', 'bluetooth/pair/A0:B1:C2:D3:E4:F5', 'bluetooth/pair/A0-B1-C2-D3-E4', 'bluetooth/power/maybe', 'bluetooth/remove/A0-B1-C2-D3-E4-F5', 'bluetooth/scan/x']) {
    assert.ok(!re.test(`/status/tools/${bad}`), bad);
  }
  const body = m[2];
  assert.match(body, /if \(\$wapa_home = 0\) \{\n\s+return 404;/);
  assert.match(body, /auth_request \/_admin_tools;/);
  assert.match(body, /proxy_pass_request_body off;/);
});
