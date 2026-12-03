// Tests for the daily lockdown check: check-updates.sh looking at Jellyfin's port, settings files
// and plugins folder (with a stand-in ss and a pretend Jellyfin folder), and the app's side of it:
// the System page's summary and the admins' notification, told once per problem.
// Run with: node --test tests/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const onPath = t => (process.env.PATH || '').split(':').some(d => fs.existsSync(path.join(d, t)));
const shellOk = process.platform === 'linux' && fs.existsSync('/bin/bash') && onPath('jq');

// A pretend server: stub commands (ss answers what STUB_SS holds; checkupdates finds nothing;
// pacman knows no packages) and a Jellyfin data folder with config/ and plugins/.
function server({ network = { AutoDiscovery: false, EnableRemoteAccess: false }, quickConnect = true, plugins = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-lock-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const stub = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  stub('ss', 'if [[ $* == *8096* ]]; then printf "%b" "${STUB_SS:-}"; else printf "%b" "${STUB_SS_ALL:-}"; fi; exit 0');
  stub('nft', '[[ ${STUB_NFT:-} == loaded ]]');
  stub('checkupdates', 'exit 2');
  stub('pacman', 'exit 1');
  const jf = path.join(dir, 'jellyfin');
  const s = {
    dir, jf, out: path.join(dir, 'updates.json'),
    setNetwork(n) {
      fs.mkdirSync(path.join(jf, 'config'), { recursive: true });
      const els = Object.entries(n).map(([k, v]) => `  <${k}>${v}</${k}>`).join('\n');
      fs.writeFileSync(path.join(jf, 'config', 'network.xml'),
        `<?xml version="1.0" encoding="utf-8"?>\n<NetworkConfiguration xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">\n  <BaseUrl />\n${els}\n  <InternalHttpPort>8096</InternalHttpPort>\n</NetworkConfiguration>\n`);
    },
    setQuickConnect(on) {
      fs.mkdirSync(path.join(jf, 'config'), { recursive: true });
      fs.writeFileSync(path.join(jf, 'config', 'system.xml'),
        `<?xml version="1.0" encoding="utf-8"?>\n<ServerConfiguration>\n  <IsStartupWizardCompleted>true</IsStartupWizardCompleted>\n  <QuickConnectAvailable>${on}</QuickConnectAvailable>\n</ServerConfiguration>\n`);
    },
    addPlugin(folder, meta) {
      fs.mkdirSync(path.join(jf, 'plugins', folder), { recursive: true });
      if (meta) fs.writeFileSync(path.join(jf, 'plugins', folder, 'meta.json'), JSON.stringify(meta));
    },
    // extra: more environment, e.g. WAPA_CONF (install.sh's settings) and the stand-ins' answers.
    run(ss, extra = {}) {
      const r = spawnSync('bash', [path.join(root, 'check-updates.sh')], {
        encoding: 'utf8',
        // WAPA_CONF points at a file that isn't there unless a test gives one, so a machine that
        // has wapa-box installed (/etc/wapa-box.conf) runs these the same as CI does.
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, WAPA_UPDATES: s.out, WAPA_JF_DIR: jf, WAPA_SRC: '',
          WAPA_CONF: path.join(dir, 'no-wapa-box.conf'), STUB_SS: ss, ...extra },
      });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      return JSON.parse(fs.readFileSync(s.out, 'utf8'));
    },
  };
  if (network) s.setNetwork(network);
  if (quickConnect !== null) s.setQuickConnect(quickConnect);
  for (const [folder, meta] of Object.entries(plugins)) s.addPlugin(folder, meta);
  return s;
}
const LOCAL = 'LISTEN 0 512 127.0.0.1:8096 0.0.0.0:*\\nLISTEN 0 512 [::1]:8096 [::]:*\\n';
const OPEN = 'LISTEN 0 512 0.0.0.0:8096 0.0.0.0:*\\nLISTEN 0 512 [::]:8096 [::]:*\\n';
const byId = u => Object.fromEntries(u.lockdown.checks.map(c => [c.id, c]));

test('check-updates.sh: a locked-down Jellyfin is all OK, and the update report keeps its shape', { skip: !shellOk }, () => {
  const s = server({ plugins: { 'AniList_11.0.0.0': { name: 'AniList', status: 'Active' } } });
  const u = s.run(LOCAL);
  assert.deepEqual(u.lockdown.checks.map(c => c.id), ['port', 'discovery', 'remote', 'dlna', 'quickconnect']);
  assert.equal(u.lockdown.ok, true);
  for (const c of u.lockdown.checks) {
    assert.equal(c.state, 'ok', c.id);
    assert.equal(c.since, null, c.id);
    assert.equal(c.run, null, c.id);
  }
  // The update parts are still there, as the app reads them.
  assert.deepEqual(u.packages, []);
  assert.equal(u.otherPackages, 0);
  assert.equal(u.wapa, null);
  assert.ok(Array.isArray(u.errors) && u.checked);
});

test('check-updates.sh: each drift is found, says what to run, and keeps the time it was first seen', { skip: !shellOk }, () => {
  const s = server({
    network: { AutoDiscovery: true, EnableRemoteAccess: true }, quickConnect: false,
    plugins: { 'DLNA_10.0.0.0': { name: 'DLNA', status: 'Active' } },
  });
  let u = s.run(OPEN);
  let c = byId(u);
  assert.equal(u.lockdown.ok, false);
  for (const id of ['port', 'discovery', 'remote', 'dlna', 'quickconnect']) assert.equal(c[id].state, 'bad', id);
  assert.match(c.port.text, /0\.0\.0\.0:8096 \[::\]:8096/);
  assert.equal(c.port.run, './setup.sh security');
  assert.equal(c.discovery.run, './setup.sh security');
  assert.equal(c.remote.run, './setup.sh security');
  assert.equal(c.quickconnect.run, './setup.sh security');
  assert.equal(c.dlna.run, null);
  assert.match(c.dlna.fix, /Uninstall/);
  for (const x of u.lockdown.checks) assert.equal(x.since, u.checked);

  // The next day: still the same problems, so still the same "since".
  const old = '2026-11-30T04:00:00+00:00';
  u.lockdown.checks.forEach(x => { x.since = old; });
  fs.writeFileSync(s.out, JSON.stringify(u));
  u = s.run(OPEN);
  for (const x of u.lockdown.checks) assert.equal(x.since, old, x.id);

  // Fixed: OK again, and no "since" left.
  s.setNetwork({ AutoDiscovery: false, EnableRemoteAccess: false });
  s.setQuickConnect(true);
  fs.rmSync(path.join(s.jf, 'plugins'), { recursive: true });
  u = s.run(LOCAL);
  assert.equal(u.lockdown.ok, true);
  assert.ok(u.lockdown.checks.every(x => x.state === 'ok' && x.since === null));

  // Remote access back on: a new problem, with a new time.
  s.setNetwork({ AutoDiscovery: false, EnableRemoteAccess: true });
  u = s.run(LOCAL);
  c = byId(u);
  assert.equal(c.remote.state, 'bad');
  assert.equal(c.remote.since, u.checked);
  assert.notEqual(c.remote.since, old);
});

test('check-updates.sh: what it can\'t see is unknown, and doesn\'t make an old problem new', { skip: !shellOk }, () => {
  const s = server({ network: null, quickConnect: null });
  let u = s.run('');
  let c = byId(u);
  assert.equal(c.port.state, 'unknown');
  assert.match(c.port.text, /isn't answering/);
  assert.equal(c.port.run, './setup.sh check');
  for (const id of ['discovery', 'remote', 'dlna', 'quickconnect']) {
    assert.equal(c[id].state, 'unknown', id);
    assert.match(c[id].text, /Couldn't read Jellyfin's settings/);
  }
  assert.equal(u.lockdown.ok, false);

  // A problem from yesterday, then a check while Jellyfin was down: it keeps yesterday's time,
  // and when it shows again it's the same problem.
  const old = '2026-11-30T04:00:00+00:00';
  s.setNetwork({ AutoDiscovery: false, EnableRemoteAccess: false });
  s.setQuickConnect(true);
  u = s.run(OPEN);
  byId(u).port.since = old;
  fs.writeFileSync(s.out, JSON.stringify(u));
  u = s.run('');
  assert.equal(byId(u).port.state, 'unknown');
  assert.equal(byId(u).port.since, old);
  u = s.run(OPEN);
  assert.equal(byId(u).port.state, 'bad');
  assert.equal(byId(u).port.since, old);
});

test('check-updates.sh: settings not written down count as Jellyfin\'s defaults (on)', { skip: !shellOk }, () => {
  const s = server({ network: {} });
  const c = byId(s.run(LOCAL));
  assert.equal(c.discovery.state, 'bad');
  assert.equal(c.remote.state, 'bad');
  assert.equal(c.port.state, 'ok');
  // No QuickConnectAvailable in system.xml: on by default.
  fs.writeFileSync(path.join(s.jf, 'config', 'system.xml'), '<ServerConfiguration>\n</ServerConfiguration>\n');
  assert.equal(byId(s.run(LOCAL)).quickconnect.state, 'ok');
});

test('check-updates.sh: the DLNA plugin is found by folder or by name, unless it is off or being removed', { skip: !shellOk }, () => {
  const s = server({ plugins: { 'Dlna_10.0.0.0': null } });
  assert.equal(byId(s.run(LOCAL)).dlna.state, 'bad', 'folder name, no meta.json');
  fs.rmSync(path.join(s.jf, 'plugins'), { recursive: true });
  s.addPlugin('Something_1.0.0.0', { name: 'DLNA', status: 0 });
  assert.equal(byId(s.run(LOCAL)).dlna.state, 'bad', 'meta.json name, status as a number');
  for (const status of ['Disabled', 'Deleted', -1, -5]) {
    s.addPlugin('Something_1.0.0.0', { name: 'DLNA', status });
    assert.equal(byId(s.run(LOCAL)).dlna.state, 'ok', String(status));
  }
});

// The app's side, with the scripts loaded the way the browser loads them, around small stand-ins.
function app(page = 'home') {
  const saved = {};
  const told = [];
  const ctx = {
    console, Date, JSON, Set, Promise, setTimeout, clearTimeout, setInterval, clearInterval,
    session: { userId: 'u1', token: 't' },
    document: { body: { dataset: { page } }, hidden: false, addEventListener() {} },
    window: { addEventListener() {} }, localStorage: {},
    store: { get: k => saved[k] ?? null, set: (k, v) => { saved[k] = v; }, del: k => { delete saved[k]; } },
    esc: s => String(s).replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`),
  };
  vm.createContext(ctx);
  for (const f of ['web/js/notify.js', 'web/js/system.js']) vm.runInContext(fs.readFileSync(path.join(root, f), 'utf8'), ctx, { filename: f });
  vm.runInContext('notify = n => __told.push(n);', Object.assign(ctx, { __told: told }));
  return { ctx, told, saved };
}
const report = checks => ({ checked: '2026-12-01T04:00:00+00:00', lockdown: { ok: !checks.some(c => c.state !== 'ok'), checks } });
const ok = (id, name) => ({ id, name, state: 'ok', text: 'Off', run: null, fix: null, since: null });
const bad = (id, name, since, run = './setup.sh security', fix = null) => ({ id, name, state: 'bad', text: 'On', run, fix, since });

test('System page: the lockdown summary, and one line per command to run', () => {
  const { ctx } = app();
  let l = ctx.lockdownState(report([ok('port', 'Port'), ok('remote', 'Remote access')]));
  assert.equal(l.head, 'OK');
  assert.equal(l.title, 'Locked down');
  assert.equal(l.fixes.length, 0);

  l = ctx.lockdownState(report([
    bad('port', 'Port', 'a'), bad('remote', 'Remote access', 'a'),
    bad('dlna', 'DLNA plugin', 'a', null, 'Remove it.'),
    { id: 'quickconnect', name: 'Quick Connect', state: 'unknown', text: '?', run: './setup.sh check', fix: null, since: null },
  ]));
  assert.equal(l.head, 'Needs attention');
  assert.equal(l.title, '3 need attention');
  assert.equal(l.fixes.map(f => f.tone).join(','), 'bad,bad,');
  assert.match(l.fixes[0].html, /^To fix Port, Remote access: run <code>\.\/setup\.sh security<\/code>/);
  assert.equal(l.fixes[1].html, 'DLNA plugin: Remove it.');
  assert.match(l.fixes[2].html, /To look closer at Quick Connect: run <code>\.\/setup\.sh check<\/code>/);

  assert.equal(ctx.lockdownState(report([{ ...ok('port', 'Port'), state: 'unknown' }])).head, 'Not sure');
  // An older install's report, without the lockdown part, and no report at all.
  assert.equal(ctx.lockdownState({ checked: 'x', packages: [] }).checks, null);
  assert.match(ctx.lockdownState({ checked: 'x' }).title, /install\.sh/);
  assert.match(ctx.lockdownState(null).title, /No lockdown check yet/);
});

test('Notifications: each lockdown problem is told once, and again only when it comes back', () => {
  const { ctx, told } = app();
  ctx.checkLockdown(report([ok('port', 'Port'), ok('remote', 'Remote access')]));
  assert.equal(told.length, 0, 'nothing wrong, nothing told');

  ctx.checkLockdown(report([ok('port', 'Port'), bad('remote', 'Remote access', 't1')]));
  assert.equal(told.length, 1);
  assert.equal(told[0].title, 'Jellyfin lockdown needs attention');
  assert.equal(told[0].text, 'Remote access: On');
  assert.equal(told[0].href, '#/system');

  ctx.checkLockdown(report([ok('port', 'Port'), bad('remote', 'Remote access', 't1')]));
  assert.equal(told.length, 1, 'the same problem, not told again');

  ctx.checkLockdown(report([bad('port', 'Port', 't2'), bad('remote', 'Remote access', 't1'), bad('dlna', 'DLNA plugin', 't2')]));
  assert.equal(told.length, 2, 'two new problems, told together');
  assert.match(told[1].text, /^Port, DLNA plugin\. The System page says how to fix them\.$/);

  ctx.checkLockdown(report([ok('port', 'Port'), bad('remote', 'Remote access', 't3')]));
  assert.equal(told.length, 3, 'fixed, then back: told again');
});

test('Notifications: not told while the System page is showing, nor later for the same problem', () => {
  const { ctx, told } = app('system');
  ctx.checkLockdown(report([bad('remote', 'Remote access', 't1')]));
  assert.equal(told.length, 0);
  ctx.document.body.dataset.page = 'home';
  ctx.checkLockdown(report([bad('remote', 'Remote access', 't1')]));
  assert.equal(told.length, 0);
});

// ---------- Ready for outside visitors: firewall and certificate (EXTERNAL-ACCESS-PLAN.md) ----------

// install.sh's settings file, for the checks that only run on a machine it set up.
function conf(s, lines) {
  const f = path.join(s.dir, 'wapa-box.conf');
  fs.writeFileSync(f, lines.join('\n') + '\n');
  return f;
}

test('check-updates.sh: firewall on and loaded is OK; on but not loaded is bad, with the fix', { skip: !shellOk }, () => {
  const s = server();
  const WAPA_CONF = conf(s, ['PORT=8080', 'FIREWALL=on', 'HTTPS=off']);
  let c = byId(s.run(LOCAL, { WAPA_CONF, STUB_NFT: 'loaded' })).firewall;
  assert.equal(c.state, 'ok');
  assert.match(c.text, /^On: only wapa-box, SSH, and mDNS from home$/);
  c = byId(s.run(LOCAL, { WAPA_CONF, STUB_NFT: '' })).firewall;
  assert.equal(c.state, 'bad');
  assert.equal(c.run, 'systemctl restart wapa-box-firewall');
});

test('check-updates.sh: firewall off lists the ports that answer the network, not those on this machine only', { skip: !shellOk }, () => {
  const s = server();
  const WAPA_CONF = conf(s, ['PORT=8080', 'FIREWALL=off']);
  const all = [
    'LISTEN 0 128 0.0.0.0:22 0.0.0.0:*', 'LISTEN 0 511 0.0.0.0:8080 0.0.0.0:*', 'LISTEN 0 511 *:5055 *:*',
    'LISTEN 0 511 [::]:22 [::]:*', 'LISTEN 0 511 127.0.0.1:8989 0.0.0.0:*', 'LISTEN 0 511 [::1]:9696 [::]:*',
  ].join('\n') + '\n';
  const c = byId(s.run(LOCAL, { WAPA_CONF, STUB_SS_ALL: all })).firewall;
  assert.equal(c.state, 'bad');
  assert.match(c.text, /answer the whole network: 22 5055 8080\./);
  assert.equal(c.run, './setup.sh headless');
  // Nothing on the network: OK.
  assert.equal(byId(s.run(LOCAL, { WAPA_CONF, STUB_SS_ALL: 'LISTEN 0 511 127.0.0.1:8989 0.0.0.0:*\n' })).firewall.state, 'ok');
});

test('check-updates.sh: no settings file (not set up by install.sh) adds no firewall or certificate check', { skip: !shellOk }, () => {
  const s = server();
  const ids = s.run(LOCAL, { WAPA_CONF: path.join(s.dir, 'missing.conf'), STUB_SS_ALL: 'LISTEN 0 128 0.0.0.0:22 0.0.0.0:*\n' })
    .lockdown.checks.map(c => c.id);
  assert.deepEqual(ids, ['port', 'discovery', 'remote', 'dlna', 'quickconnect']);
});

const opensslOk = spawnSync('openssl', ['version']).status === 0;
test('check-updates.sh: the HTTPS certificate is OK with time left, bad under 14 days', { skip: (!shellOk || !opensslOk) && 'needs bash and openssl' }, () => {
  const s = server();
  const cert = days => {
    const f = path.join(s.dir, `cert-${days}.pem`);
    const r = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', String(days),
      '-subj', '/CN=wapa.test', '-keyout', path.join(s.dir, `key-${days}.pem`), '-out', f], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return f;
  };
  let c = byId(s.run(LOCAL, { WAPA_CONF: conf(s, ['FIREWALL=on', 'HTTPS=on', `TLS_CERT=${cert(60)}`]), STUB_NFT: 'loaded' })).cert;
  assert.equal(c.state, 'ok');
  assert.match(c.text, /^Good for (59|60) more days$/);
  c = byId(s.run(LOCAL, { WAPA_CONF: conf(s, ['FIREWALL=on', 'HTTPS=on', `TLS_CERT=${cert(5)}`]), STUB_NFT: 'loaded' })).cert;
  assert.equal(c.state, 'bad');
  assert.match(c.text, /^Runs out in [45] days/);
  assert.equal(c.run, './setup.sh https');
});
