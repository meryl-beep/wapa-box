// The System page's Repair button: repair.sh (install.sh again, setup.sh's safe steps as the
// folder's owner, the services, then the same checks as automatic updates), its routes in
// system-trigger.sh and nginx.conf, install.sh's service for it, autoupdate.sh's health check, and
// the page's helpers (web/js/system.js). install.sh, setup.sh, systemctl and the health check are
// stand-ins that note what they were asked.
// Run with: node --test tests/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawn } = require('node:child_process');

const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
const onPath = t => (process.env.PATH || '').split(':').some(d => fs.existsSync(path.join(d, t)));
const shellOk = process.platform === 'linux' && fs.existsSync('/bin/bash') && ['jq', 'flock', 'timeout', 'shred', 'getent'].every(onPath);
const SECRET = 'correct horse battery 9';

// ---------- The page's helpers ----------

function page() {
  const ctx = {
    console, Date, JSON, Set, Promise, setTimeout, clearTimeout, setInterval, clearInterval,
    session: { userId: 'u1', token: 't', name: 'boss' },
    document: { body: { dataset: { page: 'home' } }, hidden: false, addEventListener() {} },
    window: { addEventListener() {} }, localStorage: {},
    store: { get: () => null, set() {}, del() {} },
    esc: s => String(s).replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`),
  };
  vm.createContext(ctx);
  for (const f of ['web/js/notify.js', 'web/js/system.js']) vm.runInContext(read(f), ctx, { filename: f });
  return vm.runInContext('({ repairSummary, repairShowLog, REPAIR_MARK, sysLine })', ctx);
}
const at = '2026-12-02T20:00:00Z';
const stepOf = (id, state, detail = '') => ({ id, name: id, state, detail });

test('Repair, on the page: what the status line says for each outcome', () => {
  const { repairSummary, REPAIR_MARK } = page();
  const plain = x => JSON.parse(JSON.stringify(x));   // objects from the page's own realm
  assert.deepEqual(plain(repairSummary(null)), { tone: '', text: '' });
  assert.deepEqual(plain(repairSummary({ state: 'none' })), { tone: '', text: '' });
  assert.match(repairSummary({ state: 'running', running: true, started: at }).text, /^Repairing since .*you can leave this page/);
  assert.equal(repairSummary({ state: 'running', running: false, started: at }).tone, 'bad', 'one that stopped half way');
  const ok = repairSummary({ state: 'done', started: at, finished: at, steps: [stepOf('health', 'done')], needs: [] });
  assert.equal(ok.tone, 'ok');
  assert.match(ok.text, /Everything works\.$/);
  const needs = repairSummary({ state: 'done', started: at, finished: at, steps: [], needs: [{ id: 'jellyfin-password' }] });
  assert.equal(needs.tone, 'warn');
  assert.match(needs.text, /1 thing needs you \(below\)/);
  const two = repairSummary({ state: 'done', started: at, finished: at, steps: [], needs: [{ id: 'a' }, { id: 'b' }] });
  assert.match(two.text, /2 things need you/);
  const bad = repairSummary({ state: 'failed', started: at, finished: at, problem: 'nginx rejects its configuration', steps: [], needs: [] });
  assert.equal(bad.tone, 'bad');
  assert.match(bad.text, /still doesn't work: nginx rejects its configuration\. The details are below\./);
  const step = repairSummary({ state: 'failed', started: at, finished: at, steps: [stepOf('install', 'failed', 'The installer stopped.')], needs: [] });
  assert.match(step.text, /The installer stopped\./, 'without a problem, the failed step says why');
  assert.equal(REPAIR_MARK.needs, '??');
  assert.equal(REPAIR_MARK.done, 'OK');
});

test('Repair, on the page: the output shows only when something failed', () => {
  const { repairShowLog } = page();
  assert.equal(repairShowLog(null), false);
  assert.equal(repairShowLog({ state: 'done', steps: [stepOf('a', 'done'), stepOf('b', 'needs')] }), false, 'needing you is not a failure');
  assert.equal(repairShowLog({ state: 'done', steps: [stepOf('a', 'failed')] }), true);
  assert.equal(repairShowLog({ state: 'failed', steps: [] }), true);
  assert.equal(repairShowLog({ state: 'running', running: true, steps: [] }), false);
  assert.equal(repairShowLog({ state: 'running', running: false, steps: [] }), true);
});

test('Repair log: install.sh\'s terminal colours are left out', () => {
  const { sysLine } = page();
  assert.equal(sysLine('\x1b[1;31m::\x1b[0m Setting up Transmission'), ':: Setting up Transmission');
  assert.equal(sysLine('\x1b[1;31m::\x1b[0m error: it failed'), '<span class="sys-l-bad">:: error: it failed</span>');
});

// ---------- A scratch server ----------

function sandbox({ seerr = true, shoko = true, arr = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-repair-'));
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'log');
  const fx = path.join(dir, 'fx');
  const src = path.join(dir, 'src');
  const state = path.join(dir, 'state');
  for (const d of [bin, log, fx, src, state]) fs.mkdirSync(d, { recursive: true });
  const stub = (file, body) => fs.writeFileSync(file, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  // systemctl: fx/installed lists the installed services, fx/state/<name> a service's state
  // (active unless said), fx/enabled the enabled ones; restart makes one active.
  const installed = ['nginx', 'jellyfin', 'wapa-box-auth', ...(seerr ? ['seerr'] : []), ...(shoko ? ['shoko-server'] : []),
    ...(arr ? ['sonarr', 'radarr', 'prowlarr'] : [])];
  fs.writeFileSync(path.join(fx, 'installed'), installed.join('\n') + '\n');
  fs.writeFileSync(path.join(fx, 'enabled'), installed.join('\n') + '\n');
  fs.mkdirSync(path.join(fx, 'state'));
  stub(path.join(bin, 'systemctl'), `printf '%s\\n' "$*" >> "$STUB_LOG/systemctl.log"
svc() { local s=\${1%.service}; printf '%s' "$s"; }
st() { cat "$FX/state/$1" 2>/dev/null || echo active; }
case $1 in
  cat) grep -qx "$(svc "$2")" "$FX/installed" ;;
  is-active) q=; [[ $2 == --quiet ]] && { q=1; shift; }
    # The update and repair services run only when a test says so (fx/repairing); a running
    # oneshot service is "activating", which fails, as systemctl's does.
    case $2 in *repair*) s=inactive; [[ -e $FX/repairing ]] && s=activating ;; *update*) s=inactive ;; *) s=$(st "$(svc "$2")") ;; esac
    [[ $q ]] || echo "$s"; [[ $s == active ]] ;;
  is-enabled) grep -qx "$(svc "$3")" "$FX/enabled" ;;
  restart) n=$(svc "$2"); [[ -e $FX/restart-fails ]] || echo active > "$FX/state/$n" ;;
  start) exit "$(cat "$FX/start.rc" 2>/dev/null || echo 0)" ;;
  *) true ;;
esac
# The case's own answer (grep's, or the test's) is the status, as systemctl's would be.
exit $?`);
  stub(path.join(bin, 'sleep'), 'exit 0');
  stub(path.join(bin, 'pacman'), 'exit 1');
  // The health check (autoupdate.sh health): fx/health is what it says and fx/health.rc its status.
  stub(path.join(bin, 'wapa-health'), `printf '%s\\n' "$*" >> "$STUB_LOG/health.log"; cat "$FX/health" 2>/dev/null; exit "$(cat "$FX/health.rc" 2>/dev/null || echo 0)"`);
  // The clone: install.sh and setup.sh note how they were run. setup.sh copies the answers it was
  // given, and fx/setup.<step> (if there) is what it prints, fx/setup.<step>.rc its status.
  stub(path.join(src, 'install.sh'), `printf '%s|NO_PULL=%s|UNATTENDED=%s|umask=%s\\n' "$*" "$WAPA_NO_PULL" "$WAPA_UNATTENDED" "$(umask)" >> "$STUB_LOG/install.log"
exit "$(cat "$FX/install.rc" 2>/dev/null || echo 0)"`);
  stub(path.join(src, 'setup.sh'), `printf '%s|REPAIR=%s\\n' "$*" "$WAPA_REPAIR" >> "$STUB_LOG/setup.log"
cp -- "$WAPA_ANSWERS" "$STUB_LOG/answers.$1"; printf '%s\\n' "$WAPA_ANSWERS" > "$STUB_LOG/answers.path"
cat "$FX/setup.$1" 2>/dev/null || echo "   + $1 works"
exit "$(cat "$FX/setup.$1.rc" 2>/dev/null || echo 0)"`);
  const conf = path.join(dir, 'wapa-box.conf');
  fs.writeFileSync(conf, `PORT=8080\n${seerr ? 'SEERR_URL=http://127.0.0.1:5055\n' : ''}`);
  const sb = {
    dir, fx, src, state,
    read: n => { try { return fs.readFileSync(path.join(log, n), 'utf8'); } catch { return ''; } },
    result: () => JSON.parse(fs.readFileSync(path.join(state, 'repair.json'), 'utf8')),
    output: () => fs.readFileSync(path.join(state, 'repair.log'), 'utf8'),
    set: (f, s) => fs.writeFileSync(path.join(fx, f), s),
    login: path.join(dir, 'run', 'login'),
  };
  sb.env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, STUB_LOG: log, FX: fx, WAPA_SRC: src, WAPA_STATE: state, WAPA_CONF: conf,
    WAPA_LOCK: path.join(dir, 'update.lock'), WAPA_ADMIN_LOCK: path.join(dir, 'admin.lock'), WAPA_REPAIR_LOGIN: sb.login,
    WAPA_REPAIR_RUN: path.join(dir, 'run'), WAPA_REPAIR_SUDOERS: path.join(dir, 'sudoers'), WAPA_HEALTH: path.join(bin, 'wapa-health'),
    WAPA_TOOLS_LOG: path.join(dir, 'admin-tools.log') };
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
    p.on('close', code => resolve({ code, out, err }));
  });
}
const repair = (sb, env = {}) => run('bash', [path.join(root, 'repair.sh')], { ...sb.env, ...env });
function trigger(sb, line, { headers = [], body = '' } = {}) {
  const head = [`${line} HTTP/1.0`, 'Host: x', ...headers, ...(body ? [`Content-Length: ${Buffer.byteLength(body)}`] : []), '', ''].join('\r\n');
  return run('bash', [path.join(root, 'system-trigger.sh')], sb.env, head + body).then(r => {
    const [h, ...rest] = r.out.split('\r\n\r\n');
    const text = rest.join('\r\n\r\n');
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: Number(h.split(' ')[1]), text, body: json };
  });
}

// ---------- repair.sh ----------

test('repair.sh: install.sh again without a pull, the safe steps in order, then the checks', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const r = await repair(sb);
  assert.equal(r.code, 0, r.err);
  assert.match(sb.read('install.log'), /^\|NO_PULL=1\|UNATTENDED=1\|umask=0022$/m, 'no pull, no questions, the usual umask');
  assert.deepEqual(sb.read('setup.log').trim().split('\n'), ['jellyfin|REPAIR=1', 'shoko|REPAIR=1', 'seerr|REPAIR=1']);
  const res = sb.result();
  assert.equal(res.state, 'done');
  assert.deepEqual(res.steps.map(s => [s.id, s.state]), [['install', 'done'], ['jellyfin', 'done'], ['shoko', 'done'], ['seerr', 'done'], ['arr', 'skipped'], ['health', 'done']]);
  assert.equal(res.steps.find(s => s.id === 'arr').detail, 'Not installed');
  assert.deepEqual(res.needs, []);
  assert.equal(res.problem, null);
  assert.ok(res.services.some(s => s.name === 'jellyfin' && s.label === 'Jellyfin' && s.state === 'active'));
  assert.equal(sb.read('health.log').trim(), 'health', 'autoupdate.sh health');
  // The answers say no to installing anything new; there's no password without one from the page.
  const answers = sb.read('answers.jellyfin');
  assert.match(answers, /^Set up Sonarr, Radarr, and Prowlarr\?\tn$/m);
  assert.match(answers, /^Add Recyclarr\tn$/m);
  assert.doesNotMatch(answers, /Password for/);
  assert.equal(fs.existsSync(sb.read('answers.path').trim()), false, 'the answers file is gone afterwards');
  assert.equal(fs.existsSync(sb.env.WAPA_REPAIR_SUDOERS), false, 'no sudo rule is left behind');
  assert.equal(fs.statSync(path.join(sb.state, 'repair.log')).mode & 0o777, 0o600, 'the output is root-only');
  assert.equal(fs.statSync(path.join(sb.state, 'repair.json')).mode & 0o777, 0o644);
});

test('repair.sh: a step that stops for a password is "needs you", not a failure, and is listed once', { skip: !shellOk }, async () => {
  const sb = sandbox();
  for (const s of ['shoko', 'seerr']) {
    sb.set(`setup.${s}`, '   + Signed in\nerror: No answer was given for: Password for your Jellyfin admin\nThe full log is in /x\n');
    sb.set(`setup.${s}.rc`, '1');
  }
  const r = await repair(sb);
  assert.equal(r.code, 0, r.err);
  const res = sb.result();
  assert.equal(res.state, 'done');
  assert.deepEqual(res.steps.filter(s => s.state === 'needs').map(s => s.id), ['shoko', 'seerr']);
  assert.equal(res.needs.length, 1);
  assert.equal(res.needs[0].id, 'jellyfin-password');
  assert.equal(res.needs[0].password, true);
  assert.deepEqual(res.needs[0].steps, ['Requests (Jellyseerr)', 'Shoko (anime)']);
});

test('repair.sh: Shoko or Jellyfin not set up yet, and an unknown question, say what to do', { skip: !shellOk }, async () => {
  const sb = sandbox();
  sb.set('setup.jellyfin', 'error: No answer was given for: Admin password\n');
  sb.set('setup.jellyfin.rc', '1');
  sb.set('setup.shoko', 'error: No answer was given for: Shoko password\n');
  sb.set('setup.shoko.rc', '1');
  sb.set('setup.seerr', 'error: No answer was given for: Favourite colour\n');
  sb.set('setup.seerr.rc', '1');
  await repair(sb);
  const res = sb.result();
  assert.deepEqual(res.needs.map(n => [n.id, n.password]), [['jellyfin-setup', false], ['shoko-setup', false], ['ask:seerr', false]]);
  assert.match(res.needs[1].text, /AniDB/);
  assert.match(res.needs[2].text, /Favourite colour/);
});

test('repair.sh: the password from the page reaches setup.sh in the answers only, and is deleted', { skip: !shellOk }, async () => {
  const sb = sandbox();
  fs.mkdirSync(path.dirname(sb.login), { recursive: true });
  fs.writeFileSync(sb.login, `boss\n${SECRET}\n`, { mode: 0o600 });
  const r = await repair(sb);
  assert.equal(r.code, 0, r.err);
  assert.match(sb.read('answers.seerr'), new RegExp(`^Jellyfin admin username\\tboss$`, 'm'));
  assert.match(sb.read('answers.seerr'), new RegExp(`^Password for boss\\t${SECRET}$`, 'm'));
  assert.equal(fs.existsSync(sb.login), false, 'the page\'s file is gone');
  assert.equal(fs.existsSync(sb.read('answers.path').trim()), false, 'and so are the answers');
  for (const f of [path.join(sb.state, 'repair.json'), path.join(sb.state, 'repair.log')]) {
    assert.doesNotMatch(fs.readFileSync(f, 'utf8'), new RegExp(SECRET), `${path.basename(f)} has no password`);
  }
  assert.doesNotMatch(sb.read('setup.log'), new RegExp(SECRET), 'nor any command line');
  assert.match(sb.output(), /Signs in to Jellyfin as boss/);
});

test('repair.sh: a stopped service is started again; what still fails is the problem, with its log', { skip: !shellOk }, async () => {
  let sb = sandbox();
  sb.set('state/seerr', 'failed');
  let r = await repair(sb);
  assert.equal(r.code, 0, r.err);
  assert.match(sb.read('systemctl.log'), /^restart seerr\.service$/m);
  assert.match(sb.result().steps.at(-1).detail, /Started again: Requests \(Jellyseerr\)/);
  // It doesn't start: the repair failed, and says which.
  sb = sandbox();
  sb.set('state/seerr', 'failed');
  sb.set('restart-fails', '');
  r = await repair(sb);
  assert.equal(r.code, 1);
  assert.equal(sb.result().state, 'failed');
  assert.match(sb.result().problem, /Requests \(Jellyseerr\) didn't start/);
  // The checks fail: that's the problem.
  sb = sandbox();
  sb.set('health', 'nginx rejects its configuration\n');
  sb.set('health.rc', '1');
  r = await repair(sb);
  assert.equal(r.code, 1);
  assert.equal(sb.result().problem, 'nginx rejects its configuration');
  assert.match(sb.output(), /== Check that everything answers ==/);
  // A service someone switched off isn't started.
  sb = sandbox();
  sb.set('state/shoko-server', 'inactive');
  sb.set('enabled', 'nginx\njellyfin\nwapa-box-auth\nseerr\n');
  await repair(sb);
  assert.doesNotMatch(sb.read('systemctl.log'), /restart shoko-server/);
  assert.equal(sb.result().state, 'done');
});

test('repair.sh: the installer failing, or a step failing, is a failed repair that says why', { skip: !shellOk }, async () => {
  const sb = sandbox();
  sb.set('install.rc', '1');
  sb.set('setup.seerr', '   + Jellyseerr is running\nerror: Jellyseerr didn\'t finish its setup.\nThe full log is in /x\n');
  sb.set('setup.seerr.rc', '1');
  const r = await repair(sb);
  assert.equal(r.code, 1);
  const res = sb.result();
  assert.equal(res.state, 'failed');
  assert.match(res.steps[0].detail, /installer stopped/);
  assert.equal(res.steps.find(s => s.id === 'seerr').detail, "Jellyseerr didn't finish its setup.");
  assert.deepEqual(res.needs, []);
});

test('repair.sh: one at a time, and never during an update', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const holder = spawn('flock', [sb.env.WAPA_LOCK, 'sleep', '5'], { env: process.env });
  await new Promise(res => setTimeout(res, 300));
  const r = await repair(sb);
  holder.kill();
  assert.equal(r.code, 1);
  assert.match(r.err, /running/);
  assert.equal(fs.existsSync(path.join(sb.state, 'repair.json')), false);
  assert.equal(sb.read('install.log'), '');
});

// ---------- system-trigger.sh ----------

test('trigger: GET /repair before any, POST starts the service, refused while busy', { skip: !shellOk }, async () => {
  const sb = sandbox();
  let r = await trigger(sb, 'GET /repair');
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.body, { state: 'none', running: false, log: '' });
  r = await trigger(sb, 'POST /repair');
  assert.equal(r.status, 202, r.text);
  assert.match(sb.read('systemctl.log'), /^start --no-block wapa-box-repair\.service$/m);
  assert.equal(fs.existsSync(sb.login), false, 'no password, no file');
  // While it runs (the service, or the lock), another one or an update is refused.
  sb.set('repairing', '');
  r = await trigger(sb, 'POST /repair');
  assert.equal(r.status, 409);
  r = await trigger(sb, 'POST /update-wapa');
  assert.equal(r.status, 409, 'an update waits for the repair');
  fs.rmSync(path.join(sb.fx, 'repairing'));
  // What the last one did, with the end of its output.
  fs.writeFileSync(path.join(sb.state, 'repair.json'), JSON.stringify({ state: 'done', steps: [], needs: [] }));
  fs.writeFileSync(path.join(sb.state, 'repair.log'), Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n') + '\n');
  r = await trigger(sb, 'GET /repair');
  assert.equal(r.body.state, 'done');
  assert.equal(r.body.running, false);
  assert.match(r.body.log, /line 199$/);
  assert.doesNotMatch(r.body.log, /line 100\n/, 'only the end');
});

test('trigger: a Jellyfin password in the body goes to a root-only file, never anywhere else', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const r = await trigger(sb, 'POST /repair', { body: JSON.stringify({ user: 'boss', password: SECRET }) });
  assert.equal(r.status, 202, r.text);
  assert.equal(fs.readFileSync(sb.login, 'utf8'), `boss\n${SECRET}\n`);
  assert.equal(fs.statSync(sb.login).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(sb.login)).mode & 0o777, 0o700);
  assert.doesNotMatch(sb.read('systemctl.log'), new RegExp(SECRET));
  for (const [body, why] of [['not json', 'not JSON'], [JSON.stringify({ user: 'boss' }), 'no password'],
    [JSON.stringify({ user: 'a/b', password: 'x' }), 'a bad name'], [JSON.stringify({ user: 'boss', password: 'a\nb' }), 'a line break'],
    [JSON.stringify({ user: 'boss', password: 'x'.repeat(129) }), 'too long']]) {
    fs.rmSync(sb.login, { force: true });
    const b = await trigger(sb, 'POST /repair', { body });
    assert.equal(b.status, 400, why);
    assert.equal(fs.existsSync(sb.login), false, why);
  }
  // Didn't start: the password doesn't stay behind.
  sb.set('start.rc', '1');
  const f = await trigger(sb, 'POST /repair', { body: JSON.stringify({ user: 'boss', password: SECRET }) });
  assert.equal(f.status, 500);
  assert.equal(fs.existsSync(sb.login), false);
});

// ---------- autoupdate.sh health ----------

test('autoupdate.sh health: the automatic update\'s checks alone, for the repair; it writes nothing', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const bin = path.join(sb.dir, 'bin');
  // nginx -t, and every address answering as it should.
  fs.writeFileSync(path.join(bin, 'nginx'), `#!/bin/bash\nexit "$(cat "$FX/nginx.rc" 2>/dev/null || echo 0)"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/bash\nurl=\${@: -1}; case $url in */auth/2fa) printf 401 ;; *) printf 200 ;; esac\n`, { mode: 0o755 });
  const env = { ...sb.env, WAPA_HEALTH_TRIES: '1', WAPA_JF: 'http://jf', WAPA_AUTOUPDATE_LOG: path.join(sb.dir, 'au.log') };
  let r = await run('bash', [path.join(root, 'autoupdate.sh'), 'health'], env);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.out, '');
  sb.set('nginx.rc', '1');
  r = await run('bash', [path.join(root, 'autoupdate.sh'), 'health'], env);
  assert.equal(r.code, 1);
  assert.equal(r.out.trim(), 'nginx rejects its configuration');
  assert.equal(fs.existsSync(env.WAPA_AUTOUPDATE_LOG), false, 'no log, no report');
  assert.equal(fs.existsSync(path.join(sb.state, 'autoupdate.json')), false);
});

// ---------- install.sh, nginx.conf, setup.sh ----------

test('install.sh installs repair.sh with its service, and takes both away on uninstall', () => {
  const s = read('install.sh');
  assert.match(s, /install -D -m 755 -- "\$SRC\/repair\.sh" \/usr\/lib\/wapa-box\/repair/);
  const unit = s.slice(s.indexOf('cat > /etc/systemd/system/wapa-box-repair.service'));
  assert.match(unit.slice(0, 400), /Type=oneshot[\s\S]*UMask=0022[\s\S]*Environment=WAPA_SRC=\$SRC[\s\S]*ExecStart=\/usr\/lib\/wapa-box\/repair\n/);
  assert.match(s, /wapa-box-repair\.service \/usr\/lib\/wapa-box\/repair\n/, 'removed with the System page');
});

test('nginx: one location for the repair, for admins (from outside, super admins signed in again), a small body', () => {
  const s = read('nginx.conf');
  const i = s.indexOf('location = /status/system/repair {');
  assert.ok(i > 0);
  const block = s.slice(i, s.indexOf('\n    }\n', i));
  assert.doesNotMatch(block, /return 404;/);
  assert.match(block, /auth_request \/_admin_gate;/);
  assert.match(block, /client_max_body_size 1k;/);
  assert.match(block, /limit_except GET POST \{ deny all; \}/);
  assert.match(block, /proxy_pass http:\/\/unix:\/run\/wapa-box-trigger\.sock:\/repair;/);
  assert.equal(s.match(/\/status\/system\/repair/g).length, 1, 'only one way in');
});

test('setup.sh: in a repair it signs in with wapa-box\'s own key, and asks for the password Jellyseerr needs', () => {
  const s = read('setup.sh');
  const signIn = s.slice(s.indexOf('jf_sign_in() {'), s.indexOf('# Steps that use Jellyfin'));
  assert.match(signIn, /WAPA_REPAIR[\s\S]*sudo test -s "\$JF_KEY_FILE"[\s\S]*JF_TOKEN=\$\(sudo cat -- "\$JF_KEY_FILE"/);
  assert.match(signIn, /! preset "Jellyfin admin username"/, 'a password from the page wins over the key');
  const seerr = s.slice(s.indexOf('seerr_first_run() {'), s.indexOf('step_seerr() {'));
  assert.match(seerr, /-z \$jf_pass && -n \$\{WAPA_REPAIR:-\}.*secret "Password for your Jellyfin admin"/);
});
