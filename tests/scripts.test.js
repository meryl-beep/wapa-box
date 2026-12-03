// The app's scripts share one global scope, in the order index.html loads them. A name declared
// twice (const, let, class) stops a whole script from loading, so check they compile together.
// Also the shell scripts: install.sh's options, and setup.sh's automation step (Sonarr, Radarr,
// Prowlarr) against stand-in servers, with pacman, sudo, and systemctl stubbed out; the automatic
// wapa-box update (autoupdate.sh) against a stand-in for GitHub, Jellyfin, and wapa-box's port; and
// the System page's server side (system-trigger.sh, and its nginx locations in a real nginx).
// Run with: node --test tests/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { freePort } = require('./port');

const root = path.join(__dirname, '..');
const web = path.join(root, 'web');
const html = fs.readFileSync(path.join(web, 'index.html'), 'utf8');
const scripts = [...html.matchAll(/<script src="(js\/[^"]+)"><\/script>/g)].map(m => m[1]);

test('index.html loads every script in web/js', () => {
  const files = fs.readdirSync(path.join(web, 'js')).filter(f => f.endsWith('.js')).map(f => `js/${f}`).sort();
  assert.deepEqual([...scripts].sort(), files);
});

test('the scripts compile together without a name declared twice', () => {
  const code = scripts.map(s => fs.readFileSync(path.join(web, s), 'utf8')).join('\n;\n');
  assert.doesNotThrow(() => new vm.Script(code, { filename: 'wapa-box (all scripts)' }));
});

// ---------- Shell scripts ----------

const haveBash = (() => { try { return fs.existsSync('/bin/bash') && fs.existsSync('/usr/bin/env'); } catch { return false; } })();
const tools = ['jq', 'curl', 'git'].every(t => (process.env.PATH || '').split(':').some(d => fs.existsSync(path.join(d, t))));
const shellOk = haveBash && tools && process.platform === 'linux';

// A scratch folder with stub commands. Every call is logged in log/<name>.log.
function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-test-'));
  fs.chmodSync(dir, 0o755);
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'log');
  fs.mkdirSync(bin);
  fs.mkdirSync(log, { mode: 0o777 });
  fs.chmodSync(log, 0o777);
  const stub = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/bash\nprintf '%s\\n' "$*" >> "$STUB_LOG/${name}.log"\n${body}\n`, { mode: 0o755 });
  // sudo runs the command as is, but never the installer itself. Run as a normal user (as on
  // GitHub's runner), install can't hand a file to root, so its -o and -g are dropped there.
  stub('sudo', `while [[ \${1:-} == -* ]]; do case $1 in -u) shift 2 ;; *) shift ;; esac; done
for a in "$@"; do [[ $a == */install.sh ]] && exit 0; done
if [[ $1 == install && $EUID -ne 0 ]]; then
  kept=(); drop=0
  for a in "$@"; do if (( drop )); then drop=0; continue; fi; case $a in -o|-g) drop=1 ;; *) kept+=("$a") ;; esac; done
  set -- "\${kept[@]}"
fi
exec "$@"`);
  // systemctl knows the units in STUB_UNITS, and everything else it's asked succeeds.
  stub('systemctl', `if [[ $1 == cat ]]; then for u in \${STUB_UNITS:-}; do [[ $u == "$2" ]] && exit 0; done; exit 1; fi
exit 0`);
  stub('pacman', 'exit 0');
  stub('ip', "echo '1.1.1.1 via 10.0.0.1 dev eth0 src 10.0.0.5 uid 0'");
  stub('ss', 'exit 0');
  stub('journalctl', 'exit 0');
  return { dir, bin, log, read: name => { try { return fs.readFileSync(path.join(log, `${name}.log`), 'utf8'); } catch { return ''; } } };
}

function run(cmd, args, env, input) {
  return new Promise(resolve => {
    const p = spawn(cmd, args, { env, cwd: root });
    let out = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { out += d; });
    if (input !== undefined) p.stdin.end(input);
    p.on('close', code => resolve({ code, out }));
  });
}

// A stand-in for an *arr app's API (or Jellyseerr's): fixed answers for GETs, lists that POSTs
// add to, and a record of every request. Requests without the right X-Api-Key get 401.
function standIn(key, routes) {
  const lists = {};
  const calls = [];
  for (const [p, v] of Object.entries(routes)) if (Array.isArray(v)) lists[p] = JSON.parse(JSON.stringify(v));
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      const p = req.url.split('?')[0];
      calls.push({ method: req.method, path: p, body: body ? JSON.parse(body) : null });
      const send = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
      if (req.headers['x-api-key'] !== key) return send(401, { message: 'Unauthorized' });
      if (req.method === 'GET' && p in lists) return send(200, lists[p]);
      if (req.method === 'GET' && p in routes) return send(200, routes[p]);
      if (req.method === 'POST' && p.endsWith('/test')) return send(200, {});
      if (req.method === 'POST' && p in lists) {
        const item = { id: lists[p].length + 1, ...JSON.parse(body) };
        lists[p].push(item);
        return send(201, item);
      }
      send(404, { message: 'Not found' });
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, calls, lists, port: server.address().port })));
}

const field = (name, value = '') => ({ name, value });
const transmissionSchema = category => [{ implementation: 'Transmission', name: '', protocol: 'torrent', fields: [
  field('host', 'localhost'), field('port', 9091), field('useSsl', false), field('urlBase', '/transmission/'),
  field('username'), field('password'), field(category, 'tv-sonarr'), field('addPaused', false),
] }];
const appSchema = name => ({ implementation: name, name: '', syncLevel: 'addOnly', fields: [
  field('prowlarrUrl', 'http://localhost:9696'), field('baseUrl', 'http://localhost'), field('apiKey'), field('syncCategories', [5000]),
] });
const indexerSchema = def => ({ definitionName: def, name: def, implementation: 'Cardigann', enable: false, fields: [
  field('definitionFile', def), field('baseUrl', `https://${def}.example/`), ...(def === 'nyaasi' ? [field('sonarr_compatibility', false)] : []),
] });
const configXml = (port, key) => `<Config>\n  <BindAddress>*</BindAddress>\n  <Port>${port}</Port>\n  <UrlBase></UrlBase>\n  <ApiKey>${key}</ApiKey>\n</Config>\n`;

test('install.sh takes --with-arr and --with-recyclarr, and passes on the package names', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const env = { PATH: `${sb.bin}:${process.env.PATH}`, STUB_LOG: sb.log, SONARR_PKG: 'sonarr', RADARR_PKG: 'my-radarr', PROWLARR_PKG: 'prowlarr' };
  // As root, it skips straight to installing; as another user it hands itself to sudo first.
  const asUser = (args) => (process.getuid && process.getuid() === 0
    ? run('runuser', ['-u', 'nobody', '--', 'env', ...Object.entries(env).map(([k, v]) => `${k}=${v}`), 'bash', path.join(root, 'install.sh'), ...args], process.env)
    : run('bash', [path.join(root, 'install.sh'), ...args], { ...process.env, ...env }));
  let r = await asUser(['--with-arr', '--with-recyclarr']);
  assert.equal(r.code, 0, r.out);
  const sudo = sb.read('sudo');
  assert.match(sudo, /SONARR_PKG=sonarr /);
  assert.match(sudo, /RADARR_PKG=my-radarr /);
  assert.match(sudo, /PROWLARR_PKG=prowlarr /);
  assert.match(sudo, /RECYCLARR_PKG=recyclarr-bin /, 'the defaults travel too');
  assert.match(sudo, /SEERR_PKG=seerr /, "Jellyseerr's package is seerr now");
  assert.match(sudo, /install\.sh --with-arr --with-recyclarr$/m);
  r = await asUser(['--with-nonsense']);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /Unknown option: --with-nonsense/);
  r = await run('bash', [path.join(root, 'install.sh'), '--help'], process.env);
  assert.match(r.out, /--with-arr/);
  assert.match(r.out, /RADARR_PKG/);
});

// setup.sh, one step, with answers typed from a file.
function setup(sb, step, answers, extra) {
  const tty = path.join(sb.dir, `answers-${Date.now()}-${Math.random()}`);
  fs.writeFileSync(tty, answers.map(a => `${a}\n`).join(''));
  const env = { ...process.env, PATH: `${sb.bin}:${process.env.PATH}`, HOME: sb.dir, STUB_LOG: sb.log, WAPA_TTY: tty, ...extra };
  delete env.SETUP_LOG;
  delete env.SUDO_USER;
  return run('bash', [path.join(root, 'setup.sh'), step], env);
}

test('setup.sh arr is skipped unless asked for', { skip: !shellOk }, async () => {
  const sb = sandbox();
  fs.writeFileSync(path.join(sb.dir, 'wapa-box.conf'), 'PORT=8080\nTR_URL=http://127.0.0.1:9091\n');
  const r = await setup(sb, 'arr', [''], { WAPA_CONF: path.join(sb.dir, 'wapa-box.conf'), STUB_UNITS: '' });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /AUTOMATION/);
  assert.match(r.out, /Set up Sonarr, Radarr, and Prowlarr\? \(Most people can skip this\) \(y\/n\).*\[n\]/);
  assert.doesNotMatch(sb.read('sudo'), /install\.sh/, 'nothing installed');
});

test('setup.sh arr asks to install them, with Recyclarr, through install.sh', { skip: !shellOk }, async () => {
  const sb = sandbox();
  fs.writeFileSync(path.join(sb.dir, 'wapa-box.conf'), 'PORT=8080\n');
  // An AUR helper is there, so nothing asks about one.
  fs.writeFileSync(path.join(sb.bin, 'paru'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  // Yes, and yes to Recyclarr. The stub sudo doesn't run the installer, so afterwards the apps
  // still aren't there (as when an AUR build fails): the step says so rather than waiting two
  // minutes for Sonarr's settings. ARR_WAIT is large here, so waiting would time the test out.
  const r = await setup(sb, 'arr', ['y', 'y'], { WAPA_CONF: path.join(sb.dir, 'wapa-box.conf'), STUB_UNITS: '', WAPA_SONARR_XML: '/nonexistent', WAPA_ARR_WAIT: '600' });
  assert.equal(r.code, 0, r.out);
  assert.match(sb.read('sudo'), /env WAPA_WIZARD=1 bash \S+install\.sh --with-arr --with-recyclarr/);
  assert.match(r.out, /Automation wasn't installed; run \.\/setup\.sh arr to try again/);
  assert.doesNotMatch(r.out, /hasn't written its settings/);
});

test('setup.sh arr connects Sonarr, Radarr, Prowlarr, Transmission, Recyclarr, and Jellyseerr, once', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const sonarr = await standIn('sonarr-key', {
    '/api/v3/system/status': { version: '4.0.20' },
    '/api/v3/rootfolder': [], '/api/v3/downloadclient': [],
    '/api/v3/downloadclient/schema': transmissionSchema('tvCategory'),
    '/api/v3/qualityprofile': [{ id: 1, name: 'Any' }, { id: 7, name: '[Anime] Remux-1080p' }, { id: 8, name: 'WEB-1080p' }],
  });
  const radarr = await standIn('radarr-key', {
    '/api/v3/system/status': { version: '7.0.3' },
    '/api/v3/rootfolder': [], '/api/v3/downloadclient': [],
    '/api/v3/downloadclient/schema': transmissionSchema('movieCategory'),
    '/api/v3/qualityprofile': [{ id: 1, name: 'Any' }, { id: 9, name: 'HD Bluray + WEB' }],
  });
  const prowlarr = await standIn('prowlarr-key', {
    '/api/v1/system/status': { version: '3.1.0' },
    '/api/v1/indexer': [], '/api/v1/applications': [],
    '/api/v1/appprofile': [{ id: 1, name: 'Standard' }],
    '/api/v1/indexer/schema': ['nyaasi', 'eztv', 'yts', 'thepiratebay', 'limetorrents', 'other'].map(indexerSchema),
    '/api/v1/applications/schema': [appSchema('Sonarr'), appSchema('Radarr'), appSchema('Lidarr')],
  });
  const seerr = await standIn('seerr-key', { '/api/v1/settings/sonarr': [], '/api/v1/settings/radarr': [] });
  try {
    const d = sb.dir;
    const media = name => { const p = path.join(d, 'media', name); fs.mkdirSync(p, { recursive: true }); return p; };
    const [anime, shows, movies] = [media('anime'), media('shows'), media('movies')];
    fs.writeFileSync(path.join(d, 'sonarr.xml'), configXml(sonarr.port, 'sonarr-key'));
    fs.writeFileSync(path.join(d, 'radarr.xml'), configXml(radarr.port, 'radarr-key'));
    fs.writeFileSync(path.join(d, 'prowlarr.xml'), configXml(prowlarr.port, 'prowlarr-key'));
    // Readable by everyone, as the AUR packages leave them.
    for (const app of ['sonarr', 'radarr', 'prowlarr']) fs.chmodSync(path.join(d, `${app}.xml`), 0o644);
    // Or readable by the media group (Transmission, Jellyseerr), as an older wapa-box left it.
    fs.chmodSync(path.join(d, 'prowlarr.xml'), 0o640);
    fs.writeFileSync(path.join(d, 'seerr.json'), JSON.stringify({ main: { apiKey: 'seerr-key' } }));
    // A Transmission elsewhere, with a password install.sh kept.
    fs.writeFileSync(path.join(d, 'tr.auth'), `Basic ${Buffer.from('alice:s3cr:et').toString('base64')}\n`);
    fs.writeFileSync(path.join(d, 'wapa-box.conf'),
      `PORT=8080\nSEERR_URL=http://127.0.0.1:${seerr.port}\nTR_URL=http://nas.lan:9091/transmission/rpc\nDOWNLOAD_DIR=/srv/downloads\n`);
    const env = {
      WAPA_CONF: path.join(d, 'wapa-box.conf'), WAPA_SONARR_XML: path.join(d, 'sonarr.xml'), WAPA_RADARR_XML: path.join(d, 'radarr.xml'),
      WAPA_PROWLARR_XML: path.join(d, 'prowlarr.xml'), WAPA_SEERR_SETTINGS: path.join(d, 'seerr.json'), WAPA_TR_SECRET: path.join(d, 'tr.auth'),
      WAPA_RECYCLARR_DIR: path.join(d, 'recyclarr'), STUB_UNITS: 'sonarr.service radarr.service prowlarr.service recyclarr.service',
      WAPA_MEDIA: path.join(d, 'media'),
    };
    // Enter three times: the usual folders for anime, shows, and movies exist, so they're offered.
    // Then tick YTS (3) besides Nyaa, and add.
    let r = await setup(sb, 'arr', ['', '', '', '3', ''], env);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Your anime folder, for Sonarr \(a full path; type none to skip\)/);

    // Each app now answers on this machine only, changed while it was stopped.
    for (const app of ['sonarr', 'radarr', 'prowlarr']) {
      assert.match(fs.readFileSync(path.join(d, `${app}.xml`), 'utf8'), /<BindAddress>127\.0\.0\.1<\/BindAddress>/);
      assert.match(sb.read('systemctl'), new RegExp(`stop ${app}\\.service\\nstart ${app}\\.service`));
      // And its API key is no longer readable by every account on the server.
      assert.equal(fs.statSync(path.join(d, `${app}.xml`)).mode & 0o777, 0o600);
    }
    assert.match(r.out, /Only the apps themselves can read their API keys now \(Sonarr Radarr Prowlarr/);

    const posts = (s, p) => s.calls.filter(c => c.method === 'POST' && c.path === p).map(c => c.body);
    assert.deepEqual(posts(sonarr, '/api/v3/rootfolder'), [{ path: anime }, { path: shows }]);
    assert.deepEqual(posts(radarr, '/api/v3/rootfolder'), [{ path: movies }]);

    // Transmission, with the saved address and sign-in, and a category of its own for each app.
    for (const [s, cat, value] of [[sonarr, 'tvCategory', 'tv'], [radarr, 'movieCategory', 'movies']]) {
      const [c] = posts(s, '/api/v3/downloadclient');
      assert.equal(c.implementation, 'Transmission');
      assert.equal(c.enable, true);
      const f = Object.fromEntries(c.fields.map(x => [x.name, x.value]));
      assert.deepEqual(f, { host: 'nas.lan', port: 9091, useSsl: false, urlBase: '/transmission/', username: 'alice', password: 's3cr:et', [cat]: value, addPaused: false });
    }

    // Prowlarr: Nyaa (with Sonarr compatibility) and the ticked YTS; nothing unticked.
    const idx = posts(prowlarr, '/api/v1/indexer');
    assert.deepEqual(idx.map(i => i.definitionName), ['nyaasi', 'yts']);
    assert.equal(idx[0].enable, true);
    assert.equal(idx[0].appProfileId, 1);
    assert.equal(idx[0].fields.find(x => x.name === 'sonarr_compatibility').value, true);
    assert.equal(idx[0].fields.find(x => x.name === 'definitionFile').value, 'nyaasi');
    const apps = posts(prowlarr, '/api/v1/applications');
    assert.deepEqual(apps.map(a => [a.implementation, a.syncLevel]), [['Sonarr', 'fullSync'], ['Radarr', 'fullSync']]);
    const sf = Object.fromEntries(apps[0].fields.map(x => [x.name, x.value]));
    assert.equal(sf.baseUrl, `http://127.0.0.1:${sonarr.port}`);
    assert.equal(sf.prowlarrUrl, `http://127.0.0.1:${prowlarr.port}`);
    assert.equal(sf.apiKey, 'sonarr-key');
    assert.equal(Object.fromEntries(apps[1].fields.map(x => [x.name, x.value])).apiKey, 'radarr-key');

    // Recyclarr: TRaSH's profiles for both, synced now and daily.
    const yml = fs.readFileSync(path.join(d, 'recyclarr', 'recyclarr.yml'), 'utf8');
    assert.match(yml, /api_key: sonarr-key/);
    assert.match(yml, /api_key: radarr-key/);
    assert.match(yml, /trash_id: 20e0fc959f1f1704bed501f23bdae76f/);
    assert.match(yml, /trash_id: d1d67249d3890e49bc12e275d989a7e9/);
    assert.match(sb.read('systemctl'), /start recyclarr\.service/);
    assert.match(sb.read('systemctl'), /enable --now recyclarr\.timer/);

    // Jellyseerr: tested first, then Sonarr with the anime profile and folder for anime, and Radarr.
    assert.equal(posts(seerr, '/api/v1/settings/sonarr/test').length, 1);
    const [js] = posts(seerr, '/api/v1/settings/sonarr');
    assert.equal(js.hostname, '127.0.0.1');
    assert.equal(js.port, sonarr.port);
    assert.equal(js.apiKey, 'sonarr-key');
    assert.equal(js.isDefault, true);
    assert.equal(js.is4k, false);
    assert.equal(js.enableSeasonFolders, true);
    assert.equal(js.seriesType, 'standard');
    assert.equal(js.animeSeriesType, 'anime');
    assert.deepEqual([js.activeAnimeProfileId, js.activeAnimeDirectory], [7, anime]);
    assert.deepEqual([js.activeProfileId, js.activeProfileName, js.activeDirectory], [8, 'WEB-1080p', shows]);
    const [jr] = posts(seerr, '/api/v1/settings/radarr');
    assert.deepEqual([jr.port, jr.apiKey, jr.isDefault, jr.minimumAvailability], [radarr.port, 'radarr-key', true, 'released']);
    assert.deepEqual([jr.activeProfileId, jr.activeProfileName, jr.activeDirectory], [9, 'HD Bluray + WEB', movies]);

    // No key on a command line: secrets went through files and the environment.
    assert.doesNotMatch(sb.read('sudo') + sb.read('systemctl'), /sonarr-key|s3cr:et/);

    // Again: everything is found, nothing is added twice, and no folder is asked for.
    const before = [sonarr, radarr, prowlarr, seerr].map(s => s.calls.filter(c => c.method === 'POST').length);
    // This time Transmission runs here: the tv and movies folders are made up front, before the
    // first download, so Sonarr and Radarr don't warn that they can't see them.
    const downloads = path.join(d, 'downloads');
    fs.mkdirSync(downloads);
    fs.writeFileSync(path.join(d, 'wapa-box.conf'),
      `PORT=8080\nSEERR_URL=http://127.0.0.1:${seerr.port}\nTR_URL=http://127.0.0.1:9091\nDOWNLOAD_DIR=${downloads}\n`);
    r = await setup(sb, 'arr', [''], env);
    assert.equal(r.code, 0, r.out);
    for (const cat of ['tv', 'movies']) {
      assert.equal(fs.statSync(path.join(downloads, cat)).mode & 0o7777, 0o2775, `${cat}: group-writable, setgid`);
      assert.match(r.out, new RegExp(`Made \\S+downloads/${cat} for (Sonarr|Radarr)'s downloads`));
    }
    assert.match(sb.read('sudo'), /^install -d -m 2775 -o transmission -g media -- \S+\/downloads\/tv$/m);
    const after =[sonarr, radarr, prowlarr, seerr].map(s => s.calls.filter(c => c.method === 'POST').length);
    assert.deepEqual(after, before);
    assert.match(r.out, /Prowlarr hands its indexers to Sonarr/);
    assert.match(r.out, /Jellyseerr sends requests to Radarr/);
    assert.doesNotMatch(r.out, /can read their API keys now/, 'already closed: nothing to say');
  } finally {
    for (const s of [sonarr, radarr, prowlarr, seerr]) s.server.close();
  }
});

test('setup.sh seerr syncs Jellyseerr with libraries added after its setup, and turns them on', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const libs = [{ id: 'm1', name: 'Movies', enabled: true }, { id: 'a 2', name: 'Anime', enabled: false }];
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      const p = decodeURIComponent(req.url.split('?')[0]);
      const send = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
      if (p === '/api/v1/status') return send(200, { version: '3.5.2' });
      if (p === '/api/v1/settings/public') return send(200, { initialized: true });
      calls.push({ method: req.method, path: p, body: body ? JSON.parse(body) : null });
      if (req.headers['x-api-key'] !== 'seerr-key') return send(401, {});
      if (req.method === 'POST' && p === '/api/v1/settings/jellyfin/library/sync') return send(200, libs);
      const m = /^\/api\/v1\/settings\/jellyfin\/library\/(.+)$/.exec(p);
      if (req.method === 'PUT' && m) {
        const lib = libs.find(l => l.id === m[1]);
        Object.assign(lib, JSON.parse(body));
        return send(200, lib);
      }
      send(404, {});
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const d = sb.dir;
    fs.writeFileSync(path.join(d, 'seerr.json'), JSON.stringify({ main: { apiKey: 'seerr-key' } }));
    fs.writeFileSync(path.join(d, 'wapa-box.conf'), `PORT=8080\nSEERR_URL=http://127.0.0.1:${server.address().port}\nTR_URL=http://127.0.0.1:9091\n`);
    const env = { WAPA_CONF: path.join(d, 'wapa-box.conf'), WAPA_SEERR_SETTINGS: path.join(d, 'seerr.json'), STUB_UNITS: '' };
    let r = await setup(sb, 'seerr', [], env);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Its setup is done/);
    assert.deepEqual(calls.map(c => `${c.method} ${c.path}`), ['POST /api/v1/settings/jellyfin/library/sync', 'PUT /api/v1/settings/jellyfin/library/a 2']);
    assert.deepEqual(calls[1].body, { enabled: true });
    assert.match(r.out, /Jellyseerr looks through these libraries now too: Anime/);
    assert.doesNotMatch(sb.read('sudo'), /seerr-key/, 'the key stays off command lines');

    // Again: synced, and nothing to turn on, so nothing to say.
    calls.length = 0;
    r = await setup(sb, 'seerr', [], env);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(calls.map(c => c.method), ['POST']);
    assert.doesNotMatch(r.out, /looks through these libraries/);
    // No Radarr or Sonarr here: nothing about adding Transmission to them. One set up by hand: the note.
    assert.doesNotMatch(r.out, /add Transmission/);
    r = await setup(sb, 'seerr', [], { ...env, STUB_UNITS: 'radarr.service' });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /In Radarr and Sonarr, add Transmission as the download client/);
  } finally {
    server.close();
  }
});

// sudo asked once, up front, and kept fresh in the background until setup.sh ends. The answer to the
// step's question arrives late (through a pipe), so the keepalive has time to run meanwhile.
test('setup.sh asks for sudo once, says which password, and stops its keepalive when it ends', { skip: !shellOk }, async () => {
  const sb = sandbox();
  // sudo -n fails until sudo -v has been answered once.
  fs.writeFileSync(path.join(sb.bin, 'sudo'), `#!/bin/bash
printf '%s\\n' "$*" >> "$STUB_LOG/sudo.log"
case $1 in
  -v) touch "$STUB_LOG/sudo-ok"; exit 0 ;;
  -n) [[ -e $STUB_LOG/sudo-ok ]] || exit 1; shift; exec "$@" ;;
esac
exec "$@"`, { mode: 0o755 });
  fs.writeFileSync(path.join(sb.dir, 'wapa-box.conf'), 'PORT=8080\n');
  const fifo = path.join(sb.dir, 'answers');
  execFileSync('mkfifo', [fifo]);
  const writer = spawn('bash', ['-c', 'exec 3>"$1"; sleep 1; printf "\\n" >&3', '_', fifo]);
  const written = new Promise(resolve => writer.on('close', resolve));
  const env = { ...process.env, PATH: `${sb.bin}:${process.env.PATH}`, HOME: sb.dir, STUB_LOG: sb.log, WAPA_TTY: fifo,
    WAPA_CONF: path.join(sb.dir, 'wapa-box.conf'), STUB_UNITS: '', WAPA_SUDO_EVERY: '0.1' };
  delete env.SETUP_LOG;
  delete env.SUDO_USER;
  const r = await run('bash', [path.join(root, 'setup.sh'), 'arr'], env);
  await written;
  assert.equal(r.code, 0, r.out);
  if (process.getuid() === 0) return; // root has no need for sudo
  assert.equal(r.out.match(/sudo asks for your own password/g).length, 1, r.out);
  assert.match(r.out, /the one \S+ signs in to Linux with,\s+not a GitHub or Jellyfin password/);
  const log = () => sb.read('sudo').split('\n');
  assert.equal(log().filter(l => l === '-v').length, 1, 'one password question');
  const kept = log().filter(l => l === '-n true').length;
  assert.ok(kept >= 4, `kept fresh while the question waited (${kept} times)`);
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(log().filter(l => l === '-n true').length, kept, 'nothing runs after setup.sh ended');
});

// install.sh's AUR builds: no package compression, and the build in RAM only when /tmp is a tmpfs
// with room for it, in both its free space and the memory available.
test('install.sh builds AUR packages uncompressed, in RAM when /tmp is a big enough tmpfs', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const src = fs.readFileSync(path.join(root, 'install.sh'), 'utf8');
  const fn = /^aur_build_env\(\) \{\n[\s\S]*?\n\}$/m.exec(src);
  assert.ok(fn, 'install.sh has aur_build_env');
  assert.match(src, /sudo -u "\$aur_user" env "\$\{aur_env\[@\]\}" "\$aur_helper" -S /, 'the helper gets the settings');
  assert.match(src, /if \[\[ -n \$aur_ram \]\]; then rm -rf -- "\$aur_ram"; fi/, 'the RAM folder goes afterwards');
  const tmp = path.join(sb.dir, 'tmp');
  fs.mkdirSync(tmp);
  const meminfo = path.join(sb.dir, 'meminfo');
  fs.writeFileSync(path.join(sb.bin, 'findmnt'), '#!/bin/bash\necho "$STUB_FS"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(sb.bin, 'df'), '#!/bin/bash\nprintf "  Avail\\n%s\\n" "$STUB_FREE"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(sb.bin, 'chown'), '#!/bin/bash\nprintf "%s\\n" "$*" >> "$STUB_LOG/chown.log"\n', { mode: 0o755 });
  const script = path.join(sb.dir, 'aur.sh');
  fs.writeFileSync(script, ['set -euo pipefail', 'aur_user=alex aur_env=() aur_ram=',
    fn[0].replaceAll('/tmp', tmp).replaceAll('/proc/meminfo', meminfo),
    'aur_build_env', 'printf "%s\\n" "${aur_env[@]}"'].join('\n'));
  const GB = 1024 * 1024; // in kB
  const go = async (fs_, free, mem, extra = {}) => {
    fs.writeFileSync(meminfo, `MemTotal:       16000000 kB\nMemAvailable:   ${mem} kB\n`);
    const r = await run('bash', [script], { ...process.env, PATH: `${sb.bin}:${process.env.PATH}`, STUB_LOG: sb.log, STUB_FS: fs_, STUB_FREE: String(free), ...extra });
    assert.equal(r.code, 0, r.out);
    return r.out.trim().split('\n');
  };
  let out = await go('tmpfs', 7 * GB, 12 * GB);
  assert.equal(out[0], 'PKGEXT=.pkg.tar');
  assert.match(out[1], new RegExp(`^BUILDDIR=${tmp}/wapa-aur\\.\\w+$`));
  assert.ok(fs.statSync(out[1].slice('BUILDDIR='.length)).isDirectory());
  assert.match(sb.read('chown'), /^alex \S+\/wapa-aur\.\w+$/m, 'the build folder belongs to the user who builds');
  assert.deepEqual(await go('ext4', 70 * GB, 12 * GB), ['PKGEXT=.pkg.tar'], '/tmp on disk: the default build folder');
  assert.deepEqual(await go('tmpfs', 2 * GB, 12 * GB), ['PKGEXT=.pkg.tar'], 'too little room in /tmp');
  assert.deepEqual(await go('tmpfs', 7 * GB, 3 * GB), ['PKGEXT=.pkg.tar'], 'too little memory free');
  out = await go('tmpfs', 3 * GB, 12 * GB, { AUR_RAM_MB: '2048' });
  assert.equal(out.length, 2, 'AUR_RAM_MB sets how much is enough');
});

// ---------- A fresh Arch: the AUR helper, and Jellyseerr's new package name ----------

// pacman as on a machine with nothing from the AUR yet: -Q knows nothing, -T says everything is
// missing, and -U of a paru package puts a stand-in paru (which logs as usual) next to the stubs.
function freshPacman(sb) {
  fs.writeFileSync(path.join(sb.bin, 'pacman'), `#!/bin/bash
printf '%s\\n' "$*" >> "$STUB_LOG/pacman.log"
case $1 in
  -Q) exit 1 ;;
  -T) shift; printf '%s\\n' "$@"; exit 127 ;;
  -U) for a in "$@"; do if [[ $a == */paru-bin-* ]]; then
        printf '#!/bin/bash\\nprintf "%%s\\\\n" "$*" >> "$STUB_LOG/paru.log"\\n' > "${sb.bin}/paru"; chmod 755 "${sb.bin}/paru"; fi; done ;;
esac
exit 0
`, { mode: 0o755 });
}

const asRoot = process.getuid && process.getuid() === 0;

test('install.sh builds paru first when an AUR package is wanted and there is no AUR helper', { skip: (!shellOk || !asRoot) && 'needs root' }, async () => {
  const sb = sandbox();
  freshPacman(sb);
  // git and makepkg stand in for the AUR and the build; both have to run as the user, not root.
  fs.writeFileSync(path.join(sb.bin, 'git'), `#!/bin/bash
printf '%s %s\\n' "$(id -un)" "$*" >> "$STUB_LOG/git.log"
mkdir -p "\${@: -1}"`, { mode: 0o755 });
  fs.writeFileSync(path.join(sb.bin, 'makepkg'), `#!/bin/bash
printf '%s %s\\n' "$(id -un)" "$*" >> "$STUB_LOG/makepkg.log"
touch paru-bin-2.2.1-1-x86_64.pkg.tar.zst`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${sb.bin}:/usr/bin:/bin:/usr/sbin:/sbin`, STUB_LOG: sb.log, STUB_UNITS: '' };

  // As root without sudo: the AUR can't build, and it says how to run it instead.
  delete env.SUDO_USER;
  let r = await run('bash', [path.join(root, 'install.sh'), '--with-seerr'], env);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /seerr come\(s\) from the AUR, which can't build as root\. Run this with sudo from your own user/);
  assert.doesNotMatch(sb.read('pacman'), /-Syu/, 'it stops before installing anything');

  // With sudo from a user: base-devel and git from the repos, then paru-bin built as that user and
  // installed, then seerr through paru. (No seerr.service here, so it stops there.)
  r = await run('bash', [path.join(root, 'install.sh'), '--with-seerr'], { ...env, SUDO_USER: 'nobody' });
  assert.notEqual(r.code, 0);
  assert.match(r.out, /No AUR helper \(paru or yay\) yet\. Adding paru from the AUR first, built as nobody/);
  assert.match(sb.read('pacman'), /^-Syu --needed .*\bbase-devel git\b/m);
  assert.match(sb.read('git'), /^nobody clone -q --depth 1 https:\/\/aur\.archlinux\.org\/paru-bin\.git /m);
  assert.match(sb.read('makepkg'), /^nobody --noconfirm/m);
  assert.match(sb.read('pacman'), /^-U --needed --noconfirm \S+\/paru-bin-2\.2\.1-1-x86_64\.pkg\.tar\.zst$/m);
  assert.match(sb.read('paru'), /^-S --needed --noconfirm --skipreview seerr$/m);
  assert.match(r.out, /seerr is installed but has no seerr\.service/);
});

test('install.sh keeps an old jellyseerr package rather than building seerr', { skip: (!shellOk || !asRoot) && 'needs root' }, async () => {
  const sb = sandbox();
  // jellyseerr is installed (and nothing else from the AUR), with its own service.
  fs.writeFileSync(path.join(sb.bin, 'pacman'), `#!/bin/bash
printf '%s\\n' "$*" >> "$STUB_LOG/pacman.log"
case $1 in
  -Q) [[ $2 == jellyseerr ]] && { echo 'jellyseerr 2.7.3-1'; exit 0; }; exit 1 ;;
  -T) exit 0 ;;
esac
exit 0
`, { mode: 0o755 });
  // nginx -V without auth_request stops it right after the AUR part, before anything is written.
  fs.writeFileSync(path.join(sb.bin, 'nginx'), '#!/bin/bash\necho "nginx version: stub" >&2\n', { mode: 0o755 });
  const env = { ...process.env, PATH: `${sb.bin}:/usr/bin:/bin:/usr/sbin:/sbin`, STUB_LOG: sb.log, STUB_UNITS: 'jellyseerr.service', SUDO_USER: 'nobody' };
  const r = await run('bash', [path.join(root, 'install.sh'), '--with-seerr'], env);
  assert.match(r.out, /jellyseerr is already installed/);
  assert.doesNotMatch(r.out, /Adding paru|from the AUR as/, 'nothing to build');
  assert.match(r.out, /no auth_request module/);
});

test('install.sh carries on without Jellyseerr when its AUR build fails', { skip: (!shellOk || !asRoot) && 'needs root' }, async () => {
  const sb = sandbox();
  freshPacman(sb);
  // paru is there, but the build fails (a download that's down, say).
  fs.writeFileSync(path.join(sb.bin, 'paru'), '#!/bin/bash\nprintf "%s\\n" "$*" >> "$STUB_LOG/paru.log"\necho "error: packages failed to build: seerr-3.5.2-1" >&2\nexit 1\n', { mode: 0o755 });
  // nginx -V without auth_request stops it once the AUR part is behind it, before anything is written.
  fs.writeFileSync(path.join(sb.bin, 'nginx'), '#!/bin/bash\necho "nginx version: stub" >&2\n', { mode: 0o755 });
  const env = { ...process.env, PATH: `${sb.bin}:/usr/bin:/bin:/usr/sbin:/sbin`, STUB_LOG: sb.log, STUB_UNITS: '', SUDO_USER: 'nobody' };
  const r = await run('bash', [path.join(root, 'install.sh'), '--with-seerr'], env);
  assert.match(sb.read('paru'), /^-S --needed --noconfirm --skipreview seerr$/m);
  assert.match(r.out, /Couldn't install seerr from the AUR \(the reason is above\)\. Carrying on without it/);
  assert.match(r.out, /Requests are off until Jellyseerr is installed/);
  assert.doesNotMatch(r.out, /has no seerr\.service/);
  assert.match(r.out, /no auth_request module/, 'the rest of the install went on');
});

// install.sh remembers --with-shoko, --with-arr, and --with-recyclarr in WAPA_CONF, and on a machine
// from before that, works them out from what's installed. Something listening on its port stops it
// right after it has decided, before anything is installed or written.
test('install.sh reuses saved options, works them out from what is installed, and takes --without-*', { skip: (!shellOk || !asRoot) && 'needs root' }, async () => {
  const sb = sandbox();
  // pacman -Q knows the packages in STUB_PKGS.
  fs.writeFileSync(path.join(sb.bin, 'pacman'), `#!/bin/bash
printf '%s\\n' "$*" >> "$STUB_LOG/pacman.log"
case $1 in
  -Q) shift; for p in "$@"; do [[ " \${STUB_PKGS:-} " == *" $p "* ]] || exit 1; done; exit 0 ;;
esac
exit 0
`, { mode: 0o755 });
  fs.writeFileSync(path.join(sb.bin, 'ss'), '#!/bin/bash\necho \'LISTEN 0 4096 0.0.0.0:8080 0.0.0.0:* users:(("python",pid=1,fd=3))\'\n', { mode: 0o755 });
  const conf = path.join(sb.dir, 'wapa-box.conf');
  const arr = 'sonarr.service radarr.service prowlarr.service';
  const pkgs = 'sonarr-bin radarr-bin prowlarr-bin';
  const go = (args, extra) => run('bash', [path.join(root, 'install.sh'), ...args],
    { ...process.env, PATH: `${sb.bin}:/usr/bin:/bin:/usr/sbin:/sbin`, STUB_LOG: sb.log, WAPA_CONF: conf, STUB_UNITS: '', STUB_PKGS: '', ...extra });

  // Set up before options were saved: Sonarr, Radarr, and Prowlarr are installed, so they're kept.
  let r = await go([], { STUB_UNITS: arr, STUB_PKGS: pkgs });
  assert.match(r.out, /Shoko Server: no \(not installed\); Automation: yes \(found installed\); Recyclarr: no \(not installed\)/);
  assert.match(r.out, /sonarr-bin is already installed/, 'automation is looked after');
  assert.match(r.out, /Port 8080 is already in use/);

  // Saved: a run without options does as saved, whatever is installed.
  fs.writeFileSync(conf, 'PORT=8080\nWITH_SHOKO=no\nWITH_ARR=yes\nWITH_RECYCLARR=no\n');
  r = await go([], { STUB_UNITS: arr, STUB_PKGS: `${pkgs} recyclarr-bin` });
  assert.match(r.out, /Shoko Server: no \(saved\); Automation: yes \(saved\); Recyclarr: no \(saved\)/);
  assert.match(r.out, /prowlarr-bin is already installed/);
  assert.doesNotMatch(r.out, /recyclarr-bin is already installed/);

  // Saved, but removed since: left off rather than built again (as root, the AUR couldn't).
  r = await go([], {});
  assert.match(r.out, /Automation: no \(saved, but not installed any more; --with-arr installs it again\)/);
  assert.doesNotMatch(r.out, /can't build as root/);

  // --without-shoko turns it off over what's saved; --with-recyclarr turns that on.
  fs.writeFileSync(conf, 'PORT=8080\nWITH_SHOKO=yes\nWITH_ARR=no\nWITH_RECYCLARR=no\n');
  r = await go(['--without-shoko', '--with-recyclarr'], { STUB_PKGS: 'recyclarr-bin' });
  assert.match(r.out, /Shoko Server: no \(--without-shoko\); Automation: no \(saved\); Recyclarr: yes \(--with-recyclarr\)/);
  assert.match(r.out, /recyclarr-bin is already installed/);
});

test('install.sh saves the options it decided, and shares downloads with the media group', () => {
  const src = fs.readFileSync(path.join(root, 'install.sh'), 'utf8');
  const conf = src.match(/^cat > "\$CONF" <<EOF\n([\s\S]*?)^EOF$/m)[1];
  for (const k of ['WITH_SHOKO', 'WITH_ARR', 'WITH_RECYCLARR']) assert.match(conf, new RegExp(`^${k}=\\$${k}$`, 'm'));
  // --without-* switches the services off, and an AUR build that failed is saved as off.
  assert.match(src, /--without-shoko\) shoko_opt=no ;;/);
  assert.match(src, /with_arr=false WITH_ARR=no/);
  // Transmission, Sonarr, and Radarr: the media group, and files it may change.
  assert.match(src, /getent group media >\/dev\/null \|\| groupadd --system media/);
  assert.match(src, /SupplementaryGroups=media\\nUMask=0002/);
  assert.match(src, /install -d -m 2775 -o transmission -g media -- "\$DOWNLOAD_DIR"/);
  assert.match(src, /setfacl -m g:media:rwX -m d:g:media:rwX -- "\$DOWNLOAD_DIR"/);
  assert.match(src, /\.umask = \(if \(\.umask \| type\) == "string" then "002" else 2 end\)/);
});

// setup.sh as a normal user, as it's meant to run (the AUR can't build as root).
function setupAsUser(sb, step, answers, extra) {
  if (!asRoot) return setup(sb, step, answers, extra);
  const cache = path.join(sb.dir, 'cache');
  fs.mkdirSync(cache, { recursive: true, mode: 0o777 });
  fs.chmodSync(cache, 0o777);
  const tty = path.join(sb.dir, `answers-${Date.now()}-${Math.random()}`);
  fs.writeFileSync(tty, answers.map(a => `${a}\n`).join(''), { mode: 0o644 });
  const env = { PATH: `${sb.bin}:${process.env.PATH}`, HOME: sb.dir, XDG_CACHE_HOME: cache, STUB_LOG: sb.log, WAPA_TTY: tty, ...extra };
  return run('runuser', ['-u', 'nobody', '--', 'env', ...Object.entries(env).map(([k, v]) => `${k}=${v}`), 'bash', path.join(root, 'setup.sh'), step], process.env);
}

test('setup.sh install offers to add paru for Jellyseerr when there is no AUR helper', { skip: !shellOk }, async () => {
  const sb = sandbox();
  freshPacman(sb);
  const conf = path.join(sb.dir, 'wapa-box.conf');
  fs.writeFileSync(conf, 'PORT=8080\n');
  // Port, Jellyseerr here, no paru, no Shoko, no downloads, no Samba, no Minecraft.
  let r = await setupAsUser(sb, 'install', ['', '1', 'n', 'n', '3', 'n', 'n'], { WAPA_CONF: conf });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Jellyseerr comes from the AUR .* there isn't one yet/);
  assert.match(r.out, /Add paru\? \(y\/n\).*\[y\]/);
  let sudo = sb.read('sudo');
  assert.doesNotMatch(sudo, /--with-seerr/);
  assert.match(sudo, /env WAPA_WIZARD=1 SEERR_URL= /);
  // Yes: install.sh gets --with-seerr, and adds paru itself.
  r = await setupAsUser(sb, 'install', ['', '1', 'y', 'n', '3', 'n', 'n'], { WAPA_CONF: conf });
  assert.equal(r.code, 0, r.out);
  sudo = sb.read('sudo').trim().split('\n').pop();
  assert.match(sudo, /SEERR_URL=http:\/\/127\.0\.0\.1:5055 .*install\.sh --with-seerr$/);
});

// A stand-in for Jellyfin: sign-in, Quick Connect, the network settings, and the plugin list.
function jellyfinStandIn(net, plugins) {
  const st = { net, plugins, posts: [] };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      const p = req.url.split('?')[0];
      const send = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
      if (p === '/System/Info/Public') return send(200, { Version: '10.11.0', StartupWizardCompleted: true });
      if (p === '/Users/AuthenticateByName') return send(200, { AccessToken: 'jf-token', User: { Policy: { IsAdministrator: true } } });
      if (!/Token="jf-token"/.test(req.headers.authorization || '')) return send(401, {});
      if (p === '/QuickConnect/Enabled') return send(200, true);
      if (p === '/Plugins') return send(200, st.plugins);
      if (p === '/System/Configuration/network' && req.method === 'GET') return send(200, st.net);
      if (p === '/System/Configuration/network' && req.method === 'POST') { st.net = JSON.parse(body); st.posts.push(st.net); return send(204, {}); }
      send(404, {});
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ ...st, st, server, url: `http://127.0.0.1:${server.address().port}` })));
}

test('setup.sh security locks Jellyfin down by default: port, auto-discovery, remote access; warns about DLNA', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const jf = await jellyfinStandIn({ LocalNetworkAddresses: [], AutoDiscovery: true, EnableRemoteAccess: true, InternalHttpPort: 8096 },
    [{ Name: 'DLNA', Id: 'x', Version: '10.11.0' }]);
  try {
    const conf = path.join(sb.dir, 'wapa-box.conf');
    fs.writeFileSync(conf, 'PORT=8080\n');
    const env = { WAPA_CONF: conf, WAPA_JF: jf.url, STUB_UNITS: 'wapa-box-auth.service', WAPA_AUTH_STATE: path.join(sb.dir, 'auth'), WAPA_JF_BIND: path.join(sb.dir, 'bind.json') };
    // Sign in, then Enter for every question: the answers offered.
    let r = await setup(sb, 'security', ['admin', 'pw', '', ''], env);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Turn both off\? \(y\/n\).*\[y\]/);
    assert.match(r.out, /Close Jellyfin's port 8096 to the network\? \(y\/n\).*\[y\]/);
    assert.match(r.out, /DLNA plugin is installed/);
    assert.equal(jf.st.posts.length, 1, 'one save, one restart');
    assert.deepEqual(jf.st.net, { LocalNetworkAddresses: ['127.0.0.1'], AutoDiscovery: false, EnableRemoteAccess: false, InternalHttpPort: 8096 });
    assert.equal(sb.read('systemctl').match(/restart jellyfin\.service/g).length, 1);
    assert.match(r.out, /Jellyfin only answers on this machine now/);

    // Again: all done; keeping it closed changes nothing.
    jf.st.plugins = [];
    r = await setup(sb, 'security', ['admin', 'pw', ''], env);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /doesn't announce itself on the network/);
    assert.match(r.out, /No DLNA plugin/);
    assert.match(r.out, /Keep it closed\? \(y\/n\).*\[y\]/);
    assert.equal(jf.st.posts.length, 1);
  } finally {
    jf.server.close();
  }
});

test('setup.sh security can keep the port open and still turn off auto-discovery and remote access', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const jf = await jellyfinStandIn({ LocalNetworkAddresses: [], AutoDiscovery: true, EnableRemoteAccess: true }, []);
  try {
    const conf = path.join(sb.dir, 'wapa-box.conf');
    fs.writeFileSync(conf, 'PORT=8080\nSEERR_URL=http://nas.lan:5055\n');
    const env = { WAPA_CONF: conf, WAPA_JF: jf.url, STUB_UNITS: 'wapa-box-auth.service', WAPA_AUTH_STATE: path.join(sb.dir, 'auth'), WAPA_JF_BIND: path.join(sb.dir, 'bind.json') };
    const r = await setup(sb, 'security', ['admin', 'pw', 'y', 'n'], env);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Your Jellyseerr at http:\/\/nas\.lan:5055 reaches Jellyfin through that port/);
    assert.match(r.out, /other Jellyfin apps \(on phones and TVs, Kodi, and so on\) stop working/);
    assert.match(r.out, /Left open\./);
    assert.deepEqual(jf.st.posts, [{ LocalNetworkAddresses: [], AutoDiscovery: false, EnableRemoteAccess: false }]);
  } finally {
    jf.server.close();
  }
});

test('setup.sh security applies a closed port again when Jellyfin still listens on the network', { skip: !shellOk }, async () => {
  const sb = sandbox();
  // Saved as closed, but still listening everywhere (it didn't restart, or didn't take it).
  const jf = await jellyfinStandIn({ LocalNetworkAddresses: ['127.0.0.1'], AutoDiscovery: false, EnableRemoteAccess: false }, []);
  fs.writeFileSync(path.join(sb.bin, 'ss'), "#!/bin/bash\necho 'LISTEN 0 512 *:8096 *:*'\n", { mode: 0o755 });
  try {
    const conf = path.join(sb.dir, 'wapa-box.conf');
    fs.writeFileSync(conf, 'PORT=8080\n');
    const bind = path.join(sb.dir, 'bind.json');
    fs.writeFileSync(bind, '["192.168.1.5"]');
    const env = { WAPA_CONF: conf, WAPA_JF: jf.url, STUB_UNITS: 'wapa-box-auth.service', WAPA_AUTH_STATE: path.join(sb.dir, 'auth'), WAPA_JF_BIND: bind };
    const r = await setup(sb, 'security', ['admin', 'pw'], env);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /set to answer on this machine only, but it still answers on \*:8096/);
    assert.doesNotMatch(r.out, /only answers on this machine, so every sign-in/);
    assert.equal(jf.st.posts.length, 1, 'saved again, with a restart');
    assert.equal(sb.read('systemctl').match(/restart jellyfin\.service/g).length, 1);
    assert.match(r.out, /still answers on \*:8096\. Check Dashboard/);
    assert.equal(fs.readFileSync(bind, 'utf8'), '["192.168.1.5"]', 'the addresses from before are kept');
  } finally {
    jf.server.close();
  }
});

test('setup.sh headless leaves the system disk alone (btrfs subvolumes) and covers transmission-daemon', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const fstab = path.join(sb.dir, 'fstab');
  fs.writeFileSync(fstab, [
    '# archinstall, btrfs with its default subvolumes',
    'UUID=aaaa  /                      btrfs  rw,relatime,subvol=/@           0 0',
    'UUID=aaaa  /home                  btrfs  rw,relatime,subvol=/@home       0 0',
    'UUID=aaaa  /var/log               btrfs  rw,relatime,subvol=/@log        0 0',
    'UUID=aaaa  /var/cache/pacman/pkg  btrfs  rw,relatime,subvol=/@pkg        0 0',
    'UUID=aaaa  /.snapshots            btrfs  rw,relatime,subvol=/@.snapshots 0 0',
    'UUID=bbbb  /boot                  vfat   rw,relatime                     0 2',
    'UUID=cccc  /mnt/media             ext4   rw,relatime                     0 2',
    ''].join('\n'));
  const etc = path.join(sb.dir, 'systemd');
  fs.writeFileSync(path.join(sb.bin, 'hostnamectl'), '#!/bin/bash\necho box\n', { mode: 0o755 });
  // The units don't restart by themselves yet (Restart=no), as Arch ships them.
  fs.writeFileSync(path.join(sb.bin, 'systemctl'), `#!/bin/bash
printf '%s\\n' "$*" >> "$STUB_LOG/systemctl.log"
if [[ $1 == cat ]]; then for u in \${STUB_UNITS:-}; do [[ $u == "$2" ]] && exit 0; done; exit 1; fi
if [[ $1 == show ]]; then echo no; fi
exit 0`, { mode: 0o755 });
  fs.writeFileSync(path.join(sb.dir, 'wapa-box.conf'), 'PORT=8080\n');
  // No to never sleeping; yes to nofail and to restarting crashed services; no to the rest.
  const r = await setup(sb, 'headless', ['n', 'y', 'y', 'n', 'n', 'n', 'n'], {
    WAPA_CONF: path.join(sb.dir, 'wapa-box.conf'), WAPA_FSTAB: fstab, WAPA_SYSTEMD_ETC: etc,
    STUB_UNITS: 'jellyfin.service nginx.service transmission-daemon.service',
  });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /If \/mnt\/media isn't there at boot/);
  assert.doesNotMatch(r.out, /var\/log|snapshots|pacman\/pkg/);
  const after = fs.readFileSync(fstab, 'utf8');
  assert.match(after, /\/mnt\/media\s+ext4\s+rw,relatime,nofail,x-systemd\.device-timeout=10s/);
  assert.equal(after.match(/nofail/g).length, 1, 'only the data drive changed');
  const drives = fs.readFileSync(path.join(etc, 'system/transmission-daemon.service.d/wapa-box-drives.conf'), 'utf8');
  assert.match(drives, /^Wants=mnt-media\.mount$/m);
  assert.ok(fs.existsSync(path.join(etc, 'system/transmission-daemon.service.d/wapa-box-restart.conf')));
});

test('install.sh: the sign-in service may ask the name servers, sockets survive a burst, downloads stay tidy-able', () => {
  const src = fs.readFileSync(path.join(root, 'install.sh'), 'utf8');
  assert.match(src, /^IPAddressAllow=localhost\$auth_dns$/m);
  assert.equal(src.match(/^Accept=yes\nMaxConnections=\d+\n(?:#.*\n)*TriggerLimitIntervalSec=0$/gm).length, 5, 'access, trigger, tr-filter, saves, and airing sockets');
  assert.match(src, /setfacl -m u:jellyfin:rX -m d:u:jellyfin:rX -- "\$DOWNLOAD_DIR" "\$DOWNLOAD_DIR\/\.incomplete"/);
  assert.match(src, /setfacl -m "u:\$SUDO_USER:rwX" -m "d:u:\$SUDO_USER:rwX" -- "\$DOWNLOAD_DIR" "\$DOWNLOAD_DIR\/\.incomplete"/);
});

test('install.sh installs the request watchdog with a 30-minute timer, runs it with Jellyseerr here, and removes it', () => {
  const src = fs.readFileSync(path.join(root, 'install.sh'), 'utf8');
  assert.match(src, /^install -D -m 755 -- "\$SRC\/reqwatch\.sh" \/usr\/lib\/wapa-box\/reqwatch$/m);
  const unit = /cat > \/etc\/systemd\/system\/wapa-box-reqwatch\.service <<EOF\n([\s\S]*?)\nEOF\n/.exec(src);
  assert.ok(unit, 'the service is written');
  assert.match(unit[1], /^Type=oneshot$/m);
  assert.match(unit[1], /^Nice=10$/m);
  assert.match(unit[1], /^ExecStart=\/usr\/lib\/wapa-box\/reqwatch$/m);
  const timer = /cat > \/etc\/systemd\/system\/wapa-box-reqwatch\.timer <<EOF\n([\s\S]*?)\nEOF\n/.exec(src);
  assert.ok(timer, 'the timer is written');
  assert.match(timer[1], /^OnBootSec=10min$/m);
  assert.match(timer[1], /^OnUnitInactiveSec=30min$/m);
  assert.match(timer[1], /^WantedBy=timers\.target$/m);
  // Switched on only with a local Jellyseerr's settings and Sonarr or Radarr; off otherwise.
  assert.match(src, /if \[\[ -n \$SEERR_URL \]\] && \{ \[\[ -e \/var\/lib\/seerr\/settings\.json \]\] \|\| \[\[ -e \/var\/lib\/jellyseerr\/settings\.json \]\]; \} &&\n.*sonarr\.service.*radarr\.service.*\n  services\+=\(wapa-box-reqwatch\.timer\)\nelse\n  systemctl disable --now wapa-box-reqwatch\.timer/);
  // And gone on uninstall.
  assert.match(src, /^  systemctl disable --now wapa-box-reqwatch\.timer 2>\/dev\/null \|\| true\n  rm -f -- \/etc\/systemd\/system\/wapa-box-reqwatch\.service \/etc\/systemd\/system\/wapa-box-reqwatch\.timer \/usr\/lib\/wapa-box\/reqwatch/m);
});

// New Jellyfins (10.11 and later) switch legacy authorization off, which wapa-box's browser app needs.
test('setup.sh jellyfin turns on legacy authorization as a safety net; check only mentions it off', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const st = { cfg: { ServerName: 'box', EnableLegacyAuthorization: false, QuickConnectAvailable: true }, posts: 0, keys: [] };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      const p = req.url.split('?')[0];
      const send = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(data === undefined ? '' : JSON.stringify(data)); };
      if (p === '/System/Info/Public') return send(200, { Version: '12.4.0', StartupWizardCompleted: true });
      if (p === '/Users/AuthenticateByName') return send(200, { AccessToken: 'jf-token', User: { Policy: { IsAdministrator: true } } });
      if (!/Token="jf-token"/.test(req.headers.authorization || '')) return send(401, {});
      if (p === '/System/Configuration' && req.method === 'GET') return send(200, st.cfg);
      if (p === '/System/Configuration' && req.method === 'POST') { st.cfg = JSON.parse(body); st.posts++; return send(204); }
      if (p === '/Auth/Keys' && req.method === 'POST') { st.keys.push({ AppName: 'wapa-box-autoupdate', AccessToken: 'k'.repeat(32) }); return send(204); }
      if (p === '/Auth/Keys') return send(200, { Items: st.keys, TotalRecordCount: st.keys.length, StartIndex: 0 });
      if (p === '/Library/VirtualFolders') return send(200, []);
      send(404, {});
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}`;
    const conf = path.join(sb.dir, 'wapa-box.conf');
    fs.writeFileSync(conf, 'PORT=8080\n');
    const env = { WAPA_CONF: conf, WAPA_JF: url, WAPA_JF_KEY: path.join(sb.dir, 'jf.key'), STUB_UNITS: '' };
    let r = await setup(sb, 'jellyfin', ['admin', 'pw'], env);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Jellyfin 12\.4\.0 is running/);
    // The admin's name isn't guessed from the Linux user: no default is offered.
    assert.match(r.out, /Jellyfin admin username: /);
    assert.match(r.out, /Turned on Jellyfin's legacy authorization, as a safety net/);
    assert.equal(st.cfg.EnableLegacyAuthorization, true);
    assert.equal(st.cfg.ServerName, 'box', 'the other settings stay');
    // Again: already on, nothing saved.
    r = await setup(sb, 'jellyfin', ['admin', 'pw'], env);
    assert.match(r.out, /legacy authorization is on/);
    assert.equal(st.posts, 1);
    // Switched off later: the check only mentions it (wapa-box doesn't need it), offers nothing.
    // (Nothing answers on port 1: no to restarting nginx and to reinstalling, then sign in.)
    st.cfg.EnableLegacyAuthorization = false;
    fs.writeFileSync(path.join(sb.bin, 'nginx'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(conf, 'PORT=1\n');
    r = await setup(sb, 'check', ['n', 'n', 'y', 'admin', 'pw'], env);
    assert.match(r.out, /legacy authorization is off. That's fine/);
    assert.doesNotMatch(r.out, /Turn it on\?/);
    assert.equal(st.cfg.EnableLegacyAuthorization, false, 'left as it is');
    assert.equal(st.posts, 1);
  } finally {
    server.close();
  }
});

// ---------- What the first real install tripped over (TEST-NOTES.md) ----------

// A small web server for one test: handle(req, url, send) answers each request.
function serve(handle) {
  const server = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      const send = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(data === undefined ? '' : JSON.stringify(data)); };
      handle(req, new URL(req.url, 'http://x'), send);
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, url: `http://127.0.0.1:${server.address().port}` })));
}

test('setup.sh jellyfin: before the first-run setup there is no version, and it says so plainly', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const st = { done: false, admin: null };
  const jf = await serve((req, u, send) => {
    const p = u.pathname;
    if (p === '/System/Info/Public') return send(200, st.done ? { Version: '12.4.0', StartupWizardCompleted: true } : { StartupWizardCompleted: false });
    if (p === '/Startup/User' && req.method === 'GET') return send(200, {});
    if (p === '/Startup/Configuration' || p === '/Startup/User') return send(204);
    if (p === '/Startup/Complete') { st.done = true; return send(204); }
    if (p === '/Users/AuthenticateByName') return send(200, { AccessToken: 'jf-token', User: { Policy: { IsAdministrator: true } } });
    if (p === '/System/Configuration') return send(200, { EnableLegacyAuthorization: true });
    if (p === '/Auth/Keys' && req.method === 'POST') return send(204);
    if (p === '/Auth/Keys') return send(200, { Items: [{ AppName: 'wapa-box-autoupdate', AccessToken: 'k'.repeat(32) }] });
    send(404, {});
  });
  try {
    const conf = path.join(sb.dir, 'wapa-box.conf');
    fs.writeFileSync(conf, 'PORT=8080\n');
    // Set up here in the terminal: server name, admin name, the password twice, language, country.
    const r = await setup(sb, 'jellyfin', ['1', 'box', 'samjones', 'pw', 'pw', '', ''],
      { WAPA_CONF: conf, WAPA_JF: jf.url, WAPA_JF_KEY: path.join(sb.dir, 'jf.key'), STUB_UNITS: '' });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Jellyfin is running/);
    assert.doesNotMatch(r.out, /null/);
    assert.match(r.out, /Signed in to Jellyfin as samjones/);
  } finally {
    jf.server.close();
  }
});

test('setup.sh jellyfin waits while a just-installed Jellyfin still refuses its wizard (its first start)', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const st = { done: false, asked: 0 };
  const jf = await serve((req, u, send) => {
    const p = u.pathname;
    if (p === '/System/Info/Public') return send(200, st.done ? { Version: '12.4.0', StartupWizardCompleted: true } : { StartupWizardCompleted: false });
    // The first two asks come while Jellyfin is still setting up its database.
    if (p === '/Startup/User' && req.method === 'GET') return ++st.asked <= 2 ? send(503, {}) : send(200, {});
    if (p === '/Startup/Configuration' || p === '/Startup/User') return send(204);
    if (p === '/Startup/Complete') { st.done = true; return send(204); }
    if (p === '/Users/AuthenticateByName') return send(200, { AccessToken: 'jf-token', User: { Policy: { IsAdministrator: true } } });
    if (p === '/System/Configuration') return send(200, { EnableLegacyAuthorization: true });
    if (p === '/Auth/Keys' && req.method === 'POST') return send(204);
    if (p === '/Auth/Keys') return send(200, { Items: [{ AppName: 'wapa-box-autoupdate', AccessToken: 'k'.repeat(32) }] });
    send(404, {});
  });
  try {
    const conf = path.join(sb.dir, 'wapa-box.conf');
    fs.writeFileSync(conf, 'PORT=8080\n');
    const r = await setup(sb, 'jellyfin', ['1', 'box', 'samjones', 'pw', 'pw', '', ''],
      { WAPA_CONF: conf, WAPA_JF: jf.url, WAPA_JF_KEY: path.join(sb.dir, 'jf.key'), STUB_UNITS: '' });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Waiting for Jellyfin to finish starting/);
    assert.equal(st.asked, 3);
    assert.match(r.out, /Signed in to Jellyfin as samjones/);
    // Still refusing after the wait: it says what Jellyfin answered.
    st.done = false; st.asked = -1000;
    const r2 = await setup(sb, 'jellyfin', ['1', 'box', 'samjones', 'pw', 'pw', '', ''],
      { WAPA_CONF: conf, WAPA_JF: jf.url, WAPA_JF_KEY: path.join(sb.dir, 'jf.key'), STUB_UNITS: '', WAPA_JF_WAIT: '3' });
    assert.notEqual(r2.code, 0);
    assert.match(r2.out, /refused its first-run setup \(it answered 503\)/);
  } finally {
    jf.server.close();
  }
});

test('setup.sh libraries offers the usual folder, creates it, and says which libraries Automation still lacks', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const libs = [];
  const jf = await serve((req, u, send) => {
    const p = u.pathname;
    if (p === '/System/Info/Public') return send(200, { Version: '12.4.0', StartupWizardCompleted: true });
    if (p === '/Users/AuthenticateByName') return send(200, { AccessToken: 'jf-token', User: { Policy: { IsAdministrator: true } } });
    if (p === '/Library/VirtualFolders' && req.method === 'GET') return send(200, libs);
    if (p === '/Library/VirtualFolders') {
      libs.push({ Name: u.searchParams.get('name'), CollectionType: u.searchParams.get('collectionType'), Locations: [u.searchParams.get('paths')] });
      return send(204);
    }
    send(404, {});
  });
  try {
    const conf = path.join(sb.dir, 'wapa-box.conf');
    fs.writeFileSync(conf, 'PORT=8080\n');
    const media = path.join(sb.dir, 'media');
    const env = { WAPA_CONF: conf, WAPA_JF: jf.url, WAPA_MEDIA: media, STUB_UNITS: 'sonarr.service radarr.service' };
    // Sign in; add a library (Enter); Movies; its name, its folder, and creating it, all with
    // Enter; then nothing more to add.
    const r = await setup(sb, 'libraries', ['admin', 'pw', '', '1', '', '', '', '4'], env);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Folder, as a full path.*media\/movies/);
    assert.match(r.out, /media\/movies doesn't exist yet\. Create it\? \(y\/n\).*\[y\]/);
    assert.ok(fs.statSync(path.join(media, 'movies')).isDirectory(), 'the folder was made');
    assert.deepEqual(libs, [{ Name: 'Movies', CollectionType: 'movies', Locations: [path.join(media, 'movies')] }]);
    assert.match(r.out, /Jellyfin's libraries now:\n\s+Movies \(movies\): \S+media\/movies/);
    assert.match(r.out, /These libraries are missing: Shows Anime\./);
    assert.doesNotMatch(r.out, /missing: Movies/);
  } finally {
    jf.server.close();
  }
});

test('setup.sh shoko can be left for later while its first-run setup is not done', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const st = { state: 'Waiting' };
  const shoko = await serve((req, u, send) => (u.pathname === '/api/v3/Init/Status' ? send(200, { State: st.state }) : send(404, {})));
  try {
    const conf = path.join(sb.dir, 'wapa-box.conf');
    fs.writeFileSync(conf, 'PORT=8080\n');
    // Nothing answers as Jellyfin: saying no must end the step before it's needed.
    const env = { WAPA_CONF: conf, WAPA_SHOKO: shoko.url, WAPA_JF: 'http://127.0.0.1:1', STUB_UNITS: 'shoko-server.service' };
    const r = await setup(sb, 'shoko', ['n'], env);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Set up Shoko now\? \(No: skip it; \.\/setup\.sh shoko later\) \(y\/n\).*\[y\]/);
    assert.match(r.out, /Shoko is left for later/);
    assert.doesNotMatch(r.out, /first-run setup:|Jellyfin isn't answering/);
  } finally {
    shoko.server.close();
  }
});

test('setup.sh shoko keeps a show\'s seasons together: Shoko groups them, and the plugin makes a show of each group; again, nothing', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const sh = { settings: { AutoGroupSeries: false, AutoGroupSeriesUseScoreAlgorithm: false, AniDb: { Username: 'sam' } }, calls: [] };
  const shoko = await serve((req, u, send) => {
    if (u.pathname === '/api/v3/Init/Status') return send(200, { State: 'Started' });
    if (req.headers.apikey !== 'shoko-key') return send(401, {});
    sh.calls.push(`${req.method} ${u.pathname}`);
    if (u.pathname === '/api/v3/Settings' && req.method === 'GET') return send(200, sh.settings);
    // serve() drops the body; the only PATCH setup sends here is the grouping one.
    if (u.pathname === '/api/v3/Settings' && req.method === 'PATCH') { sh.settings.AutoGroupSeries = true; return send(200, {}); }
    if (u.pathname === '/api/v3/Action/RecreateAllGroups') return send(200, {});
    if (u.pathname === '/api/v3/ManagedFolder') return send(200, [{ ID: 1, Name: 'Anime', Path: '/srv/media/anime' }]);
    return send(404, {});
  });
  const st = { plugins: [plugin.AniList, plugin.Shoko], offered: offered(['AniList', 'Shoko']), libs: animeLibs(undefined),
    config: { Url: shoko.url, Username: 'sam', ApiKey: 'shoko-key', DefaultLibraryStructure: 'AniDB_Anime', Libraries: [], LibraryFolders: [] } };
  const jf = await animeJellyfin(st);
  try {
    const env = animeEnv(sb, jf, { WAPA_SHOKO: shoko.url, STUB_UNITS: 'shoko-server.service' });
    let r = await setup(sb, 'shoko', ['admin', 'pw'], env);
    assert.equal(sh.settings.AutoGroupSeries, true, r.out);
    assert.ok(sh.calls.some(c => c.endsWith('/api/v3/Action/RecreateAllGroups')), 'the groups were made again');
    assert.equal(st.config.DefaultLibraryStructure, 'Shoko_Groups');
    assert.equal(st.config.ApiKey, 'shoko-key');
    assert.match(r.out, /Shoko keeps a show's seasons together/);
    assert.ok(!r.out.includes('shoko-key'), "Shoko's key stays out of the output");

    // The plugin took the library over: Jellyfin now lists the plugin's own folder for it.
    st.libs[2].Locations = [`/var/lib/jellyfin/Shokofin/VFS/${ANIME_ID_DASHED}`];
    sh.calls.length = 0;
    const saves = jf.calls.filter(c => c.path === `/Plugins/${SHOKOFIN}/Configuration`).length;
    r = await setup(sb, 'shoko', ['admin', 'pw'], env);
    assert.deepEqual(sh.calls.filter(c => /Settings|Action/.test(c) && !c.startsWith('GET /api/v3/Settings')), [], "Shoko's grouping wasn't changed again");
    assert.equal(jf.calls.filter(c => c.path === `/Plugins/${SHOKOFIN}/Configuration`).length, saves, 'nor in the plugin');

    // A layout someone picked (TMDB's) is theirs.
    st.config.DefaultLibraryStructure = 'TMDB_SeriesAndMovies';
    r = await setup(sb, 'shoko', ['admin', 'pw'], env);
    assert.equal(st.config.DefaultLibraryStructure, 'TMDB_SeriesAndMovies', r.out);
  } finally {
    jf.server.close();
    shoko.server.close();
  }
});

// ---------- The anime library's metadata order, and Jellyfin's Shoko plugin (./setup.sh anime) ----------

const SHOKOFIN = '5216ccbf-d24a-4eb3-8a7e-7da4230b7052';
const ANILIST = '1bd22884-44be-40f3-ad95-fc4a7834ba2c';
const ANIME_ID = 'f137a2dd21bbc1b99aa5c0f6bf02a805';
const ANIME_ID_DASHED = 'f137a2dd-21bb-c1b9-9aa5-c0f6bf02a805';
const plugin = { AniList: { Name: 'AniList', Id: ANILIST.replace(/-/g, ''), Version: '12.0.0.0' }, Shoko: { Name: 'Shoko', Id: SHOKOFIN.replace(/-/g, ''), Version: '6.1.0.12' } };

// What Jellyfin offers an existing Shows library (/Libraries/AvailableOptions, trimmed), with the
// plugins named: AniList has no season details and no episode pictures; Shoko has everything.
// For an existing library, Jellyfin counts nearly everything on by default. Shows also get Jellyfin
// 12's similar-titles list, where only the local one is on by default.
function offered(plugins) {
  const list = (...names) => names.filter(n => !['AniList', 'Shoko'].includes(n) || plugins.includes(n))
    .map(Name => ({ Name, DefaultEnabled: Name !== 'The Open Movie Database' }));
  return { TypeOptions: [
    { Type: 'Series', MetadataFetchers: list('TheMovieDb', 'The Open Movie Database', 'AniList', 'Shoko'), ImageFetchers: list('TheMovieDb', 'AniList', 'Shoko'),
      SimilarItemProviders: [{ Name: 'Local', DefaultEnabled: true }, { Name: 'TheMovieDb', DefaultEnabled: false }] },
    { Type: 'Season', MetadataFetchers: list('TheMovieDb', 'Shoko'), ImageFetchers: list('TheMovieDb', 'AniList', 'Shoko') },
    { Type: 'Episode', MetadataFetchers: list('TheMovieDb', 'The Open Movie Database', 'AniList', 'Shoko'), ImageFetchers: list('TheMovieDb', 'Screen Grabber', 'Shoko') },
  ] };
}

// A films library with "anime" in its name, Shows, and the anime library with the given TypeOptions.
function animeLibs(typeOptions) {
  return [
    { Name: 'Anime films', CollectionType: 'movies', ItemId: 'a'.repeat(32), Locations: ['/srv/media/anime-films'],
      LibraryOptions: { TypeOptions: [{ Type: 'Movie', MetadataFetchers: ['TheMovieDb'], MetadataFetcherOrder: ['TheMovieDb', 'AniList'] }] } },
    { Name: 'Shows', CollectionType: 'tvshows', ItemId: 'b'.repeat(32), Locations: ['/srv/media/shows'],
      LibraryOptions: { TypeOptions: [{ Type: 'Series', MetadataFetchers: ['TheMovieDb'], MetadataFetcherOrder: ['TheMovieDb', 'AniList', 'Shoko'] }] } },
    { Name: 'Anime', CollectionType: 'tvshows', ItemId: ANIME_ID, Locations: ['/srv/media/anime'],
      LibraryOptions: { EnableRealtimeMonitor: true, PreferredMetadataLanguage: 'ja', PathInfos: [{ Path: '/srv/media/anime' }], TypeOptions: typeOptions } },
  ];
}

// A Jellyfin with libraries, plugins and the Shoko plugin's settings. It keeps what it's sent and
// records every POST; the paths in st.refuse (or "POST path") get a 500.
function animeJellyfin(st) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      const p = u.pathname;
      const send = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(data === undefined ? '' : JSON.stringify(data)); };
      if (p === '/System/Info/Public') return send(200, { Version: '10.11.0', StartupWizardCompleted: true });
      if (p === '/Users/AuthenticateByName') return send(200, { AccessToken: 'jf-token', User: { Policy: { IsAdministrator: true } } });
      if (!/Token="jf-token"/.test(req.headers.authorization || '')) return send(401, {});
      if (req.method === 'POST') calls.push({ path: p, query: u.searchParams, body: body ? JSON.parse(body) : null });
      if ((st.refuse || []).some(r => r === p || r === `${req.method} ${p}`)) return send(500, {});
      if (p === '/Plugins') return send(200, st.plugins);
      if (p === '/Library/VirtualFolders') return send(200, st.libs);
      if (p === '/Libraries/AvailableOptions') { st.asked = u.searchParams; return send(200, st.offered); }
      if (p === '/Library/VirtualFolders/LibraryOptions') {
        const lib = st.libs.find(l => l.ItemId === JSON.parse(body).Id);
        if (!lib) return send(404, {});
        lib.LibraryOptions = JSON.parse(body).LibraryOptions;
        return send(204);
      }
      if (p === `/Plugins/${SHOKOFIN}/Configuration` && st.config) {
        if (req.method === 'GET') return send(200, st.config);
        st.config = JSON.parse(body);
        return send(204);
      }
      if (p === `/Items/${ANIME_ID}/Refresh`) return send(204);
      send(404, {});
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, calls, url: `http://127.0.0.1:${server.address().port}` })));
}

// Shoko: the folders it watches, for its API key only. folders: { ManagedFolder: [...] } or, on an
// older Shoko, { ImportFolder: [...] }.
const shokoStandIn = folders => serve((req, u, send) => {
  if (req.headers.apikey !== 'shoko-key') return send(401, {});
  const m = /^\/api\/v3\/(ManagedFolder|ImportFolder)$/.exec(u.pathname);
  return m && folders[m[1]] ? send(200, folders[m[1]]) : send(404, {});
});

function animeEnv(sb, jf, extra = {}) {
  const conf = path.join(sb.dir, 'wapa-box.conf');
  fs.writeFileSync(conf, 'PORT=8080\n');
  return { WAPA_CONF: conf, WAPA_JF: jf.url, WAPA_SHOKO: 'http://127.0.0.1:1', STUB_UNITS: '', ...extra };
}

test('setup.sh anime puts AniList first in the anime library alone, unticks nothing, and a second run changes nothing', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const st = {
    plugins: [plugin.AniList],
    offered: offered(['AniList']),
    // Someone set shows up already; seasons and episodes still have Jellyfin's defaults.
    libs: animeLibs([{ Type: 'Series', MetadataFetchers: ['TheMovieDb'], MetadataFetcherOrder: ['TheMovieDb', 'The Open Movie Database', 'AniList'],
      ImageFetchers: ['TheMovieDb'], ImageFetcherOrder: ['TheMovieDb', 'AniList'], ImageOptions: [{ Type: 'Banner', Limit: 0 }], SimilarItemProviders: ['Local'] }]),
  };
  const before = JSON.parse(JSON.stringify(st.libs));
  const jf = await animeJellyfin(st);
  try {
    const env = animeEnv(sb, jf);
    let r = await setup(sb, 'anime', ['admin', 'pw'], env);
    assert.equal(r.code, 0, r.out);
    assert.equal(sb.read('sudo'), '', 'this step alone needs no sudo');
    assert.equal(st.asked.get('libraryContentType'), 'tvshows');
    assert.equal(st.asked.get('isNewLibrary'), 'false');
    assert.deepEqual(jf.calls.map(c => c.path), ['/Library/VirtualFolders/LibraryOptions'], 'one save, and no scan');
    assert.equal(jf.calls[0].body.Id, ANIME_ID);
    assert.deepEqual(st.libs.slice(0, 2), before.slice(0, 2), 'the films and Shows libraries are left alone');
    const opts = st.libs[2].LibraryOptions;
    assert.deepEqual({ ...opts, TypeOptions: undefined }, { ...before[2].LibraryOptions, TypeOptions: undefined }, 'its other settings are kept');
    assert.deepEqual(opts.TypeOptions, [
      { Type: 'Series', MetadataFetchers: ['AniList', 'TheMovieDb'], MetadataFetcherOrder: ['AniList', 'TheMovieDb', 'The Open Movie Database'],
        ImageFetchers: ['AniList', 'TheMovieDb'], ImageFetcherOrder: ['AniList', 'TheMovieDb'], ImageOptions: [{ Type: 'Banner', Limit: 0 }], SimilarItemProviders: ['Local'] },
      // Seasons: AniList has pictures for them only; their details keep Jellyfin's defaults.
      { Type: 'Season', MetadataFetchers: ['TheMovieDb'], MetadataFetcherOrder: ['TheMovieDb'],
        ImageFetchers: ['AniList', 'TheMovieDb'], ImageFetcherOrder: ['AniList', 'TheMovieDb'], ImageOptions: [] },
      { Type: 'Episode', MetadataFetchers: ['AniList', 'TheMovieDb'], MetadataFetcherOrder: ['AniList', 'TheMovieDb', 'The Open Movie Database'],
        ImageFetchers: ['TheMovieDb', 'Screen Grabber'], ImageFetcherOrder: ['TheMovieDb', 'Screen Grabber'], ImageOptions: [] },
    ]);
    assert.match(r.out, /The anime library: Anime\n/);
    assert.match(r.out, /Anime's metadata downloaders for shows, in order: AniList, TheMovieDb\. .*nothing was unticked/);
    assert.match(r.out, /Titles already in Anime keep the details they have/);
    assert.doesNotMatch(r.out, /Shoko/);

    r = await setup(sb, 'anime', ['admin', 'pw'], env);
    assert.equal(r.code, 0, r.out);
    assert.equal(jf.calls.length, 1, 'nothing more was saved');
    assert.match(r.out, /Anime already has AniList at the top of its metadata downloaders/);
  } finally {
    jf.server.close();
  }
});

test('setup.sh anime with Shoko: Shoko then AniList first, the Shoko plugin on and mapped to Shoko\'s folder, a scan; again, nothing', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const other = { LibraryId: 'c'.repeat(32), Path: '/old/anime', ManagedFolderId: 7, ManagedFolderName: 'Old', ManagedFolderRelativePath: '', NeedsRefresh: false, IsIgnored: false };
  const st = {
    plugins: [plugin.AniList, plugin.Shoko],
    offered: offered(['AniList', 'Shoko']),
    // Ordered by someone else, with a downloader Jellyfin doesn't offer any more (TheTVDB).
    libs: animeLibs([{ Type: 'Series', MetadataFetchers: ['TheMovieDb', 'AniList', 'TheTVDB'], MetadataFetcherOrder: ['TheTVDB', 'TheMovieDb', 'AniList'],
      ImageFetchers: ['TheMovieDb'], ImageFetcherOrder: ['TheMovieDb', 'AniList', 'Shoko'], ImageOptions: [] }]),
    // Shokofin 6's settings, signed in to Shoko, with another library of its own.
    config: { Url: 'http://127.0.0.1:8111', Username: 'sam', ApiKey: 'shoko-key', DefaultLibraryOperationMode: 'VFS', SignalR_FileEvents: false,
      SignalR_RefreshEnabled: true, VFS_IterativeGenerationEnabled: false, VFS_IterativeGenerationMaxCount: 0, Other: 1,
      Libraries: [{ Id: 'c'.repeat(32), Name: 'Old anime', LibraryOperationMode: 'Strict' }], LibraryFolders: [other] },
  };
  const before = JSON.parse(JSON.stringify(st.libs));
  const jf = await animeJellyfin(st);
  // Shoko watches the whole media folder, so the anime folder is a part of it.
  const shoko = await shokoStandIn({ ManagedFolder: [{ ID: 1, Name: 'Films', Path: '/srv/films' }, { ID: 2, Name: 'Media', Path: '/srv/media/' }] });
  try {
    const env = animeEnv(sb, jf, { WAPA_SHOKO: shoko.url });
    let r = await setup(sb, 'anime', ['admin', 'pw'], env);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(jf.calls.map(c => c.path), ['/Library/VirtualFolders/LibraryOptions', `/Plugins/${SHOKOFIN}/Configuration`, `/Items/${ANIME_ID}/Refresh`]);
    assert.deepEqual(st.libs.slice(0, 2), before.slice(0, 2), 'the films and Shows libraries are left alone');
    const [series, season, episode] = st.libs[2].LibraryOptions.TypeOptions;
    assert.deepEqual(series, { Type: 'Series',
      MetadataFetchers: ['Shoko', 'AniList', 'TheTVDB', 'TheMovieDb'], MetadataFetcherOrder: ['Shoko', 'AniList', 'TheTVDB', 'TheMovieDb', 'The Open Movie Database'],
      ImageFetchers: ['Shoko', 'AniList', 'TheMovieDb'], ImageFetcherOrder: ['Shoko', 'AniList', 'TheMovieDb'], ImageOptions: [] });
    assert.deepEqual([season.Type, season.MetadataFetchers, season.ImageFetchers], ['Season', ['Shoko', 'TheMovieDb'], ['Shoko', 'AniList', 'TheMovieDb']]);
    assert.deepEqual([episode.Type, episode.MetadataFetchers, episode.ImageFetchers], ['Episode', ['Shoko', 'AniList', 'TheMovieDb'], ['Shoko', 'TheMovieDb', 'Screen Grabber']]);
    assert.deepEqual(st.config.Libraries, [{ Id: 'c'.repeat(32), Name: 'Old anime', LibraryOperationMode: 'Strict' },
      { Id: ANIME_ID_DASHED, Name: 'Anime', IsFileEventsEnabled: false, IsRefreshEventsEnabled: true, LibraryOperationMode: 'VFS',
        IterativeVfsGeneration_Enabled: false, IterativeVfsGeneration_MaxCount: 0 }]);
    assert.deepEqual(st.config.LibraryFolders, [other, { LibraryId: ANIME_ID_DASHED, Path: '/srv/media/anime', ManagedFolderId: 2,
      ManagedFolderName: 'Media', ManagedFolderRelativePath: '/anime', NeedsRefresh: false, IsIgnored: false }]);
    assert.equal(st.config.Other, 1, 'its other settings are kept');
    assert.equal(st.config.ApiKey, 'shoko-key');
    const scan = jf.calls[2].query;
    assert.deepEqual([scan.get('Recursive'), scan.get('ReplaceAllMetadata'), scan.get('ReplaceAllImages')], ['true', 'false', 'false']);
    assert.match(r.out, /Turned Jellyfin's Shoko plugin on for Anime/);
    assert.match(r.out, /in order: Shoko, AniList, TheTVDB, TheMovieDb\./);
    assert.match(r.out, /Jellyfin's Shoko plugin maps Anime \(\/srv\/media\/anime\) to Shoko's folder Media/);
    assert.match(r.out, /Jellyfin is scanning Anime/);
    assert.ok(!r.out.includes('shoko-key'), "Shoko's key stays out of the output");

    // The plugin took the library over: Jellyfin now lists the plugin's own folder for it.
    st.libs[2].Locations = [`/var/lib/jellyfin/Shokofin/VFS/${ANIME_ID_DASHED}`];
    r = await setup(sb, 'anime', ['admin', 'pw'], env);
    assert.equal(r.code, 0, r.out);
    assert.equal(jf.calls.length, 3, 'nothing more was saved, and no second scan');
    assert.match(r.out, /Anime already has Shoko, then AniList at the top of its metadata downloaders/);
    assert.match(r.out, /already maps Anime \(\/srv\/media\/anime\) to Shoko's folder Media/);
    assert.doesNotMatch(r.out, /Turned|scanning/);
  } finally {
    jf.server.close();
    shoko.server.close();
  }
});

test('setup.sh anime leaves Shoko off until its plugin is signed in to Shoko, and still puts AniList first', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const st = { plugins: [plugin.Shoko, plugin.AniList], offered: offered(['AniList', 'Shoko']), libs: animeLibs(undefined),
    config: { Url: 'http://127.0.0.1:8111', ApiKey: '', Libraries: [], LibraryFolders: [] } };
  const jf = await animeJellyfin(st);
  try {
    const r = await setup(sb, 'anime', ['admin', 'pw'], animeEnv(sb, jf));
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Jellyfin's Shoko plugin isn't signed in to Shoko yet, so it isn't on for Anime\. The Shoko step\n\s+\(\.\/setup\.sh shoko\)/);
    assert.deepEqual(jf.calls.map(c => c.path), ['/Library/VirtualFolders/LibraryOptions'], 'no plugin settings, no scan');
    // No settings for any type yet: Jellyfin's defaults, AniList first, and Shoko not ticked anywhere.
    const types = st.libs[2].LibraryOptions.TypeOptions;
    assert.deepEqual(types.map(t => [t.Type, t.MetadataFetchers]), [['Series', ['AniList', 'TheMovieDb']], ['Season', ['TheMovieDb']], ['Episode', ['AniList', 'TheMovieDb']]]);
    assert.ok(types.every(t => !t.MetadataFetchers.includes('Shoko') && !t.ImageFetchers.includes('Shoko')));
    assert.deepEqual(types[0].MetadataFetcherOrder, ['AniList', 'TheMovieDb', 'The Open Movie Database', 'Shoko'], 'Shoko stays in the list, unticked');
    assert.deepEqual([types[0].SimilarItemProviders, types[0].SimilarItemProviderOrder], [['Local'], ['Local', 'TheMovieDb']], "Jellyfin 12's defaults for similar titles");
    assert.ok(!('SimilarItemProviders' in types[1]), 'only where Jellyfin offers them');
  } finally {
    jf.server.close();
  }
});

test('setup.sh anime with an older Shoko plugin (5.x): fills in its unmapped folder once the plugin has listed it', { skip: !shellOk }, async () => {
  const sb = sandbox();
  // Shoko already ticked by hand, at the top; AniList installed later.
  const st = {
    plugins: [plugin.AniList, { ...plugin.Shoko, Version: '5.0.6.0' }],
    offered: offered(['AniList', 'Shoko']),
    libs: animeLibs([{ Type: 'Series', MetadataFetchers: ['Shoko', 'TheMovieDb'], MetadataFetcherOrder: ['Shoko', 'TheMovieDb'], ImageFetchers: ['Shoko'], ImageFetcherOrder: ['Shoko'] }]),
    config: { Host: 'http://127.0.0.1:8111', ApiKey: 'shoko-key', MediaFolders: [] },
  };
  const jf = await animeJellyfin(st);
  // An older Shoko calls its folders import folders.
  const shoko = await shokoStandIn({ ImportFolder: [{ ID: 3, Name: 'Anime', Path: '/srv/media/anime' }] });
  try {
    const env = animeEnv(sb, jf, { WAPA_SHOKO: shoko.url });
    let r = await setup(sb, 'anime', ['admin', 'pw'], env);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(st.libs[2].LibraryOptions.TypeOptions[0].MetadataFetchers, ['Shoko', 'AniList', 'TheMovieDb']);
    assert.doesNotMatch(r.out, /Turned Jellyfin's Shoko plugin on/, 'it was on already');
    assert.match(r.out, /This Shoko plugin \(an older version\) adds Anime to its own settings at its next scan/);
    assert.deepEqual(jf.calls.map(c => c.path), ['/Library/VirtualFolders/LibraryOptions', `/Items/${ANIME_ID}/Refresh`], 'its settings are left to it');
    assert.deepEqual(st.config.MediaFolders, []);

    // The plugin's scan listed the folder but couldn't match it (an empty folder, say).
    const listed = { LibraryId: ANIME_ID_DASHED, MediaFolderId: 'd'.repeat(32), MediaFolderPath: '/srv/media/anime', ImportFolderId: 0,
      ImportFolderName: null, ImportFolderRelativePath: '', IsFileEventsEnabled: true, IsVirtualFileSystemEnabled: true };
    st.config.MediaFolders = [listed];
    jf.calls.length = 0;
    r = await setup(sb, 'anime', ['admin', 'pw'], env);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Anime already has Shoko, then AniList at the top/);
    assert.deepEqual(st.config.MediaFolders, [{ ...listed, ImportFolderId: 3, ImportFolderName: 'Anime', ImportFolderRelativePath: '' }]);
    assert.deepEqual(jf.calls.map(c => c.path), [`/Plugins/${SHOKOFIN}/Configuration`, `/Items/${ANIME_ID}/Refresh`], 'mapped, then scanned');
    assert.match(r.out, /Jellyfin's Shoko plugin maps Anime \(\/srv\/media\/anime\) to Shoko's folder Anime/);
  } finally {
    jf.server.close();
    shoko.server.close();
  }
});

test('setup.sh anime says what to do by hand when Jellyfin refuses, and changes nothing it was not asked to', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const st = { plugins: [plugin.AniList, plugin.Shoko], offered: offered(['AniList', 'Shoko']), libs: animeLibs([]),
    config: { Url: 'http://127.0.0.1:8111', ApiKey: 'shoko-key', Libraries: [], LibraryFolders: [] } };
  const before = JSON.parse(JSON.stringify(st.libs));
  const jf = await animeJellyfin(st);
  const shoko = await shokoStandIn({ ManagedFolder: [{ ID: 4, Name: 'Anime', Path: '/srv/media/anime' }] });
  try {
    const env = animeEnv(sb, jf, { WAPA_SHOKO: shoko.url });
    const byHand = /By hand instead: open http:\/\/\S+ → Dashboard → Libraries → Anime → Manage library\.\n\s+Under Metadata downloaders and Image fetchers, for shows, seasons and episodes, tick Shoko, then AniList\n\s+and move them, in that order, to the top with the arrows\. Leave the others as they are/;

    // It won't list its downloaders.
    st.refuse = ['/Libraries/AvailableOptions'];
    let r = await setup(sb, 'anime', ['admin', 'pw'], env);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /Jellyfin wouldn't list its metadata downloaders, so Anime's order wasn't changed/);
    assert.match(r.out, byHand);
    assert.deepEqual(jf.calls, []);

    // It won't take the new order: nothing else is tried.
    st.refuse = ['/Library/VirtualFolders/LibraryOptions'];
    r = await setup(sb, 'anime', ['admin', 'pw'], env);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /Jellyfin didn't take Anime's new metadata order/);
    assert.match(r.out, byHand);
    assert.deepEqual(jf.calls.map(c => c.path), ['/Library/VirtualFolders/LibraryOptions']);
    assert.deepEqual(st.libs, before);

    // It takes the order but not the plugin's settings: the order stays, and the scan still starts.
    st.refuse = [`POST /Plugins/${SHOKOFIN}/Configuration`];
    jf.calls.length = 0;
    r = await setup(sb, 'anime', ['admin', 'pw'], env);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Jellyfin didn't take the Shoko plugin's settings for Anime\. .*Dashboard → Plugins → Shoko → Library, pick Anime, and press the search button beside \/srv\/media\/anime/);
    assert.deepEqual(jf.calls.map(c => c.path), ['/Library/VirtualFolders/LibraryOptions', `/Plugins/${SHOKOFIN}/Configuration`, `/Items/${ANIME_ID}/Refresh`]);
    assert.deepEqual(st.config.LibraryFolders, []);

    // A plugin installed a moment ago, before Jellyfin restarted: it isn't offered yet.
    st.refuse = [];
    st.offered = offered(['Shoko']);
    st.libs = JSON.parse(JSON.stringify(before));
    st.plugins = [plugin.AniList];
    jf.calls.length = 0;
    r = await setup(sb, 'anime', ['admin', 'pw'], env);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /Jellyfin doesn't offer AniList as a metadata downloader yet\. Restart it \(sudo systemctl restart jellyfin\), then run \.\/setup\.sh anime/);
    assert.deepEqual(jf.calls, []);
  } finally {
    jf.server.close();
    shoko.server.close();
  }
});

test('setup.sh anime with no anime library, or neither plugin, says so and changes nothing', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const st = { plugins: [plugin.AniList], offered: offered(['AniList']), libs: animeLibs([]).slice(0, 2) };
  const jf = await animeJellyfin(st);
  try {
    const env = animeEnv(sb, jf);
    let r = await setup(sb, 'anime', ['admin', 'pw'], env);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /There's no anime library yet, so there's no order to set\. \.\/setup\.sh libraries adds one/);
    st.libs = animeLibs([]);
    st.plugins = [];
    r = await setup(sb, 'anime', ['admin', 'pw'], env);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Neither the AniList nor the Shoko plugin is installed, so Anime keeps Jellyfin's own order/);
    assert.deepEqual(jf.calls, []);
    r = await setup(sb, 'nonsense', [], env);
    assert.match(r.out, /Unknown step: nonsense \(steps: .* anime\)/);
  } finally {
    jf.server.close();
  }
});

test('setup.sh check says Fixed only when the problem is gone after the fix', { skip: !shellOk }, async () => {
  const sb = sandbox();
  // wapa-box behind nginx, with the sign-in service unreachable (502), as on the first install.
  const st = { auth: [] };
  const box = await serve((req, u, send) => {
    const p = u.pathname;
    if (p === '/' || p === '/jf/System/Info/Public') return send(200, {});
    if (p === '/jf/users/authenticatebyname') return send(403, {});
    if (p === '/auth/2fa') return send(st.auth.length > 1 ? st.auth.shift() : st.auth[0], {});
    send(404, {});
  });
  try {
    const conf = path.join(sb.dir, 'wapa-box.conf');
    fs.writeFileSync(conf, `PORT=${box.port}\n`);
    fs.writeFileSync(path.join(sb.bin, 'nginx'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(sb.dir, 'fstab'), '');
    const env = {
      WAPA_CONF: conf, WAPA_JF: 'http://127.0.0.1:1', WAPA_FSTAB: path.join(sb.dir, 'fstab'), WAPA_GPU: path.join(sb.dir, 'no-gpu.json'),
      WAPA_AUTH_STATE: path.join(sb.dir, 'auth'), STUB_UNITS: 'wapa-box-auth.service',
    };
    // The restart runs fine and changes nothing: that isn't Fixed.
    st.auth = [502];
    let r = await setup(sb, 'check', ['y'], env);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /The sign-in service doesn't answer through nginx \(got 502\)/);
    assert.match(sb.read('systemctl'), /restart wapa-box-auth\.service/);
    assert.match(r.out, /That ran, but the problem is still there/);
    assert.doesNotMatch(r.out, /Fixed/);
    assert.match(r.out, /1 problem found, 0 fixed\./);
    // The restart helps (it answers 401 a moment afterwards): Fixed.
    st.auth = [502, 502, 401];
    r = await setup(sb, 'check', ['y'], env);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Fixed/);
    assert.match(r.out, /1 problem found, 1 fixed\./);
  } finally {
    box.server.close();
  }
});

// ---------- Automatic wapa-box updates (autoupdate.sh) ----------

const AUTO = path.join(root, 'autoupdate.sh');
const GH = 'https://github.com/acme/wapabox.git';

// A clone of "GitHub" (a bare repository on disk, reached as GH through git's insteadOf), one
// commit behind it. newPackages is install.sh's PACKAGES in the new commit; old: that commit is a
// day old; diverged: the clone has a commit of its own; changed: a file edited by hand.
function autoRepo({ newPackages = 'jellyfin-server nginx jq', old = false, diverged = false, changed = false } = {}) {
  const sb = sandbox();
  const d = sb.dir;
  const bare = path.join(d, 'github.git');
  const clone = path.join(d, 'clone');
  const env = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.org', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.org', HOME: d };
  const git = (args, extra = {}) => execFileSync('git', args, { cwd: clone, env: { ...env, ...extra }, encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare], { env });
  fs.mkdirSync(clone);
  git(['init', '-q', '-b', 'main']);
  git(['config', `url.${bare}.insteadOf`, GH]);
  git(['remote', 'add', 'origin', GH]);
  fs.writeFileSync(path.join(clone, 'install.sh'), 'PACKAGES=(jellyfin-server nginx jq)   # a comment\n');
  git(['add', '.']);
  git(['commit', '-q', '-m', 'First']);
  const A = git(['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(clone, 'install.sh'), `PACKAGES=(${newPackages})\n`);
  git(['commit', '-q', '-am', 'Player: chapter list'], old ? { GIT_COMMITTER_DATE: new Date(Date.now() - 86400e3).toISOString() } : {});
  const B = git(['rev-parse', 'HEAD']);
  git(['push', '-q', '-u', 'origin', 'main']);
  git(['reset', '-q', '--hard', A]);
  if (diverged) {
    fs.writeFileSync(path.join(clone, 'mine.txt'), 'mine\n');
    git(['add', 'mine.txt']);
    git(['commit', '-q', '-m', 'Mine']);
  }
  if (changed) fs.writeFileSync(path.join(clone, 'install.sh'), 'PACKAGES=(edited)\n');
  return { sb, d, clone, A, B, git };
}

// One stand-in for GitHub's API, Jellyfin, and wapa-box's own port. checks[sha] is
// { runs: [check runs], statuses: [commit statuses] } (none: 404, as without access); watching is
// Jellyfin's session list; bad is a commit that leaves wapa-box not answering once installed
// (installed: the file the stand-in installer writes its commit to).
async function autoServer(installed) {
  const st = { checks: {}, watching: [], bad: null, github: [], jellyfin: [] };
  const server = http.createServer((req, res) => {
    const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body ?? {})); };
    const u = req.url.split('?')[0];
    const m = /^\/repos\/acme\/wapabox\/commits\/(\w+)\/(check-runs|status)$/.exec(u);
    if (m) {
      st.github.push({ path: u, auth: req.headers.authorization || '' });
      const c = st.checks[m[1]];
      if (!c) return send(404, { message: 'Not Found' });
      if (m[2] === 'check-runs') return send(200, { total_count: (c.runs || []).length, check_runs: c.runs || [] });
      return send(200, { state: 'pending', statuses: c.statuses || [] });
    }
    if (u === '/Sessions') {
      st.jellyfin.push(req.headers.authorization || '');
      return /Token="jf-key"/.test(req.headers.authorization || '') ? send(200, st.watching) : send(401);
    }
    if (u === '/System/Info/Public') return send(200, { Version: '10.11.2' });
    let now = '';
    try { now = fs.readFileSync(installed, 'utf8').trim(); } catch {}
    if (u === '/') return now && now === st.bad ? send(502) : send(200);
    if (u === '/auth/2fa') return send(401);
    send(404);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { st, server, url: `http://127.0.0.1:${server.address().port}` };
}

function runAuto(r, srv, { setting, key = true, extra = {} } = {}) {
  const { sb, d } = r;
  const state = path.join(d, 'state');
  fs.mkdirSync(state, { recursive: true });
  if (setting) fs.writeFileSync(path.join(state, 'auto-update.json'), JSON.stringify(setting));
  else fs.rmSync(path.join(state, 'auto-update.json'), { force: true });
  if (key) fs.writeFileSync(path.join(d, 'jf.key'), 'jf-key\n', { mode: 0o600 });
  // The installer stands in for system-update.sh wapa: it notes how it was run and which commit
  // the clone was at, and writes a log as the real one does.
  fs.writeFileSync(path.join(d, 'system-update'), `#!/bin/bash
printf '%s NO_PULL=%s LOCKED=%s BY=%s HEAD=%s\\n' "$*" "$WAPA_NO_PULL" "$WAPA_UPDATE_LOCKED" "$WAPA_UPDATE_BY" "$(git -C "$WAPA_SRC" rev-parse HEAD)" >> "$STUB_LOG/install.log"
git -C "$WAPA_SRC" rev-parse HEAD > "${d}/installed"
echo "==== wapa-box update" > "$WAPA_STATE/system-update.log"
exit 0`, { mode: 0o755 });
  fs.writeFileSync(path.join(sb.bin, 'nginx'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(sb.bin, 'gh'), '#!/bin/bash\n[[ "$1 $2" == "auth token" ]] && echo gh-token\n', { mode: 0o755 });
  // pacman -T names what isn't installed: STUB_MISSING.
  fs.writeFileSync(path.join(sb.bin, 'pacman'), `#!/bin/bash
printf '%s\\n' "$*" >> "$STUB_LOG/pacman.log"
if [[ $1 == -T ]]; then shift; for p in "$@"; do [[ " \${STUB_MISSING:-} " == *" $p "* ]] && echo "$p"; done; [[ -z \${STUB_MISSING:-} ]] || exit 127; fi
exit 0`, { mode: 0o755 });
  const env = {
    ...process.env, PATH: `${sb.bin}:${process.env.PATH}`, STUB_LOG: sb.log, HOME: d,
    WAPA_SRC: r.clone, WAPA_STATE: state, WAPA_AUTOUPDATE_LOG: path.join(d, 'autoupdate.log'), WAPA_CONF: path.join(d, 'none.conf'),
    WAPA_JF: srv.url, WAPA_JF_KEY: path.join(d, 'jf.key'), WAPA_GITHUB_API: srv.url, WAPA_LOCAL: srv.url,
    WAPA_SYSTEM_UPDATE: path.join(d, 'system-update'), WAPA_LOCK: path.join(d, 'update.lock'), WAPA_HEALTH_TRIES: '1', WAPA_HEALTH_WAIT: '0',
    ...extra,
  };
  return run('bash', [AUTO], env).then(res => {
    let status = null;
    try { status = JSON.parse(fs.readFileSync(path.join(state, 'autoupdate.json'), 'utf8')); } catch {}
    const log = fs.existsSync(env.WAPA_AUTOUPDATE_LOG) ? fs.readFileSync(env.WAPA_AUTOUPDATE_LOG, 'utf8') : '';
    return { ...res, status, log, head: r.git(['rev-parse', 'HEAD']) };
  });
}

const ASAP = { mode: 'asap', hour: 4, requireChecks: true };
const PASSED = { runs: [{ status: 'completed', conclusion: 'success' }, { status: 'completed', conclusion: 'skipped' }], statuses: [] };

// Each case gets its own clone and stand-in.
function autoTest(name, opts, fn) {
  test(`autoupdate.sh: ${name}`, { skip: !shellOk }, async () => {
    const r = autoRepo(opts);
    const srv = await autoServer(path.join(r.d, 'installed'));
    try { await fn(r, srv); } finally { srv.server.close(); }
  });
}

autoTest('off, or no setting, does nothing', {}, async (r, srv) => {
  for (const setting of [undefined, { mode: 'off', hour: 4, requireChecks: true }]) {
    const res = await runAuto(r, srv, { setting });
    assert.equal(res.code, 0, res.out + res.log);
    assert.equal(res.status, null, 'no report');
    assert.equal(res.head, r.A);
    assert.equal(r.sb.read('install'), '');
    assert.equal(srv.st.github.length, 0, 'GitHub not asked');
  }
});

autoTest('nightly does nothing outside its hour, and looks during it', {}, async (r, srv) => {
  const nightly = { mode: 'nightly', hour: 4, requireChecks: true };
  let res = await runAuto(r, srv, { setting: nightly, extra: { WAPA_HOUR_NOW: '13' } });
  assert.equal(res.code, 0);
  assert.equal(res.status, null);
  assert.equal(srv.st.github.length, 0);
  res = await runAuto(r, srv, { setting: nightly, extra: { WAPA_HOUR_NOW: '04' } });
  assert.equal(res.status.result, 'waiting', 'in its hour it looks (the new commit has no tests yet)');
  assert.equal(r.sb.read('install'), '');
});

autoTest('up to date: nothing to do', {}, async (r, srv) => {
  r.git(['merge', '-q', '--ff-only', 'origin/main']);
  const res = await runAuto(r, srv, { setting: ASAP });
  assert.equal(res.code, 0, res.log);
  assert.equal(res.status.result, 'up-to-date');
  assert.equal(r.sb.read('install'), '');
  assert.equal(srv.st.github.length, 0);
});

autoTest('tests still running: waits', {}, async (r, srv) => {
  srv.st.checks[r.B] = { runs: [{ status: 'completed', conclusion: 'success' }, { status: 'in_progress', conclusion: null }] };
  let res = await runAuto(r, srv, { setting: ASAP });
  assert.equal(res.code, 0, res.log);
  assert.equal(res.status.result, 'waiting');
  assert.match(res.status.message, /still running/);
  assert.equal(res.status.notice, undefined, 'nothing to tell yet');
  assert.equal(res.head, r.A);
  assert.equal(r.sb.read('install'), '');
  // The clone owner's GitHub sign-in (gh) is used, in a header.
  assert.ok(srv.st.github.length && srv.st.github.every(g => g.auth === 'Bearer gh-token'));
  // A new commit with no tests reported yet waits for them to start.
  srv.st.checks[r.B] = { runs: [], statuses: [] };
  res = await runAuto(r, srv, { setting: ASAP });
  assert.equal(res.status.result, 'waiting');
  assert.equal(r.sb.read('install'), '');
});

autoTest('tests failed: skips that version and says so, once', {}, async (r, srv) => {
  srv.st.checks[r.B] = { runs: [{ status: 'completed', conclusion: 'success' }, { status: 'completed', conclusion: 'failure' }] };
  let res = await runAuto(r, srv, { setting: ASAP });
  assert.equal(res.status.result, 'skipped');
  assert.equal(res.status.notice.id, `auto:checks-failed:${r.B}`);
  assert.match(res.status.notice.text, /tests failed for .*Player: chapter list/);
  assert.equal(res.head, r.A);
  assert.equal(r.sb.read('install'), '');
  const at = res.status.notice.at;
  await new Promise(ok => setTimeout(ok, 1100));
  res = await runAuto(r, srv, { setting: ASAP });
  assert.equal(res.status.notice.at, at, 'the same notice, not a new one');
  // A failed commit status, from other CI, counts too.
  srv.st.checks[r.B] = { runs: [], statuses: [{ state: 'error', context: 'ci/other' }] };
  res = await runAuto(r, srv, { setting: ASAP });
  assert.equal(res.status.result, 'skipped');
});

autoTest('tests that can\'t be read: waits and explains when required, updates when not', { old: true }, async (r, srv) => {
  // No access to the repository: GitHub answers 404.
  let res = await runAuto(r, srv, { setting: ASAP });
  assert.equal(res.status.result, 'waiting');
  assert.equal(res.status.notice.id, 'auto:checks-unknown');
  assert.match(res.status.notice.text, /can't be read/);
  assert.equal(r.sb.read('install'), '');
  // A day-old commit with no tests at all is the same.
  srv.st.checks[r.B] = { runs: [], statuses: [] };
  res = await runAuto(r, srv, { setting: ASAP });
  assert.equal(res.status.result, 'waiting');
  res = await runAuto(r, srv, { setting: { ...ASAP, requireChecks: false } });
  assert.equal(res.status.result, 'updated', res.log);
  assert.equal(res.head, r.B);
});

autoTest('someone watching: waits', {}, async (r, srv) => {
  srv.st.checks[r.B] = PASSED;
  srv.st.watching = [{ UserName: 'Ines' }, { UserName: 'Kenji', NowPlayingItem: { Name: 'Frieren - 28' } }];
  let res = await runAuto(r, srv, { setting: ASAP });
  assert.equal(res.status.result, 'waiting');
  assert.match(res.status.message, /Someone is watching \(1 playing\)/);
  assert.equal(res.head, r.A);
  assert.equal(r.sb.read('install'), '');
  assert.match(srv.st.jellyfin[0], /Token="jf-key"/, 'asked with its own key');
  // Without a key it can't tell, so it doesn't wait, and the log says so.
  res = await runAuto(r, srv, { setting: ASAP, key: false, extra: { WAPA_JF_KEY: path.join(r.d, 'missing.key') } });
  assert.equal(res.status.result, 'updated', res.log);
  assert.match(res.log, /can't tell whether anyone is watching/);
});

autoTest('a new version that needs new packages stops for a system update', { newPackages: 'jellyfin-server nginx jq newpkg' }, async (r, srv) => {
  srv.st.checks[r.B] = PASSED;
  const res = await runAuto(r, srv, { setting: ASAP, extra: { STUB_MISSING: 'newpkg' } });
  assert.equal(res.status.result, 'stopped');
  assert.equal(res.status.notice.id, `auto:packages:${r.B}`);
  assert.match(res.status.notice.title, /needs a system update first/);
  assert.match(res.status.notice.text, /newpkg/);
  assert.equal(res.head, r.A);
  assert.equal(r.sb.read('install'), '');
  assert.match(r.sb.read('pacman'), /^-T jellyfin-server nginx jq newpkg$/m, 'read from the new commit, without checking it out');
});

autoTest('a clone that went its own way stops and says so', { diverged: true }, async (r, srv) => {
  srv.st.checks[r.B] = PASSED;
  const head = r.git(['rev-parse', 'HEAD']);
  const res = await runAuto(r, srv, { setting: ASAP });
  assert.equal(res.status.result, 'stopped');
  assert.match(res.status.notice.id, /^auto:diverged:/);
  assert.equal(res.head, head, 'nothing merged or thrown away');
  assert.equal(r.sb.read('install'), '');
});

autoTest('a clone with files changed by hand stops and says so', { changed: true }, async (r, srv) => {
  srv.st.checks[r.B] = PASSED;
  const res = await runAuto(r, srv, { setting: ASAP });
  assert.equal(res.status.result, 'stopped');
  assert.match(res.status.notice.id, /^auto:changed:/);
  assert.equal(fs.readFileSync(path.join(r.clone, 'install.sh'), 'utf8'), 'PACKAGES=(edited)\n', 'the edit is kept');
  assert.equal(r.sb.read('install'), '');
});

autoTest('tests passed and nobody watching: updates, checks, and reports', {}, async (r, srv) => {
  srv.st.checks[r.B] = PASSED;
  srv.st.watching = [{ UserName: 'Ines' }];
  const res = await runAuto(r, srv, { setting: ASAP });
  assert.equal(res.code, 0, res.log);
  assert.equal(res.head, r.B, 'moved forward to the tested commit');
  assert.equal(r.sb.read('install'), `wapa NO_PULL=1 LOCKED=1 BY=auto HEAD=${r.B}\n`, 'system-update wapa, without a pull of its own');
  const s = res.status;
  assert.equal(s.result, 'updated');
  assert.deepEqual([s.branch, s.from, s.to], ['main', r.A, r.B]);
  assert.deepEqual([s.updated.from, s.updated.to, s.updated.subject], [r.A, r.B, 'Player: chapter list']);
  assert.equal(s.notice.id, `auto:updated:${r.B}`);
  assert.match(s.checked, /^\d{4}-\d\d-\d\dT/);
  assert.match(res.log, /\| ==== wapa-box update/, "the installer's output is in the log");
  assert.equal(spawnSync('flock', ['-n', path.join(r.d, 'update.lock'), 'true']).status, 0, 'the lock is free again');
  const again = await runAuto(r, srv, { setting: ASAP });
  assert.equal(again.status.result, 'up-to-date');
  assert.equal(again.status.updated.to, r.B, 'the last update stays in the report');
});

autoTest('waits while another update holds the lock', {}, async (r, srv) => {
  srv.st.checks[r.B] = PASSED;
  const holder = spawn('flock', [path.join(r.d, 'update.lock'), 'sleep', '5']);
  await new Promise(ok => setTimeout(ok, 300));
  try {
    const res = await runAuto(r, srv, { setting: ASAP });
    assert.equal(res.code, 0);
    assert.equal(res.head, r.A);
    assert.equal(r.sb.read('install'), '');
    assert.match(res.log, /Another update is running/);
  } finally { holder.kill(); }
});

autoTest('something broken afterwards: goes back to the version before', {}, async (r, srv) => {
  srv.st.checks[r.B] = PASSED;
  srv.st.bad = r.B;
  const res = await runAuto(r, srv, { setting: ASAP });
  assert.notEqual(res.code, 0);
  assert.equal(res.head, r.A, 'the clone is back where it was');
  assert.equal(r.sb.read('install'), `wapa NO_PULL=1 LOCKED=1 BY=auto HEAD=${r.B}\nwapa NO_PULL=1 LOCKED=1 BY=auto HEAD=${r.A}\n`,
    'the old version installed again, without pulling the new one');
  const s = res.status;
  assert.equal(s.result, 'rolled-back');
  assert.equal(s.bad, r.B);
  assert.equal(s.notice.id, `auto:rollback:${r.B}`);
  assert.match(s.notice.text, /wapa-box doesn't answer on its port \(got 502\)/);
  assert.match(s.notice.text, /went back to .*works again/);
  // That version isn't tried again.
  const again = await runAuto(r, srv, { setting: ASAP });
  assert.equal(again.status.result, 'skipped');
  assert.equal(r.sb.read('install').split('\n').filter(Boolean).length, 2);
});

// ---------- The System page's server side (system-trigger.sh, nginx) ----------

function trigger(sb, line) {
  const env = { ...process.env, PATH: `${sb.bin}:${process.env.PATH}`, STUB_LOG: sb.log, WAPA_STATE: path.join(sb.dir, 'state'),
    WAPA_LOCK: path.join(sb.dir, 'update.lock'), WAPA_JF_KEY: path.join(sb.dir, 'jf.key') };
  return run('bash', [path.join(root, 'system-trigger.sh')], env, `${line} HTTP/1.0\r\nHost: x\r\n\r\n`).then(r => {
    const [head, body] = r.out.split('\r\n\r\n');
    return { status: Number(head.split(' ')[1]), body: body ? JSON.parse(body) : null };
  });
}

test('system-trigger.sh reads and sets the automatic updates setting, in fixed shapes only', { skip: !shellOk }, async () => {
  const sb = sandbox();
  let r = await trigger(sb, 'GET /auto');
  assert.deepEqual(r.body, { mode: 'off', hour: 4, requireChecks: true, watchCheck: false }, 'off until set');
  fs.writeFileSync(path.join(sb.dir, 'jf.key'), 'k\n');
  r = await trigger(sb, 'POST /auto/nightly/3/nochecks');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { mode: 'nightly', hour: 3, requireChecks: false, watchCheck: true });
  const saved = () => JSON.parse(fs.readFileSync(path.join(sb.dir, 'state', 'auto-update.json'), 'utf8'));
  assert.deepEqual(saved(), { mode: 'nightly', hour: 3, requireChecks: false });
  for (const bad of ['POST /auto/nightly/24/checks', 'POST /auto/weekly/3/checks', 'POST /auto/asap/3', 'POST /auto/asap/03x/checks', 'GET /auto/asap/3/checks']) {
    assert.equal((await trigger(sb, bad)).status, 404, bad);
  }
  assert.deepEqual(saved(), { mode: 'nightly', hour: 3, requireChecks: false }, 'unchanged');
});

test('system-trigger.sh starts the wapa-box update, unless an update is running', { skip: !shellOk }, async () => {
  const sb = sandbox();
  // No update service is active (is-active fails); starting one works.
  fs.writeFileSync(path.join(sb.bin, 'systemctl'), `#!/bin/bash\nprintf '%s\\n' "$*" >> "$STUB_LOG/systemctl.log"\n[[ $1 == is-active ]] && exit 3\nexit 0\n`, { mode: 0o755 });
  let r = await trigger(sb, 'POST /update-wapa');
  assert.equal(r.status, 202);
  assert.match(sb.read('systemctl'), /^start --no-block wapa-box-wapa-update\.service$/m);
  assert.equal((await trigger(sb, 'GET /state')).body.running, false);
  // The automatic update holds the lock while it updates.
  const holder = spawn('flock', [path.join(sb.dir, 'update.lock'), 'sleep', '5']);
  await new Promise(ok => setTimeout(ok, 300));
  try {
    assert.equal((await trigger(sb, 'POST /update-wapa')).status, 409);
    assert.equal((await trigger(sb, 'POST /update')).status, 409);
    assert.equal((await trigger(sb, 'GET /state')).body.running, true);
  } finally { holder.kill(); }
});

// nginx.conf in a real nginx, with Jellyfin's admin check and the trigger socket played by a
// stand-in: the wapa-box update and the automatic updates setting are for admins only, and only
// their fixed shapes reach the socket.
const NGINX = ['/usr/sbin/nginx', '/usr/bin/nginx'].find(f => fs.existsSync(f));
test('nginx passes the wapa-box update and the automatic updates setting on for admins only', { skip: !NGINX && 'nginx is not installed' }, async () => {
  const seen = [];
  const stub = http.createServer((req, res) => {
    // Like Jellyfin 10.11+ with legacy authorization off: only Authorization: MediaBrowser counts.
    const token = /^MediaBrowser .*Token="(\w+)"/.exec(req.headers.authorization || '')?.[1];
    if (req.url === '/Repositories') return res.writeHead(!token ? 401 : token === 'admin' ? 200 : 403).end('[]');
    // The sign-in service's gate (/_admin_gate): at home, any admin.
    if (req.url === '/auth/admin-gate') return res.writeHead(!token ? 401 : token === 'admin' ? 204 : 403).end();
    seen.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
  });
  await new Promise(r => stub.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-nginx-'));
  fs.chmodSync(dir, 0o755);
  const port = await freePort();
  const site = fs.readFileSync(path.join(root, 'nginx.conf'), 'utf8').split('\n').filter(l => !/#@(SEERR|SEERRJOBS|TR) /.test(l)).join('\n')
    .replace(/@PORT@/g, String(port)).replace(/@ROOT@/g, dir)
    .replaceAll('http://unix:/run/wapa-box-trigger.sock:', `http://127.0.0.1:${stub.address().port}`)
    .replaceAll('http://127.0.0.1:8096/Repositories', `http://127.0.0.1:${stub.address().port}/Repositories`)
    .replaceAll('http://unix:/run/wapa-box-auth/auth.sock:', `http://127.0.0.1:${stub.address().port}`);
  fs.writeFileSync(path.join(dir, 'site.conf'), site);
  fs.writeFileSync(path.join(dir, 'index.html'), 'wapa-box');
  const temp = ['client_body', 'proxy', 'fastcgi', 'uwsgi', 'scgi'].map(k => `${k}_temp_path ${path.join(dir, k)};`).join(' ');
  fs.writeFileSync(path.join(dir, 'nginx.conf'), `${process.getuid?.() === 0 ? 'user root root;' : ''}
pid ${dir}/nginx.pid;
error_log ${dir}/error.log;
events { worker_connections 64; }
http { access_log off; ${temp} include ${dir}/site.conf; }
`);
  const conf = path.join(dir, 'nginx.conf');
  const t = spawnSync(NGINX, ['-t', '-q', '-c', conf], { encoding: 'utf8' });
  assert.equal(t.status, 0, t.stderr);
  const ngx = spawn(NGINX, ['-c', conf, '-g', 'daemon off;'], { stdio: 'ignore' });
  const ask = (method, p, token) => new Promise((resolve, reject) => {
    const headers = token ? { Authorization: `MediaBrowser Client="wapa-box", Token="${token}"` } : {};
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end();
  });
  try {
    for (let i = 0; i < 50; i++) {
      if (await ask('GET', '/').then(() => true, () => false)) break;
      await new Promise(r => setTimeout(r, 100));
    }
    for (const [method, p] of [['POST', '/status/system/update-wapa'], ['GET', '/status/system/auto'], ['POST', '/status/system/auto/nightly/4/checks']]) {
      assert.equal(await ask(method, p), 401, `${p}: no sign-in`);
      assert.equal(await ask(method, p, 'user'), 403, `${p}: not an admin`);
    }
    assert.equal(seen.length, 0, 'nothing reached the socket');
    assert.equal(await ask('POST', '/status/system/update-wapa', 'admin'), 200);
    assert.equal(await ask('GET', '/status/system/auto', 'admin'), 200);
    assert.equal(await ask('POST', '/status/system/auto/asap/23/nochecks', 'admin'), 200);
    assert.deepEqual(seen, ['POST /update-wapa', 'GET /auto', 'POST /auto/asap/23/nochecks']);
    for (const p of ['/status/system/auto/asap/24/checks', '/status/system/auto/weekly/4/checks', '/status/system/update-wapa/x', '/status/system/auto/asap/4/checks/x']) {
      await ask('POST', p, 'admin');
    }
    assert.equal(seen.length, 3, 'other shapes never reach the socket');
    assert.equal(await ask('GET', '/status/autoupdate.json'), 401, 'the automatic update report is for admins too');
    assert.equal(await ask('GET', '/status/autoupdate.json', 'user'), 403);
  } finally {
    ngx.kill('SIGQUIT');
    await new Promise(r => ngx.once('exit', r));
    stub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- Server tools: packages (system-trigger.sh /tools, nginx /status/tools) ----------

const TOOL_ADMIN = 'a'.repeat(32);
const AS_ADMIN = [`X-Wapa-User-Id: ${TOOL_ADMIN}`, 'X-Wapa-User: boss'];
// A pacman that knows htop, nginx and ncdu in "extra", aurish in a third-party repo, and has
// nginx, ncdu and lua (an orphan, beside linux-firmware) installed. Installing and removing work.
const TOOLS_PACMAN = `#!/bin/bash
printf '%s\\n' "$*" >> "$STUB_LOG/pacman.log"
last=\${@: -1}
case $1 in
  -Si) case $last in
         htop|nginx|ncdu) printf 'Repository      : extra\\nName            : %s\\nVersion         : 1.0-1\\nDescription     : A tool\\nOptional Deps   : lsof: open files\\n                  strace: attach\\n\\nRepository      : other\\nName            : %s\\n' "$last" "$last" ;;
         aurish) printf 'Repository      : chaotic-aur\\nName            : aurish\\n' ;;
         *) exit 1 ;;
       esac ;;
  -Qi) case $last in nginx|ncdu) printf 'Name            : %s\\nVersion         : 1.0-1\\nRequired By     : None\\n' "$last" ;; *) exit 1 ;; esac ;;
  -Q) if (( $# == 1 )); then printf 'nginx 1.0-1\\nncdu 2.7-1\\nlua 5.4-1\\n'; else case $last in nginx|ncdu|lua) exit 0 ;; *) exit 1 ;; esac; fi ;;
  -Qeq) printf 'nginx\\nncdu\\n' ;;
  -Qdt) printf 'lua 5.4-1\\n' ;;
  -Qdtq) printf 'lua\\nlinux-firmware\\n' ;;
  -Ss) printf 'extra/htop 3.3.0-3 [installed]\\n    Interactive process viewer\\nchaotic-aur/htop-git 1-1\\n    From git\\n' ;;
esac
exit 0
`;
function toolsSandbox() {
  const sb = sandbox();
  const put = (name, body) => fs.writeFileSync(path.join(sb.bin, name), body, { mode: 0o755 });
  put('pacman', TOOLS_PACMAN);
  // No update is running; systemd-run only notes what it would start.
  put('systemctl', `#!/bin/bash\nprintf '%s\\n' "$*" >> "$STUB_LOG/systemctl.log"\n[[ $1 == is-active ]] && exit 3\nexit 0\n`);
  put('systemd-run', `#!/bin/bash\nprintf '%s\\n' "$*" >> "$STUB_LOG/systemd-run.log"\nexit 0\n`);
  fs.mkdirSync(path.join(sb.dir, 'cache'));
  fs.writeFileSync(path.join(sb.dir, 'cache', 'old.pkg.tar.zst'), Buffer.alloc(300000));
  put('paccache', `#!/bin/bash\nprintf '%s\\n' "$*" >> "$STUB_LOG/paccache.log"\nrm -f "$WAPA_PKG_CACHE/old.pkg.tar.zst"\n`);
  sb.env = { ...process.env, PATH: `${sb.bin}:${process.env.PATH}`, STUB_LOG: sb.log, WAPA_STATE: path.join(sb.dir, 'state'),
    WAPA_LOCK: path.join(sb.dir, 'update.lock'), WAPA_ADMIN_LOCK: path.join(sb.dir, 'admin.lock'), WAPA_JF_KEY: path.join(sb.dir, 'jf.key'),
    WAPA_TOOLS_LOG: path.join(sb.dir, 'logs', 'admin-tools.log'), WAPA_PACMAN_LOCK: path.join(sb.dir, 'db.lck'),
    WAPA_PKG_CACHE: path.join(sb.dir, 'cache') };
  sb.toolsLog = () => { try { return fs.readFileSync(sb.env.WAPA_TOOLS_LOG, 'utf8'); } catch { return ''; } };
  sb.job = () => JSON.parse(fs.readFileSync(path.join(sb.dir, 'state', 'admin-job.json'), 'utf8'));
  return sb;
}
function tool(sb, line, headers = AS_ADMIN) {
  return run('bash', [path.join(root, 'system-trigger.sh')], sb.env, [`${line} HTTP/1.0`, 'Host: x', ...headers, '', ''].join('\r\n')).then(r => {
    const [head, ...rest] = r.out.split('\r\n\r\n');
    const body = rest.join('\r\n\r\n');
    return { status: Number(head.split(' ')[1]), body: body ? JSON.parse(body) : null };
  });
}
const runJob = (sb, ...args) => run('bash', [path.join(root, 'system-trigger.sh'), 'job', ...args], sb.env);

test('server tools answer only a named admin, and only fixed shapes with strict names', { skip: !shellOk }, async () => {
  const sb = toolsSandbox();
  assert.equal((await tool(sb, 'GET /tools/job', [])).status, 403, 'nobody named');
  assert.equal((await tool(sb, 'GET /tools/job', ['X-Wapa-User-Id: not-an-id'])).status, 403);
  assert.equal((await tool(sb, 'GET /tools/job')).body.state, 'none');
  for (const bad of ['GET /tools/pkg/search/-Syu', 'GET /tools/pkg/search/a;id', 'GET /tools/pkg/search/$(id)', 'GET /tools/pkg/info/Nginx',
    'GET /tools/pkg/info/-Qi', 'POST /tools/pkg/install/htop;reboot', 'POST /tools/pkg/install/`id`', 'POST /tools/pkg/remove/../x']) {
    assert.equal((await tool(sb, bad)).status, 400, bad);
  }
  for (const unknown of ['POST /tools/pkg/search/htop', 'GET /tools/pkg/install/htop', 'POST /tools/pkg/upgrade', 'GET /tools/shell']) {
    assert.equal((await tool(sb, unknown)).status, 404, unknown);
  }
  assert.doesNotMatch(sb.read('pacman'), /Syu|;|\$\(|`|Nginx|\.\./, 'nothing odd reached pacman');
  let r = await tool(sb, 'GET /tools/pkg/search/htop');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.results.map(x => [x.repo, x.name, x.installed, x.official]), [['extra', 'htop', true, true], ['chaotic-aur', 'htop-git', false, false]]);
  assert.match(sb.read('pacman'), /^-Ss -- htop$/m);
  r = await tool(sb, 'GET /tools/pkg/info/nginx');
  assert.equal(r.body.installed, true);
  assert.equal(r.body.protected, true);
  assert.deepEqual(r.body.fields[0], ['Name', 'nginx']);
  r = await tool(sb, 'GET /tools/pkg/info/htop');
  assert.equal(r.body.installed, false);
  assert.deepEqual(r.body.fields.find(f => f[0] === 'Optional Deps'), ['Optional Deps', 'lsof: open files, strace: attach']);
  assert.equal(r.body.fields.filter(f => f[0] === 'Repository').length, 1, 'only the first repository');
  r = await tool(sb, 'GET /tools/pkg/installed');
  assert.deepEqual(r.body.packages, [
    { name: 'nginx', version: '1.0-1', explicit: true, protected: true },
    { name: 'ncdu', version: '2.7-1', explicit: true, protected: false },
    { name: 'lua', version: '5.4-1', explicit: false, protected: false }]);
  assert.deepEqual((await tool(sb, 'GET /tools/pkg/orphans')).body, { orphans: [{ name: 'lua', version: '5.4-1' }] });
  // Decision D4: official repositories only.
  r = await tool(sb, 'POST /tools/pkg/install/aurish');
  assert.equal(r.status, 404);
  assert.match(r.body.error, /official/);
  assert.equal((await tool(sb, 'POST /tools/pkg/install/nothere')).status, 404);
  assert.equal(sb.read('systemd-run'), '', 'nothing started');
  assert.match(sb.toolsLog(), /\tboss\taaaa[0-9a-f]+\tsearch\thtop\tok$/m);
  assert.match(sb.toolsLog(), /\tinstall\taurish\trefused: not in the official repositories$/m);
});

test('server tools refuse to remove what wapa-box and the server stand on', { skip: !shellOk }, async () => {
  const sb = toolsSandbox();
  for (const name of ['nginx', 'jellyfin-server', 'transmission-cli', 'python', 'linux', 'linux-lts', 'linux-firmware', 'intel-ucode',
    'base', 'systemd', 'pacman', 'glibc', 'openssh', 'nvidia-utils']) {
    const r = await tool(sb, `POST /tools/pkg/remove/${name}`);
    assert.equal(r.status, 403, name);
    assert.equal(r.body.protected, true);
  }
  assert.equal(sb.read('systemd-run'), '');
  assert.match(sb.toolsLog(), /\tremove\tnginx\trefused: protected$/m);
  assert.equal((await tool(sb, 'POST /tools/pkg/remove/htop')).status, 404, 'not installed');
  // The job checks again, whoever starts it.
  fs.mkdirSync(path.join(sb.dir, 'state'));
  fs.writeFileSync(path.join(sb.dir, 'state', 'admin-job.json'), JSON.stringify({ id: '1700000000-1', state: 'queued', started: new Date().toISOString() }));
  const j = await runJob(sb, '1700000000-1', 'remove', 'nginx', TOOL_ADMIN, 'boss');
  assert.equal(j.code, 1);
  assert.equal(sb.job().state, 'failed');
  assert.match(sb.job().detail, /needed by wapa-box/);
  assert.doesNotMatch(sb.read('pacman'), /-Rns/);
  // Orphans: the protected one stays.
  fs.writeFileSync(path.join(sb.dir, 'state', 'admin-job.json'), JSON.stringify({ id: '1700000000-2', state: 'queued', started: new Date().toISOString() }));
  assert.equal((await runJob(sb, '1700000000-2', 'remove-orphans', '-', TOOL_ADMIN, 'boss')).code, 0);
  assert.match(sb.read('pacman'), /^-Rns --noconfirm --noprogressbar --color never -- lua$/m);
  assert.equal(sb.job().detail, 'Removed 1 orphan package');
  // Bad arguments never run anything.
  for (const args of [['1700000000-2', 'install', 'x;y', TOOL_ADMIN, 'boss'], ['1700000000-2', 'shell', '-', TOOL_ADMIN, 'boss'], ['x', 'clean', '-', TOOL_ADMIN, 'boss'], ['1700000000-2', 'clean', '-', 'nobody', 'boss']]) {
    assert.equal((await runJob(sb, ...args)).code, 2, args.join(' '));
  }
});

test('server tools run one action at a time, in the background, and log it', { skip: !shellOk }, async () => {
  const sb = toolsSandbox();
  let r = await tool(sb, 'POST /tools/pkg/install/htop');
  assert.equal(r.status, 202);
  const id = r.body.id;
  assert.match(id, /^\d{10,}-\d+$/);
  assert.equal(sb.read('systemd-run').trim().split('\n').length, 1);
  assert.match(sb.read('systemd-run'), new RegExp(`--unit=wapa-box-admin-job .* -- \\S+system-trigger\\.sh job ${id} install htop ${TOOL_ADMIN} boss$`, 'm'));
  assert.equal(sb.job().state, 'queued');
  // A second click while the first is starting, or another action, is turned away.
  assert.equal((await tool(sb, 'POST /tools/pkg/install/htop')).status, 409);
  assert.equal((await tool(sb, 'POST /tools/pkg/clean')).status, 409);
  assert.equal(sb.read('systemd-run').trim().split('\n').length, 1, 'still one');
  assert.match(sb.toolsLog(), /\tinstall\thtop\trefused: busy$/m);
  // The job itself (as systemd would run it).
  const j = await runJob(sb, id, 'install', 'htop', TOOL_ADMIN, 'boss');
  assert.equal(j.code, 0, j.out);
  assert.match(sb.read('pacman'), /^-S --needed --noconfirm --noprogressbar --color never -- htop$/m);
  assert.equal(sb.job().state, 'done');
  assert.equal(sb.job().by, 'boss');
  r = await tool(sb, 'GET /tools/job');
  assert.equal(r.body.detail, 'Installed htop');
  assert.match(r.body.log, /install htop \(by boss\)/);
  // A job that was replaced doesn't run.
  assert.equal((await runJob(sb, '1700000000-9', 'install', 'htop', TOOL_ADMIN, 'boss')).code, 1);
  // While one runs (it holds the lock), nothing else starts, and neither do updates.
  // (Its sleep holds the lock until it ends, so the test waits for that rather than killing it.)
  const holder = spawn('flock', [sb.env.WAPA_ADMIN_LOCK, 'sleep', '3']);
  const released = new Promise(ok => holder.once('exit', ok));
  await new Promise(ok => setTimeout(ok, 300));
  try {
    assert.equal((await tool(sb, 'POST /tools/pkg/remove/ncdu')).status, 409);
    assert.equal((await tool(sb, 'POST /tools/pkg/remove-orphans')).status, 409);
    assert.equal((await tool(sb, 'POST /update')).status, 409);
    assert.equal((await tool(sb, 'POST /update-wapa')).status, 409);
  } finally { await released; }
  // Free again: the cache cleaner says what it freed.
  r = await tool(sb, 'POST /tools/pkg/clean');
  assert.equal(r.status, 202);
  assert.equal((await runJob(sb, r.body.id, 'clean', '-', TOOL_ADMIN, 'boss')).code, 0);
  assert.match(sb.read('paccache'), /^-r -k2 --nocolor$/m);
  assert.match(sb.job().detail, /^Freed \d/);
  // pacman busy elsewhere: the job says so and runs nothing.
  fs.writeFileSync(sb.env.WAPA_PACMAN_LOCK, '');
  r = await tool(sb, 'POST /tools/pkg/remove/ncdu');
  const before = sb.read('pacman');
  assert.equal((await runJob(sb, r.body.id, 'remove', 'ncdu', TOOL_ADMIN, 'boss')).code, 1);
  assert.match(sb.job().detail, /lock file/);
  assert.equal(sb.read('pacman').slice(before.length).includes('-Rns'), false);
  // The log, newest first.
  const log = (await tool(sb, 'GET /tools/log')).body.entries;
  assert.deepEqual(log.slice(0, 2).map(e => [e.action, e.target, e.result.split(':')[0]]), [['remove', 'ncdu', 'failed'], ['remove', 'ncdu', 'started']]);
  assert.ok(log.every(e => e.by === 'boss'));
  assert.ok(log.some(e => e.action === 'install' && e.result === 'ok: Installed htop'));
});

test('the server tools log stays under its cap', { skip: !shellOk }, async () => {
  const sb = toolsSandbox();
  sb.env.WAPA_TOOLS_LOG_MAX = '2000';
  for (let i = 0; i < 40; i++) await tool(sb, `GET /tools/pkg/search/word${i}`);
  const text = sb.toolsLog();
  assert.ok(text.length <= 2000 + 200, `${text.length} bytes`);
  assert.match(text, /\tsearch\tword39\tok\n$/, 'the newest stays');
  assert.doesNotMatch(text, /\tword0\t/, 'the oldest went');
  assert.ok(text.split('\n').filter(Boolean).every(l => l.split('\t').length === 6), 'whole lines only');
});

// nginx in front of the server tools: home only, then the sign-in service's admin-and-two-factor
// answer; the admin it names (not whatever the browser sent) reaches the socket.
test('nginx passes the server tools on for admins with two-factor; from outside, packages only, as the sign-in service decides', { skip: !NGINX && 'nginx is not installed' }, async () => {
  const seen = [];
  const stub = http.createServer((req, res) => {
    const token = /^MediaBrowser .*Token="(\w+)"/.exec(req.headers.authorization || '')?.[1];
    if (req.url === '/auth/admin-tools') {
      if (!token) return res.writeHead(401).end();
      if (token !== 'boss2fa') return res.writeHead(403).end();
      return res.writeHead(204, { 'X-Wapa-User-Id': TOOL_ADMIN, 'X-Wapa-User': 'boss' }).end();
    }
    seen.push(`${req.method} ${req.url} ${req.headers['x-wapa-user-id']} ${req.headers['x-wapa-user']}`);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
  });
  await new Promise(r => stub.listen(0, '127.0.0.1', r));
  const port = stub.address().port;
  async function site(home, fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-nginx-'));
    fs.chmodSync(dir, 0o755);
    const listen = await freePort();
    let text = fs.readFileSync(path.join(root, 'nginx.conf'), 'utf8').split('\n').filter(l => !/#@(SEERR|SEERRJOBS|TR) /.test(l)).join('\n')
      .replace(/@PORT@/g, String(listen)).replace(/@ROOT@/g, dir)
      .replaceAll('http://unix:/run/wapa-box-trigger.sock:', `http://127.0.0.1:${port}`)
      .replaceAll('http://unix:/run/wapa-box-auth/auth.sock:', `http://127.0.0.1:${port}`);
    if (!home) text = text.replace('    127.0.0.0/8 1;\n', '');
    fs.writeFileSync(path.join(dir, 'site.conf'), text);
    const temp = ['client_body', 'proxy', 'fastcgi', 'uwsgi', 'scgi'].map(k => `${k}_temp_path ${path.join(dir, k)};`).join(' ');
    fs.writeFileSync(path.join(dir, 'nginx.conf'), `${process.getuid?.() === 0 ? 'user root root;' : ''}
pid ${dir}/nginx.pid;
error_log ${dir}/error.log;
events { worker_connections 64; }
http { access_log off; ${temp} include ${dir}/site.conf; }
`);
    const conf = path.join(dir, 'nginx.conf');
    const t = spawnSync(NGINX, ['-t', '-q', '-c', conf], { encoding: 'utf8' });
    assert.equal(t.status, 0, t.stderr);
    const ngx = spawn(NGINX, ['-c', conf, '-g', 'daemon off;'], { stdio: 'ignore' });
    const ask = (method, p, token, extra = {}) => new Promise((resolve, reject) => {
      const headers = { ...(token ? { Authorization: `MediaBrowser Client="wapa-box", Token="${token}"` } : {}), ...extra };
      const req = http.request({ host: '127.0.0.1', port: listen, path: p, method, headers }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject);
      req.end();
    });
    try {
      for (let i = 0; i < 50; i++) {
        if (await ask('GET', '/').then(() => true, () => false)) break;
        await new Promise(r => setTimeout(r, 100));
      }
      await fn(ask);
    } finally {
      ngx.kill('SIGQUIT');
      await new Promise(r => ngx.once('exit', r));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  try {
    await site(true, async ask => {
      for (const [method, p] of [['GET', '/status/tools/job'], ['POST', '/status/tools/pkg/install/htop'], ['GET', '/status/tools/log']]) {
        assert.equal(await ask(method, p), 401, `${p}: no sign-in`);
        assert.equal(await ask(method, p, 'user'), 403, `${p}: not an admin`);
        assert.equal(await ask(method, p, 'boss'), 403, `${p}: an admin without two-factor`);
      }
      assert.equal(seen.length, 0, 'nothing reached the socket');
      assert.equal(await ask('POST', '/status/tools/pkg/install/htop', 'boss2fa', { 'X-Wapa-User': 'mallory', 'X-Wapa-User-Id': 'f'.repeat(32) }), 200);
      assert.equal(await ask('GET', '/status/tools/pkg/search/media-player', 'boss2fa'), 200);
      assert.equal(await ask('POST', '/status/tools/pkg/remove-orphans', 'boss2fa'), 200);
      assert.deepEqual(seen, [`POST /tools/pkg/install/htop ${TOOL_ADMIN} boss`, `GET /tools/pkg/search/media-player ${TOOL_ADMIN} boss`,
        `POST /tools/pkg/remove-orphans ${TOOL_ADMIN} boss`]);
      for (const p of ['/status/tools/pkg/install/-rf', '/status/tools/pkg/install/a%20b', '/status/tools/pkg/install/a;b', '/status/tools/shell',
        '/status/tools/pkg/install/htop/x', '/status/tools/pkg/upgrade', '/status/tools/pkg/search/']) {
        await ask('POST', p, 'boss2fa');
      }
      assert.equal(seen.length, 3, 'other shapes never reach the socket');
    });
    await site(false, async ask => {
      // Packages ask the sign-in service, which lets a super admin who signed in again through
      // (the stand-in: boss2fa); the other tools stay home-only.
      assert.equal(await ask('POST', '/status/tools/pkg/install/htop', 'boss'), 403, 'not let through from away');
      assert.equal(seen.length, 3, 'nothing reached the socket');
      assert.equal(await ask('POST', '/status/tools/pkg/install/htop', 'boss2fa'), 200, 'a super admin signed in again');
      assert.equal(seen.length, 4);
      for (const p of ['/status/tools/shares', '/status/tools/drives', '/status/tools/wifi', '/status/tools/bluetooth', '/status/tools/vpn', '/status/tools/files/roots', '/status/system/perms']) {
        assert.equal(await ask('GET', p, 'boss2fa'), 404, `${p} stays home-only`);
      }
      assert.equal(seen.length, 4, 'nothing else reached the socket from away');
    });
  } finally {
    stub.close();
  }
});

// ---------- Who may do what (access.sh) ----------

test('access.sh asks Jellyfin with Authorization, whichever sign-in header the browser sent', { skip: !shellOk }, async () => {
  const sb = sandbox();
  // Like Jellyfin 10.11+ with legacy authorization off: only Authorization: MediaBrowser counts.
  const users = { admintok: { Id: 'a'.repeat(32), Policy: { IsAdministrator: true } }, usertok: { Id: 'b'.repeat(32), Policy: { IsAdministrator: false } }, mgrtok: { Id: 'c'.repeat(32), Policy: { IsAdministrator: false } } };
  const server = http.createServer((req, res) => {
    const token = /^MediaBrowser .*Token="(\w+)"/.exec(req.headers.authorization || '')?.[1];
    const user = req.headers['x-emby-authorization'] ? undefined : users[token];
    if (req.url !== '/Users/Me' || !user) return res.writeHead(401).end();
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(user));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const perms = path.join(sb.dir, 'permissions.json');
    fs.writeFileSync(perms, JSON.stringify({ users: { ['b'.repeat(32)]: 'view', ['c'.repeat(32)]: 'manage' } }));
    const env = { ...process.env, WAPA_JF: `http://127.0.0.1:${server.address().port}`, WAPA_PERMS: perms };
    const jf = t => `MediaBrowser Client="wapa-box", Device="Browser", DeviceId="d1", Version="1", Token="${t}"`;
    const ask = (p, ...headers) => run('bash', [path.join(root, 'access.sh')], env, [`GET ${p} HTTP/1.0`, ...headers, '', ''].join('\r\n'))
      .then(r => r.out.split('\r\n')[0] + ' ' + r.out.split('\r\n\r\n')[1]);
    assert.equal(await ask('/me', `Authorization: ${jf('admintok')}`), 'HTTP/1.0 200 OK {"admin":true,"downloads":"manage","seerr":"jobs"}');
    assert.equal(await ask('/me', `authorization:${jf('usertok')}`), 'HTTP/1.0 200 OK {"admin":false,"downloads":"view","seerr":"none"}');
    // The older header still works: it's passed on as Authorization.
    assert.equal(await ask('/check/downloads/view', `X-Emby-Authorization: ${jf('usertok')}`), 'HTTP/1.0 204 No Content ');
    assert.equal(await ask('/check/downloads/manage', `X-Emby-Authorization: ${jf('usertok')}`), 'HTTP/1.0 403 Forbidden ');
    // Managing says whether the account is a Jellyfin admin, for tr-filter.py (nginx passes it on).
    const head = (p, t) => run('bash', [path.join(root, 'access.sh')], env, [`GET ${p} HTTP/1.0`, `Authorization: ${jf(t)}`, '', ''].join('\r\n')).then(r => r.out);
    assert.match(await head('/check/downloads/manage', 'admintok'), /^HTTP\/1\.0 204 No Content\r\n(.*\r\n)*X-Wapa-Downloads: admin\r\n\r\n$/);
    assert.match(await head('/check/downloads/manage', 'mgrtok'), /^HTTP\/1\.0 204 No Content\r\n(.*\r\n)*X-Wapa-Downloads: manage\r\n\r\n$/);
    assert.doesNotMatch(await head('/check/downloads/view', 'mgrtok'), /X-Wapa-Downloads/);
    // Any signed-in account, with who it is, for the per-account services (saves, the TV).
    assert.match(await head('/check/account', 'usertok'), new RegExp(`^HTTP/1\\.0 204 No Content\r\n(.*\r\n)*X-Wapa-User-Id: ${'b'.repeat(32)}\r\nX-Wapa-User: ${'b'.repeat(32)}\r\n\r\n$`));
    assert.equal(await ask('/check/account'), 'HTTP/1.0 401 Unauthorized ');
    // Both: Authorization wins, whatever the order.
    assert.equal(await ask('/me', `Authorization: ${jf('usertok')}`, `X-Emby-Authorization: ${jf('admintok')}`), 'HTTP/1.0 200 OK {"admin":false,"downloads":"view","seerr":"none"}');
    assert.equal(await ask('/me', `X-Emby-Authorization: ${jf('admintok')}`, `Authorization: ${jf('usertok')}`), 'HTTP/1.0 200 OK {"admin":false,"downloads":"view","seerr":"none"}');
    assert.equal(await ask('/me'), 'HTTP/1.0 401 Unauthorized ');
    assert.equal(await ask('/me', `Authorization: ${jf('nobody')}`), 'HTTP/1.0 401 Unauthorized ');
  } finally {
    server.close();
  }
});

// ---------- Jellyseerr's jobs for trusted accounts (access.sh, system-trigger.sh, nginx) ----------

test('access.sh: Jellyseerr jobs for admins and accounts with the jobs level; from outside, two-factor too', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const A = 'a'.repeat(32), B = 'b'.repeat(32), C = 'c'.repeat(32), D = 'd'.repeat(32), E = 'e'.repeat(32);
  const users = {
    admintok: { Id: A, Name: 'Root Admin', Policy: { IsAdministrator: true } },
    jobstok: { Id: B, Name: 'Ines <b>\tx', Policy: { IsAdministrator: false } },
    reqtok: { Id: C, Name: 'Kenji', Policy: { IsAdministrator: false } },
    nonetok: { Id: D, Name: 'Guest', Policy: { IsAdministrator: false } },
    no2fatok: { Id: E, Name: 'Mika', Policy: { IsAdministrator: false } },
  };
  const tokenOf = h => /Token="(\w+)"/.exec(h || '')?.[1];
  const server = http.createServer((req, res) => {
    const user = users[tokenOf(req.headers.authorization)];
    if (req.url !== '/Users/Me' || !user) return res.writeHead(401).end();
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(user));
  });
  // The sign-in service on its socket: two-factor is on for everyone but Mika.
  const sock = path.join(sb.dir, 'auth.sock');
  const asked = [];
  const auth = http.createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    res.writeHead(req.url === '/auth/session' && tokenOf(req.headers.authorization) !== 'no2fatok' ? 204 : 401).end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  await new Promise(r => auth.listen(sock, r));
  try {
    const perms = path.join(sb.dir, 'permissions.json');
    fs.writeFileSync(perms, JSON.stringify({ default: 'view', users: {}, seerr: { [B]: 'jobs', [C]: 'requests', [D]: 'bogus', [E]: 'jobs' } }));
    const env = { ...process.env, WAPA_JF: `http://127.0.0.1:${server.address().port}`, WAPA_PERMS: perms, WAPA_AUTH_SOCK: sock };
    const jf = t => `Authorization: MediaBrowser Client="wapa-box", Token="${t}"`;
    const ask = (p, ...headers) => run('bash', [path.join(root, 'access.sh')], env, [`GET ${p} HTTP/1.0`, ...headers, '', ''].join('\r\n'))
      .then(r => {
        const [head, body] = r.out.split('\r\n\r\n');
        return { status: head.split('\r\n')[0], user: /\r\nX-Wapa-User: ([^\r]*)/.exec(head)?.[1], body };
      });
    const home = 'X-Wapa-Home: 1', away = 'X-Wapa-Home: 0';
    assert.equal((await ask('/me', jf('jobstok'))).body, '{"admin":false,"downloads":"view","seerr":"jobs"}');
    assert.equal((await ask('/me', jf('reqtok'))).body, '{"admin":false,"downloads":"view","seerr":"requests"}');
    assert.equal((await ask('/me', jf('nonetok'))).body, '{"admin":false,"downloads":"view","seerr":"none"}', 'an unknown level is none');
    // At home: the level decides. The name goes along for nginx's log, in plain characters only.
    let r = await ask('/check/seerr/jobs', jf('admintok'), home);
    assert.deepEqual([r.status, r.user], ['HTTP/1.0 204 No Content', 'Root Admin']);
    r = await ask('/check/seerr/jobs', jf('jobstok'), home);
    assert.deepEqual([r.status, r.user], ['HTTP/1.0 204 No Content', 'Ines _b__x']);
    assert.equal((await ask('/check/seerr/jobs', jf('reqtok'), home)).status, 'HTTP/1.0 403 Forbidden', 'manage requests is not jobs');
    assert.equal((await ask('/check/seerr/jobs', jf('nonetok'), home)).status, 'HTTP/1.0 403 Forbidden');
    assert.equal((await ask('/check/seerr/jobs', home)).status, 'HTTP/1.0 401 Unauthorized');
    assert.equal((await ask('/check/seerr/jobs', jf('nobody'), home)).status, 'HTTP/1.0 401 Unauthorized');
    assert.equal(asked.length, 0, 'at home the sign-in service is not asked');
    // From outside (or when nginx doesn't say): the sign-in service must also agree.
    assert.equal((await ask('/check/seerr/jobs', jf('jobstok'), away)).status, 'HTTP/1.0 204 No Content');
    assert.equal((await ask('/check/seerr/jobs', jf('no2fatok'), away)).status, 'HTTP/1.0 401 Unauthorized', 'no two-factor from outside');
    assert.equal((await ask('/check/seerr/jobs', jf('no2fatok'))).status, 'HTTP/1.0 401 Unauthorized', 'no header counts as outside');
    assert.equal((await ask('/check/seerr/jobs', jf('no2fatok'), 'X-Wapa-Home: 1x')).status, 'HTTP/1.0 401 Unauthorized');
    assert.equal((await ask('/check/seerr/jobs', jf('reqtok'), away)).status, 'HTTP/1.0 403 Forbidden');
    assert.ok(asked.every(a => a === 'GET /auth/session'), asked.join());
    // Nothing else is answered.
    assert.equal((await ask('/check/seerr/jobs/x', jf('admintok'), home)).status, 'HTTP/1.0 404 Not Found');
    assert.equal((await ask('/check/seerr/requests', jf('admintok'), home)).status, 'HTTP/1.0 404 Not Found');
  } finally {
    server.close();
    auth.close();
  }
});

test('system-trigger.sh keeps Jellyseerr levels next to the download levels, in fixed shapes only', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const B = 'b'.repeat(32);
  let r = await trigger(sb, 'GET /perms');
  assert.deepEqual(r.body, { default: 'none', users: {}, seerr: {} });
  await trigger(sb, `POST /perms/${B}/manage`);
  r = await trigger(sb, `POST /perms/seerr/${B}/jobs`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { default: 'none', users: { [B]: 'manage' }, seerr: { [B]: 'jobs' } });
  r = await trigger(sb, `POST /perms/${B}/view`);
  assert.deepEqual(r.body.seerr, { [B]: 'jobs' }, 'a download level keeps the Jellyseerr level');
  r = await trigger(sb, 'POST /perms/default/manage');
  assert.deepEqual(r.body.seerr, { [B]: 'jobs' });
  for (const bad of [`POST /perms/seerr/${B}/manage`, `POST /perms/seerr/${B}/admin`, 'POST /perms/seerr/default/jobs', `POST /perms/seerr/${B.slice(1)}/jobs`, `GET /perms/seerr/${B}/jobs`, `POST /perms/seerr/${B}/jobs/x`]) {
    assert.equal((await trigger(sb, bad)).status, 404, bad);
  }
  r = await trigger(sb, `POST /perms/seerr/${B}/none`);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(sb.dir, 'state', 'permissions.json'), 'utf8')), { default: 'manage', users: { [B]: 'view' }, seerr: { [B]: 'none' } });
});

test('install.sh: the jobs route only for a Jellyseerr here, its key kept root-only, and the levels survive a rerun', () => {
  const src = fs.readFileSync(path.join(root, 'install.sh'), 'utf8');
  assert.match(src, /if \[\[ \$SEERR_URL =~ \^http:\/\/\(127\\\.0\\\.0\\\.1\|localhost\)\(:\[0-9\]\{1,5\}\)\?\$ \]\]; then/);
  assert.match(src, /seerr_lines\+=\(-e "s\|#@SEERRJOBS \|\|" -e "s\|@SEERR_KEY@\|\$seerr_key\|g"\)/);
  assert.match(src, /seerr_lines\+=\(-e '\/#@SEERRJOBS \/d'\)/);
  assert.match(src, /^if \[\[ -n \$TR_AUTH \|\| -n \$seerr_key \]\]; then chmod 600 "\$SITE"; else chmod 644 "\$SITE"; fi$/m);
  assert.match(src, /'\{default: \$l, users: \(\.users \/\/ \{\}\), seerr: \(\.seerr \/\/ \{\}\)\}'/);
  assert.match(src, /^ExecStart=\/usr\/lib\/wapa-box\/access\n(?:.*\n){1,8}SupplementaryGroups=wapa-auth$/m);
});

// nginx.conf with Jellyseerr's jobs route on, in a real nginx: access.sh, the sign-in service,
// Jellyseerr, Jellyfin's admin check and the trigger socket are played by one stand-in.
test('nginx passes Jellyseerr jobs on with the API key, only in their fixed shapes, and logs who did what', { skip: !NGINX && 'nginx is not installed' }, async () => {
  const seen = [];   // what reached Jellyseerr
  const checks = [];
  const levels = { admin: 'Root', trusted: 'Ines', user: null };
  const stub = http.createServer((req, res) => {
    const token = /^MediaBrowser .*Token="(\w+)"/.exec(req.headers.authorization || '')?.[1];
    if (req.url === '/Repositories') return res.writeHead(!token ? 401 : token === 'admin' ? 200 : 403).end('[]');
    if (req.url === '/check/seerr/jobs') {
      checks.push({ home: req.headers['x-wapa-home'], method: req.method });
      if (!token) return res.writeHead(401).end();
      return levels[token] ? res.writeHead(204, { 'X-Wapa-User': levels[token] }).end() : res.writeHead(403).end();
    }
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, body, headers: req.headers });
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
    });
  });
  await new Promise(r => stub.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-nginx-'));
  fs.chmodSync(dir, 0o755);
  const port = await freePort();
  const at = `http://127.0.0.1:${stub.address().port}`;
  const KEY = 'c2VlcnIta2V5LWZvci10ZXN0cw==';
  const site = fs.readFileSync(path.join(root, 'nginx.conf'), 'utf8').split('\n').filter(l => !/#@TR /.test(l))
    .map(l => l.replace('#@SEERRJOBS ', '').replace('#@SEERR ', '')).join('\n')
    .replace(/@PORT@/g, String(port)).replace(/@ROOT@/g, dir).replaceAll('@SEERR_URL@', at).replaceAll('@SEERR_KEY@', KEY)
    .replaceAll('http://unix:/run/wapa-box-trigger.sock:', at)
    .replaceAll('http://unix:/run/wapa-box-access.sock:', at)
    .replaceAll('http://unix:/run/wapa-box-auth/auth.sock:', at)
    .replaceAll('/var/lib/wapa-box/seerr-jobs.log', path.join(dir, 'seerr-jobs.log'))
    .replaceAll('http://127.0.0.1:8096/Repositories', `${at}/Repositories`);
  assert.doesNotMatch(site, /@(PORT|ROOT|SEERR_URL|SEERR_KEY)@/, 'every placeholder filled');
  fs.writeFileSync(path.join(dir, 'site.conf'), site);
  fs.writeFileSync(path.join(dir, 'index.html'), 'wapa-box');
  const temp = ['client_body', 'proxy', 'fastcgi', 'uwsgi', 'scgi'].map(k => `${k}_temp_path ${path.join(dir, k)};`).join(' ');
  fs.writeFileSync(path.join(dir, 'nginx.conf'), `${process.getuid?.() === 0 ? 'user root root;' : ''}
pid ${dir}/nginx.pid;
error_log ${dir}/error.log;
events { worker_connections 64; }
http { access_log off; ${temp} include ${dir}/site.conf; }
`);
  const conf = path.join(dir, 'nginx.conf');
  const t = spawnSync(NGINX, ['-t', '-q', '-c', conf], { encoding: 'utf8' });
  assert.equal(t.status, 0, t.stderr);
  const ngx = spawn(NGINX, ['-c', conf, '-g', 'daemon off;'], { stdio: 'ignore' });
  const ask = (method, p, token, extra = {}) => new Promise((resolve, reject) => {
    const headers = { ...extra, ...(token ? { Authorization: `MediaBrowser Client="wapa-box", Token="${token}"` } : {}) };
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers }, res => {
      let b = '';
      res.on('data', d => { b += d; });
      res.on('end', () => resolve({ status: res.statusCode, body: b, type: res.headers['content-type'] }));
    });
    req.on('error', reject);
    req.end(extra.body);
  });
  try {
    for (let i = 0; i < 50; i++) {
      if (await ask('GET', '/').then(() => true, () => false)) break;
      await new Promise(r => setTimeout(r, 100));
    }
    const J = '/seerr-jobs/settings/jobs';
    // Refused by the check: nothing reaches Jellyseerr.
    assert.equal((await ask('GET', J)).status, 401);
    assert.equal((await ask('GET', J, 'user')).status, 403);
    assert.equal((await ask('POST', `${J}/sonarr-scan/run`, 'user')).status, 403);
    assert.equal(seen.length, 0);
    assert.ok(checks.length && checks.every(c => c.home === '1' && c.method === 'GET'), JSON.stringify(checks));

    // Allowed: Jellyseerr gets its API key and nothing of the browser's sign-in, or the browser's
    // attempt to act as another Jellyseerr user.
    const sneaky = { 'X-Api-User': '7', 'X-Api-Key': 'mine', 'X-Wapa-Home': '0', Cookie: 'XSRF-TOKEN=t1; connect.sid=s1', 'X-XSRF-TOKEN': 't1' };
    let r = await ask('GET', J, 'trusted', sneaky);
    assert.equal(r.status, 200);
    assert.equal(r.body, '{"ok":true}');
    let s = seen.at(-1);
    assert.deepEqual([s.method, s.url, s.headers['x-api-key']], ['GET', '/api/v1/settings/jobs', KEY]);
    for (const h of ['authorization', 'x-api-user', 'x-emby-authorization']) assert.equal(s.headers[h], undefined, h);
    assert.equal(checks.at(-1).home, '1', "the browser can't say where it is");
    r = await ask('POST', `${J}/sonarr-scan/run`, 'trusted', sneaky);
    s = seen.at(-1);
    assert.deepEqual([r.status, s.method, s.url, s.body, s.headers['x-api-key'], s.headers['x-api-user']], [200, 'POST', '/api/v1/settings/jobs/sonarr-scan/run', '', KEY, undefined]);
    assert.equal(s.headers['x-xsrf-token'], 't1', "Jellyseerr's CSRF header goes along");
    assert.equal(s.headers.cookie, 'XSRF-TOKEN=t1; connect.sid=s1');
    r = await ask('POST', `${J}/jellyfin-full-scan/cancel`, 'admin');
    assert.equal(seen.at(-1).url, '/api/v1/settings/jobs/jellyfin-full-scan/cancel');
    // A new schedule: from the address, as a body nginx makes; the browser's own body is dropped.
    r = await ask('POST', `${J}/sonarr-scan/schedule/0_*/5_*_*_*_*`, 'trusted', { 'Content-Type': 'application/json', body: '{"schedule":"2030-01-01"}' });
    s = seen.at(-1);
    assert.deepEqual([r.status, s.url, s.headers['content-type']], [200, '/api/v1/settings/jobs/sonarr-scan/schedule', 'application/json']);
    assert.deepEqual(JSON.parse(s.body), { schedule: '0 */5 * * * *' });
    await ask('POST', `${J}/radarr-scan/schedule/0_0_4_29_2_*`, 'admin');
    assert.deepEqual(JSON.parse(seen.at(-1).body), { schedule: '0 0 4 29 2 *' });
    await ask('POST', `${J}/process-blocklisted-tags/schedule/0_30_1_*/7_*_1-5,0`, 'admin');
    assert.deepEqual(JSON.parse(seen.at(-1).body), { schedule: '0 30 1 */7 * 1-5,0' });
    const reached = seen.length;

    // Every other shape is refused before the check, and never reaches Jellyseerr.
    for (const [method, p] of [
      ['POST', J], ['GET', `${J}/sonarr-scan/run`], ['DELETE', `${J}/sonarr-scan/run`], ['PUT', `${J}/sonarr-scan/schedule/0_0_3_*_*_*`],
      ['POST', `${J}/Sonarr-Scan/run`], ['POST', `${J}/sonarr_scan/run`], ['POST', `${J}/sonarr-scan/run/x`], ['POST', `${J}/sonarr-scan/delete`],
      ['POST', `${J}/sonarr-scan/schedule`], ['POST', `${J}/sonarr-scan/schedule/0_0_3_*_*`], ['POST', `${J}/sonarr-scan/schedule/0_0_3_*_*_*_*`],
      ['POST', `${J}/sonarr-scan/schedule/0_0_3_*_*_MON`], ['POST', `${J}/sonarr-scan/schedule/0_0_3_*_*_%22`], ['POST', `${J}/sonarr-scan/schedule/0_0_3_*_*_*%20`],
      ['GET', '/seerr-jobs/settings/main'], ['GET', '/seerr-jobs/settings/cache'], ['POST', '/seerr-jobs/settings/cache/tmdb/flush'],
      ['GET', '/seerr-jobs/settings/jobs/../main'], ['GET', '/seerr-jobs/user'], ['GET', '/seerr-jobs/'], ['POST', `${J}/${'a'.repeat(65)}/run`],
    ]) {
      const res = await ask(method, p, 'admin');
      assert.ok(res.status === 404 || res.status === 405 || res.status === 403, `${method} ${p}: ${res.status}`);
    }
    assert.equal(seen.length, reached, 'nothing else reached Jellyseerr');

    // The log: who, which job, what, the schedule, the answer. Not the list reads. Refused tries
    // are written down too, without a name.
    const lines = fs.readFileSync(path.join(dir, 'seerr-jobs.log'), 'utf8').trim().split('\n').map(l => l.split('\t').slice(1));
    assert.ok(lines.some(l => l[1] === 'sonarr-scan' && l[4] === '403' && ['', '-'].includes(l[0])), 'a refused run');
    const log = lines.filter(l => l[4] === '200');
    assert.deepEqual(log, [
      ['Ines', 'sonarr-scan', 'run', '', '200'],
      ['Root', 'jellyfin-full-scan', 'cancel', '', '200'],
      ['Ines', 'sonarr-scan', 'schedule', '0 */5 * * * *', '200'],
      ['Root', 'radarr-scan', 'schedule', '0 0 4 29 2 *', '200'],
      ['Root', 'process-blocklisted-tags', 'schedule', '0 30 1 */7 * 1-5,0', '200'],
    ]);

    // The Accounts page sets the level through the trigger socket, for admins only.
    const B = 'b'.repeat(32);
    assert.equal((await ask('POST', `/status/system/perms/seerr/${B}/jobs`, 'trusted')).status, 403);
    const before = seen.length;
    assert.equal((await ask('POST', `/status/system/perms/seerr/${B}/jobs`, 'admin')).status, 200);
    assert.equal(seen.at(-1).url, `/perms/seerr/${B}/jobs`);
    for (const p of [`/status/system/perms/seerr/${B}/manage`, '/status/system/perms/seerr/default/jobs', `/status/system/perms/seerr/${B}/jobs/x`]) {
      await ask('POST', p, 'admin');
    }
    assert.equal(seen.length, before + 1, 'other shapes never reach the socket');
  } finally {
    ngx.kill('SIGQUIT');
    await new Promise(r => ngx.once('exit', r));
    stub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- Update wapa-box alone (system-update.sh wapa) ----------

function runWapaUpdate(r, extra = {}) {
  const { sb, d } = r;
  const state = path.join(d, 'su-state');
  fs.writeFileSync(path.join(sb.bin, 'pacman'), `#!/bin/bash
printf '%s\\n' "$*" >> "$STUB_LOG/pacman.log"
if [[ $1 == -T ]]; then shift; for p in "$@"; do [[ " \${STUB_MISSING:-} " == *" $p "* ]] && echo "$p"; done; [[ -z \${STUB_MISSING:-} ]] || exit 127; fi
exit 0`, { mode: 0o755 });
  fs.writeFileSync(path.join(d, 'check'), '#!/bin/bash\necho checked >> "$STUB_LOG/check.log"\n', { mode: 0o755 });
  // The clone's install.sh is autoRepo's one line, so installing it does nothing.
  const env = { ...process.env, PATH: `${sb.bin}:${process.env.PATH}`, STUB_LOG: sb.log, HOME: d, WAPA_SRC: r.clone, WAPA_STATE: state,
    WAPA_CHECK: path.join(d, 'check'), WAPA_GPU_TOOL: '/bin/true', WAPA_LOCK: path.join(d, 'update.lock'), WAPA_MODULES: '/nonexistent', ...extra };
  return run('bash', [path.join(root, 'system-update.sh'), 'wapa'], env).then(res => ({
    ...res, status: JSON.parse(fs.readFileSync(path.join(state, 'system-update.json'), 'utf8')), head: r.git(['rev-parse', 'HEAD']),
  }));
}

test('system-update.sh wapa: pulls and installs wapa-box alone, nothing of Arch', { skip: !shellOk }, async () => {
  const r = autoRepo();
  const res = await runWapaUpdate(r);
  assert.equal(res.code, 0, res.out);
  assert.equal(res.head, r.B, 'pulled');
  assert.equal(res.status.mode, 'wapa');
  assert.equal(res.status.state, 'done');
  assert.deepEqual(res.status.steps.map(s => [s.name, s.state]), [['wapa-box', 'done'], ['Check for updates', 'done']]);
  assert.match(res.status.steps[0].detail, /Up to date at "Player: chapter list"/);
  assert.doesNotMatch(r.sb.read('pacman'), /-S/, 'no packages installed or updated');
  assert.equal(r.sb.read('check'), 'checked\n');
});

test('system-update.sh wapa: stops before pulling when the new version needs packages', { skip: !shellOk }, async () => {
  const r = autoRepo({ newPackages: 'jellyfin-server nginx jq newpkg' });
  const res = await runWapaUpdate(r, { STUB_MISSING: 'newpkg' });
  assert.notEqual(res.code, 0);
  assert.equal(res.head, r.A, 'not pulled');
  assert.equal(res.status.state, 'failed');
  assert.match(res.status.steps[0].detail, /needs packages that aren't installed yet \(newpkg\).*Run all updates instead/);
});

test('system-update.sh wapa with WAPA_NO_PULL installs the clone as it is, and waits its turn', { skip: !shellOk }, async () => {
  const r = autoRepo();
  let res = await runWapaUpdate(r, { WAPA_NO_PULL: '1', WAPA_UPDATE_BY: 'auto' });
  assert.equal(res.code, 0, res.out);
  assert.equal(res.head, r.A, 'not pulled');
  assert.equal(res.status.by, 'auto');
  assert.equal(res.status.steps[0].state, 'done');
  // While another update holds the lock, it leaves that one's progress alone.
  const holder = spawn('flock', [path.join(r.d, 'update.lock'), 'sleep', '5']);
  await new Promise(ok => setTimeout(ok, 300));
  try {
    const before = fs.readFileSync(path.join(r.d, 'su-state', 'system-update.json'), 'utf8');
    res = await runWapaUpdate(r);
    assert.notEqual(res.code, 0);
    assert.match(res.out, /Another update is running/);
    assert.equal(fs.readFileSync(path.join(r.d, 'su-state', 'system-update.json'), 'utf8'), before);
    assert.equal(res.head, r.A);
  } finally { holder.kill(); }
});

// ---------- install.sh: the firewall doesn't lock out whoever is installing ----------

// install.sh's Firewall section itself (with say, warn, die, and home_subnets from the same file),
// run on its own with its files in the sandbox: the rules, the unit, and /etc/wapa-box.conf as the
// installer has just written it. nft, systemctl, pacman, ip, who, and ss are stubs; this machine is
// on 192.168.3.0/24. who prints STUB_WHO_M for "who -m" and STUB_WHO otherwise; ss prints STUB_SS.
const havePython = (process.env.PATH || '').split(':').some(d => fs.existsSync(path.join(d, 'python3')));
function firewall(sb, env = {}) {
  const src = fs.readFileSync(path.join(root, 'install.sh'), 'utf8');
  const piece = re => { const m = re.exec(src); assert.ok(m, `install.sh has ${re}`); return m[0]; };
  const section = piece(/^# -{10} Firewall -{10}$[\s\S]*?(?=^# -{10} Services -{10}$)/m);
  assert.match(section, /ssh_peers\(\) \{/, 'the check is part of the Firewall section');
  const etc = path.join(sb.dir, 'etc');
  const units = path.join(sb.dir, 'units');
  fs.mkdirSync(units, { recursive: true });
  const conf = path.join(sb.dir, 'wapa-box.conf');
  const wanted = env.FIREWALL || 'off';
  fs.writeFileSync(conf, `PORT=8080\nFIREWALL=${wanted}\nHTTPS=off\n${env.HOME_NETS ? `HOME_NETS=${env.HOME_NETS}\n` : ''}`);
  const stub = (name, body) => fs.writeFileSync(path.join(sb.bin, name), `#!/bin/bash\nprintf '%s\\n' "$*" >> "$STUB_LOG/${name}.log"\n${body}\n`, { mode: 0o755 });
  stub('nft', 'exit 0');
  stub('ip', 'if [[ "$*" == *"-4 route"* ]]; then echo "192.168.3.0/24 dev eth0 proto kernel scope link src 192.168.3.5"; fi');
  stub('who', 'if [[ ${1:-} == -m ]]; then printf "%s" "${STUB_WHO_M:-}"; else printf "%s" "${STUB_WHO:-}"; fi');
  stub('ss', 'printf "%s" "${STUB_SS:-}"');
  const script = path.join(sb.dir, 'firewall-section.sh');
  fs.writeFileSync(script, [
    'set -euo pipefail',
    piece(/^say\(\) \{.*\}$/m), piece(/^warn\(\) \{.*\}$/m), piece(/^die\(\) \{\n[\s\S]*?\n\}$/m), piece(/^home_subnets\(\) \{\n[\s\S]*?\n\}$/m),
    `CONF=${conf}`, 'PORT=8080', 'SEERR_URL=', 'HTTPS=off',
    'FIREWALL=${FIREWALL:-off}', 'HOME_NETS=${HOME_NETS:-}', 'home_nets=${HOME_NETS:-$(home_subnets)}',
    section.replaceAll('/etc/wapa-box/', `${etc}/wapa-box/`).replaceAll('/etc/wapa-box\n', `${etc}/wapa-box\n`).replaceAll('/etc/systemd/system/', `${units}/`),
  ].join('\n'));
  const clean = { ...process.env, PATH: `${sb.bin}:${process.env.PATH}`, STUB_LOG: sb.log, STUB_UNITS: '' };
  for (const v of ['SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY', 'SUDO_USER', 'WAPA_SSH_PEER', 'FIREWALL', 'FIREWALL_FORCE', 'HOME_NETS']) delete clean[v];
  return run('bash', [script], { ...clean, ...env }).then(r => ({
    ...r,
    saved: /^FIREWALL=(.*)$/m.exec(fs.readFileSync(conf, 'utf8'))[1],
    rules: (() => { try { return fs.readFileSync(path.join(etc, 'wapa-box', 'firewall.nft'), 'utf8'); } catch { return null; } })(),
    unit: fs.existsSync(path.join(units, 'wapa-box-firewall.service')),
    loaded: /^restart wapa-box-firewall\.service$/m.test(sb.read('systemctl')),
  }));
}
const fwSkip = (!shellOk || !havePython) && 'needs bash, jq, curl, git, and python3 on Linux';

test('install.sh firewall: an SSH session from inside the home network, and the firewall goes on', { skip: fwSkip }, async () => {
  const sb = sandbox();
  const r = await firewall(sb, { FIREWALL: 'on', WAPA_SSH_PEER: '192.168.3.20' });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Firewall on: from home 192\.168\.3\.0\/24 fe80::\/10, ports 22,8080/);
  assert.doesNotMatch(r.out, /warning/);
  assert.equal(r.saved, 'on');
  assert.ok(r.unit && r.loaded, 'the unit is written and started');
  assert.match(r.rules, /set home4 \{ type ipv4_addr; flags interval; elements = \{ 192\.168\.3\.0\/24 \} \}/);
  assert.match(sb.read('nft'), /^-c -f \S+firewall\.nft$/m);
});

test('install.sh firewall: Samba (445) only from home, and only with --with-samba', { skip: fwSkip }, async () => {
  let sb = sandbox();
  let r = await firewall(sb, { FIREWALL: 'on', WAPA_SSH_PEER: '192.168.3.20', HOME_NETS: '192.168.3.0/24 fd00:1::/64', WITH_SAMBA: 'yes' });
  assert.equal(r.code, 0, r.out);
  assert.match(r.rules, /^ +ip saddr @home4 tcp dport \{ 22,8080,445 \} accept$/m);
  assert.match(r.rules, /^ +ip6 saddr @home6 tcp dport \{ 22,8080,445 \} accept$/m);
  assert.equal(r.rules.match(/445/g).length, 2, 'nowhere else');
  assert.doesNotMatch(r.rules.split('\n').filter(l => !/saddr @home[46]/.test(l)).join('\n'), /445/);
  sb = sandbox();
  r = await firewall(sb, { FIREWALL: 'on', WAPA_SSH_PEER: '192.168.3.20' });
  assert.doesNotMatch(r.rules, /445/, 'without Samba, no 445');
});

test('install.sh firewall: an SSH session from outside the home network, and the firewall stays off', { skip: fwSkip }, async () => {
  const sb = sandbox();
  // The mistake from the VM test: a test range saved as HOME_NETS, and the owner on SSH from their PC.
  let r = await firewall(sb, { FIREWALL: 'on', HOME_NETS: '10.99.0.0/24', WAPA_SSH_PEER: '192.168.3.20' });
  assert.equal(r.code, 0, `the rest of the install carries on: ${r.out}`);
  assert.match(r.out, /warning:.* Leaving the firewall off: there's an SSH session from 192\.168\.3\.20, which isn't in the home network the firewall would let in \(10\.99\.0\.0\/24\)/);
  assert.match(r.out, /sudo HOME_NETS="a\.b\.c\.d\/nn" FIREWALL=on \.\/install\.sh/);
  assert.match(r.out, /sudo FIREWALL=on FIREWALL_FORCE=1 \.\/install\.sh/);
  assert.equal(r.saved, 'off', 'saved as off, so the next run or an update does not turn it on either');
  assert.ok(!r.unit && !r.loaded && r.rules === null, 'nothing of the firewall was written or started');
  assert.equal(sb.read('nft'), '', 'nft was never run');
  assert.doesNotMatch(r.out, /Firewall on/);
  // A firewall from an earlier run goes too, so "off" in the settings is what the machine has.
  const sb2 = sandbox();
  fs.mkdirSync(path.join(sb2.dir, 'units'));
  fs.writeFileSync(path.join(sb2.dir, 'units', 'wapa-box-firewall.service'), '[Unit]\n');
  r = await firewall(sb2, { FIREWALL: 'on', WAPA_SSH_PEER: '203.0.113.9' });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Leaving the firewall off: there's an SSH session from 203\.0\.113\.9/);
  assert.match(r.out, /Firewall off \(wapa-box's table removed\)/);
  assert.equal(r.saved, 'off');
  assert.ok(!r.unit);
  assert.match(sb2.read('systemctl'), /^disable --now wapa-box-firewall\.service$/m);
});

test('install.sh firewall: FIREWALL_FORCE=1 turns it on whatever the SSH session', { skip: fwSkip }, async () => {
  const sb = sandbox();
  const r = await firewall(sb, { FIREWALL: 'on', FIREWALL_FORCE: '1', HOME_NETS: '10.99.0.0/24', WAPA_SSH_PEER: '192.168.3.20' });
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /Leaving the firewall off/);
  assert.match(r.out, /Firewall on: from home 10\.99\.0\.0\/24/);
  assert.equal(r.saved, 'on');
  assert.ok(r.unit && r.loaded);
});

test('install.sh firewall: with nobody on SSH it goes on', { skip: fwSkip }, async () => {
  // who and ss have nothing to say (the server's own screen, or the System page).
  let sb = sandbox();
  let r = await firewall(sb, { FIREWALL: 'on' });
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /warning/);
  assert.equal(r.saved, 'on');
  assert.ok(r.unit && r.loaded);
  assert.match(sb.read('who'), /^-m$/m, 'it looked for a session');
  assert.match(sb.read('ss'), /sport = :22/);
  // A local login and a tmux window aren't SSH sessions.
  sb = sandbox();
  r = await firewall(sb, { FIREWALL: 'on', SUDO_USER: 'alex', STUB_WHO: 'alex     tty1         2026-12-02 09:00\nalex     pts/3        2026-12-02 09:05 (tmux(812).%0)\nalex     :0           2026-12-02 09:05 (:0)\n' });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.saved, 'on');
  // FIREWALL=off never asks.
  sb = sandbox();
  r = await firewall(sb, { FIREWALL: 'off', WAPA_SSH_PEER: '203.0.113.9' });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.out, '');
  assert.equal(r.saved, 'off');
});

test('install.sh firewall: the SSH session is found without SSH_CONNECTION, as under sudo', { skip: fwSkip }, async () => {
  const cases = [
    // [what, the environment, the address it should name, or null when the firewall goes on]
    ['SSH_CONNECTION, when sudo kept it', { SSH_CONNECTION: '203.0.113.9 50022 192.168.3.5 22' }, '203.0.113.9'],
    ['who -m: this terminal', { STUB_WHO_M: 'alex     pts/0        2026-12-02 10:00 (203.0.113.9)\n' }, '203.0.113.9'],
    ['who: the sessions of the user who ran sudo', { SUDO_USER: 'alex', STUB_WHO: 'kid      pts/1        2026-12-02 10:00 (198.51.100.4)\nalex     pts/0        2026-12-02 10:00 (203.0.113.9)\n' }, '203.0.113.9'],
    ['who: at home', { SUDO_USER: 'alex', STUB_WHO: 'alex     pts/0        2026-12-02 10:00 (192.168.3.20)\n' }, null],
    ['ss: connections to port 22', { STUB_SS: '0      0      192.168.3.5:22     192.168.3.20:51234\n0      0      192.168.3.5:22     203.0.113.9:40000\n' }, '203.0.113.9'],
    ['ss: IPv6 with a zone, and IPv4 written as IPv6', { STUB_SS: '0      0      [fe80::5%eth0]:22     [fe80::abcd%eth0]:51234\n0      0      [::ffff:192.168.3.5]:22     [::ffff:192.168.3.20]:40000\n' }, null],
    ['this machine itself (an SSH tunnel)', { WAPA_SSH_PEER: '127.0.0.1' }, null],
    ['an IPv6 home network', { HOME_NETS: '192.168.3.0/24 fd12:3456::/64', WAPA_SSH_PEER: 'fd12:3456::20' }, null],
    ['IPv6 from elsewhere', { HOME_NETS: '192.168.3.0/24 fd12:3456::/64', WAPA_SSH_PEER: '2001:db8::1' }, '2001:db8::1'],
  ];
  for (const [what, env, outside] of cases) {
    const sb = sandbox();
    const r = await firewall(sb, { FIREWALL: 'on', ...env });
    assert.equal(r.code, 0, `${what}: ${r.out}`);
    if (outside) {
      assert.ok(r.out.includes(`Leaving the firewall off: there's an SSH session from ${outside}, `), `${what}: ${r.out}`);
      assert.equal(r.saved, 'off', what);
      assert.ok(!r.loaded, what);
    } else {
      assert.doesNotMatch(r.out, /Leaving the firewall off/, what);
      assert.equal(r.saved, 'on', what);
      assert.ok(r.loaded, what);
    }
  }
});

test("install.sh warns about a HOME_NETS with none of this machine's networks in it, SSH or not", { skip: fwSkip }, async () => {
  let sb = sandbox();
  let r = await firewall(sb, { HOME_NETS: '10.99.0.0/24' });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /warning:.* HOME_NETS \(10\.99\.0\.0\/24\) has none of the networks this machine is on \(192\.168\.3\.0\/24\)/);
  assert.match(r.out, /HOME_NETS= to work it out/);
  // One that covers this machine's network (wider, or the same) is fine, and so is none given.
  for (const nets of ['192.168.0.0/16', '192.168.3.0/24 10.99.0.0/24', '']) {
    sb = sandbox();
    r = await firewall(sb, nets ? { HOME_NETS: nets } : {});
    assert.equal(r.code, 0, r.out);
    assert.equal(r.out, '', `no warning for "${nets}"`);
  }
});

test('install.sh passes DDNS and FIREWALL_FORCE on through sudo', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const env = { PATH: `${sb.bin}:${process.env.PATH}`, STUB_LOG: sb.log, DDNS: 'on', FIREWALL: 'on', FIREWALL_FORCE: '1' };
  const r = await (process.getuid && process.getuid() === 0
    ? run('runuser', ['-u', 'nobody', '--', 'env', ...Object.entries(env).map(([k, v]) => `${k}=${v}`), 'bash', path.join(root, 'install.sh')], process.env)
    : run('bash', [path.join(root, 'install.sh')], { ...process.env, ...env }));
  assert.equal(r.code, 0, r.out);
  assert.match(sb.read('sudo'), / FIREWALL=on .*DDNS=on FIREWALL_FORCE=1 bash \S+install\.sh$/m);
});
