// reqwatch.sh against stand-ins for Jellyseerr, Sonarr, and Radarr: approved requests that aren't
// available get their show or movie monitored, a 4K-only (or non-anime) profile switched to
// Jellyseerr's, and a search when something aired is missing, nothing is queued, and this job
// didn't search in the last 6 hours; at most 5 searches a run; never anything unmonitored.
// Run with: node --test tests/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const root = path.join(__dirname, '..');
const SCRIPT = path.join(root, 'reqwatch.sh');
const onPath = t => (process.env.PATH || '').split(':').some(d => fs.existsSync(path.join(d, t)));
const shellOk = process.platform === 'linux' && fs.existsSync('/bin/bash') && ['jq', 'curl', 'flock'].every(onPath);

const AIRED = '2024-01-06T15:00:00Z';
const FUTURE = '2099-01-01T00:00:00Z';

function run(args, env) {
  return new Promise(resolve => {
    const p = spawn('bash', args, { env, cwd: root });
    let out = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { out += d; });
    p.on('close', code => resolve({ code, out }));
  });
}

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

const json = (res, code, d) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(d)); };

// Quality profiles as Sonarr and Radarr describe them: qualities, and groups of qualities.
const q = (id, name, resolution, allowed = true) => ({ quality: { id, name, resolution }, items: [], allowed });
const PROFILES = [
  { id: 1, name: 'Any', items: [q(1, 'SDTV', 480), q(7, 'Bluray-1080p', 1080)] },
  { id: 4, name: 'HD-1080p', items: [q(7, 'Bluray-1080p', 1080), q(3, 'WEBDL-1080p', 1080)] },
  { id: 5, name: 'Ultra-HD', items: [q(7, 'Bluray-1080p', 1080, false),
    { name: 'WEB 2160p', allowed: true, items: [q(18, 'WEBDL-2160p', 2160), q(17, 'WEBRip-2160p', 2160)] },
    q(19, 'Bluray-2160p', 2160)] },
  { id: 7, name: '[Anime] Remux-1080p', items: [q(7, 'Bluray-1080p', 1080)] },
  { id: 9, name: 'Anime (Blu-ray first)', items: [q(7, 'Bluray-1080p', 1080), q(3, 'WEBDL-1080p', 1080)] },
];

// A stand-in for Sonarr or Radarr (API v3). st.items are its shows (or movies), st.episodes[id] a
// show's episodes, st.queue the queue's records, st.commands what it was told to start.
async function fakeArr(kind, key) {
  const sonarr = kind === 'sonarr';
  const what = sonarr ? 'series' : 'movie';
  const st = { items: [], episodes: {}, queue: [], commands: [], profiles: PROFILES };
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      const p = u.pathname.replace(/^\/api\/v3/, '');
      const qs = Object.fromEntries(u.searchParams);
      const data = body ? JSON.parse(body) : null;
      calls.push({ method: req.method, path: p, query: qs, body: data });
      if (req.headers['x-api-key'] !== key) return json(res, 401, { message: 'Unauthorized' });
      const get = req.method === 'GET';
      let m;
      if (get && p === '/system/status') return json(res, 200, { version: sonarr ? '4.0.20' : '5.20.0' });
      if (get && p === `/${what}`) return json(res, 200, st.items);
      if (get && p === '/queue') return json(res, 200, { page: 1, totalRecords: st.queue.length, records: st.queue });
      if (get && p === '/qualityprofile') return json(res, 200, st.profiles);
      if (get && p === '/episode') return json(res, 200, st.episodes[qs.seriesId] || []);
      if (req.method === 'PUT' && (m = new RegExp(`^/${what}/(\\d+)$`).exec(p))) {
        const i = st.items.findIndex(x => x.id === Number(m[1]));
        if (i < 0) return json(res, 404, { message: 'Not found' });
        st.items[i] = data;
        return json(res, 202, data);
      }
      if (req.method === 'PUT' && p === '/episode/monitor') {
        for (const eps of Object.values(st.episodes)) for (const e of eps) if (data.episodeIds.includes(e.id)) e.monitored = data.monitored;
        return json(res, 202, {});
      }
      if (req.method === 'POST' && p === '/command') {
        const cmd = { id: 500 + st.commands.length, name: data.name, status: 'queued', body: data };
        st.commands.push(cmd);
        return json(res, 201, cmd);
      }
      json(res, 404, { message: `No route ${req.method} ${p}` });
    });
  });
  const port = await listen(server);
  return { st, calls, server, port };
}

// A stand-in for Jellyseerr (API v1): its requests, a page at a time, and its Sonarr and Radarr
// settings.
async function fakeSeerr(key) {
  const st = {
    requests: [],
    sonarr: [{ id: 0, name: 'Sonarr', is4k: false, isDefault: true, activeProfileId: 4, activeAnimeProfileId: 9 }],
    radarr: [{ id: 0, name: 'Radarr', is4k: false, isDefault: true, activeProfileId: 4 }],
  };
  const calls = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname.replace(/^\/api\/v1/, '');
    const qs = Object.fromEntries(u.searchParams);
    calls.push({ method: req.method, path: p, query: qs });
    if (req.headers['x-api-key'] !== key) return json(res, 403, { message: 'You do not have permission to access this endpoint' });
    if (req.method === 'GET' && p === '/request') {
      const take = Number(qs.take || 10);
      const skip = Number(qs.skip || 0);
      return json(res, 200, {
        pageInfo: { pages: Math.ceil(st.requests.length / take), pageSize: take, results: st.requests.length, page: Math.floor(skip / take) + 1 },
        results: st.requests.slice(skip, skip + take),
      });
    }
    if (req.method === 'GET' && p === '/settings/sonarr') return json(res, 200, st.sonarr);
    if (req.method === 'GET' && p === '/settings/radarr') return json(res, 200, st.radarr);
    json(res, 404, { message: 'Not found' });
  });
  const port = await listen(server);
  return { st, calls, server, url: `http://127.0.0.1:${port}` };
}

const configXml = (port, k) => `<Config>\n  <BindAddress>127.0.0.1</BindAddress>\n  <Port>${port}</Port>\n  <UrlBase></UrlBase>\n  <ApiKey>${k}</ApiKey>\n</Config>\n`;

// A request as Jellyseerr lists it: approved (2), for media that isn't available (3, processing).
let created = 0;
function tvReq(id, tvdbId, o = {}) {
  const { seasons = [1], is4k = false, status = 2, mediaStatus = 3, mediaStatus4k = 1 } = o;
  created++;
  return {
    id, status, type: 'tv', is4k, createdAt: o.createdAt || `2026-11-${String(created % 28 + 1).padStart(2, '0')}T10:00:00.000Z`,
    media: { id: 900 + id, mediaType: 'tv', tmdbId: 1000 + id, tvdbId, status: mediaStatus, status4k: mediaStatus4k },
    seasons: seasons.map((n, i) => ({ id: id * 10 + i, seasonNumber: n, status: 2 })),
  };
}
function movieReq(id, tmdbId, o = {}) {
  const { is4k = false, status = 2, mediaStatus = 3 } = o;
  return {
    id, status, type: 'movie', is4k, createdAt: o.createdAt || '2026-11-20T10:00:00.000Z',
    media: { id: 900 + id, mediaType: 'movie', tmdbId, status: mediaStatus, status4k: 1 },
  };
}
// A show as Sonarr has it. seasons: {number: monitored}.
function show(id, tvdbId, o = {}) {
  const { title = `Show ${id}`, monitored = true, seasons = { 1: true }, profile = 4, type = 'standard' } = o;
  return {
    id, tvdbId, title, monitored, qualityProfileId: profile, seriesType: type, path: `/srv/media/shows/${title}`,
    seasons: Object.entries(seasons).map(([n, mon]) => ({ seasonNumber: Number(n), monitored: mon })),
  };
}
// Episodes of one season: n of them, ids from base. files: how many of the first have a file.
function eps(seriesId, season, n, { base = seriesId * 100 + season * 10, files = 0, monitored = true, airDateUtc = AIRED } = {}) {
  return Array.from({ length: n }, (_, i) => ({
    id: base + i, seriesId, seasonNumber: season, episodeNumber: i + 1, monitored, hasFile: i < files, airDateUtc,
  }));
}

// One sandbox: Jellyseerr, Sonarr, Radarr, their settings, and a way to run the script.
async function world() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-reqwatch-'));
  const state = path.join(d, 'state');
  const seerr = await fakeSeerr('seerr-key');
  const sonarr = await fakeArr('sonarr', 'sonarr-key');
  const radarr = await fakeArr('radarr', 'radarr-key');
  fs.writeFileSync(path.join(d, 'sonarr.xml'), configXml(sonarr.port, 'sonarr-key'));
  fs.writeFileSync(path.join(d, 'radarr.xml'), configXml(radarr.port, 'radarr-key'));
  fs.writeFileSync(path.join(d, 'settings.json'), JSON.stringify({ clientId: 'x', main: { apiKey: 'seerr-key', applicationTitle: 'Jellyseerr' } }));
  // As install.sh saves it.
  fs.writeFileSync(path.join(d, 'wapa-box.conf'), `PORT=8080\nSEERR_URL=${seerr.url}\nTR_URL=http://127.0.0.1:9091\n`);
  const env = {
    ...process.env, WAPA_STATE: state, WAPA_CONF: path.join(d, 'wapa-box.conf'), WAPA_LOCK: path.join(d, 'reqwatch.lock'),
    WAPA_SEERR_SETTINGS: path.join(d, 'settings.json'),
    WAPA_SONARR_XML: path.join(d, 'sonarr.xml'), WAPA_RADARR_XML: path.join(d, 'radarr.xml'),
  };
  return {
    d, state, seerr, sonarr, radarr, env,
    // Search times this job remembers: {key: seconds ago}.
    searchedAgo(times) {
      fs.mkdirSync(state, { recursive: true });
      const now = Math.floor(Date.now() / 1000);
      fs.writeFileSync(path.join(state, 'reqwatch-state.json'),
        JSON.stringify(Object.fromEntries(Object.entries(times).map(([k, s]) => [k, now - s]))), { mode: 0o600 });
    },
    async run(extra = {}) {
      const res = await run([SCRIPT], { ...env, ...extra });
      let report = null;
      let memory = null;
      try { report = JSON.parse(fs.readFileSync(path.join(state, 'reqwatch.json'), 'utf8')); } catch {}
      try { memory = JSON.parse(fs.readFileSync(path.join(state, 'reqwatch-state.json'), 'utf8')); } catch {}
      return { ...res, report, memory };
    },
    close() { seerr.server.close(); sonarr.server.close(); radarr.server.close(); },
  };
}

function watchTest(name, fn) {
  test(`reqwatch.sh: ${name}`, { skip: !shellOk }, async () => {
    const w = await world();
    try { await fn(w); } finally { w.close(); }
  });
}

const calls = (fake, method, p) => fake.calls.filter(c => c.method === method && c.path === p);
const cmds = fake => fake.st.commands.map(c => c.body);
const item = (r, id) => r.report.items.find(i => i.request === id);

watchTest('a show autoimport added unmonitored is monitored for the season asked, and searched', async w => {
  // As autoimport.sh leaves it after importing one episode: seasons not monitored, no search.
  w.sonarr.st.items = [show(10, 81189, { title: 'Frieren', monitored: false, seasons: { 0: false, 1: false, 2: false } })];
  w.sonarr.st.episodes[10] = [...eps(10, 1, 4, { files: 1, monitored: false }), ...eps(10, 2, 2, { monitored: false })];
  w.seerr.st.requests = [tvReq(1, 81189, { seasons: [1] })];
  const r = await w.run();
  assert.equal(r.code, 0, r.out);

  const puts = calls(w.sonarr, 'PUT', '/series/10');
  assert.equal(puts.length, 1, r.out);
  assert.equal(puts[0].body.monitored, true);
  assert.deepEqual(puts[0].body.seasons, [
    { seasonNumber: 0, monitored: false }, { seasonNumber: 1, monitored: true }, { seasonNumber: 2, monitored: false }]);
  assert.equal(puts[0].body.qualityProfileId, 4, 'the profile was fine');
  const mon = calls(w.sonarr, 'PUT', '/episode/monitor');
  assert.equal(mon.length, 1);
  assert.deepEqual(mon[0].body, { episodeIds: [1010, 1011, 1012, 1013], monitored: true });
  assert.deepEqual(cmds(w.sonarr), [{ name: 'SeasonSearch', seriesId: 10, seasonNumber: 1 }]);
  assert.equal(w.sonarr.st.episodes[10].filter(e => e.seasonNumber === 2 && e.monitored).length, 0, 'season 2 left alone');

  assert.equal(r.report.result, 'ok');
  assert.match(r.report.checked, /^\d{4}-\d\d-\d\dT/);
  const it = item(r, 1);
  assert.equal(it.title, 'Frieren');
  assert.equal(it.kind, 'tv');
  assert.equal(it.searched, true);
  assert.deepEqual(it.actions, ['monitored the show', 'monitored season(s) 1', 'monitored 4 episode(s)', 'searched season(s) 1']);
  assert.ok(r.memory['sonarr:10:1'] > 0);
  assert.equal(fs.statSync(path.join(w.state, 'reqwatch.json')).mode & 0o777, 0o644);
  assert.equal(fs.statSync(path.join(w.state, 'reqwatch-state.json')).mode & 0o777, 0o600);
});

watchTest('a 4K-only profile on a request that is not 4K is switched to Jellyseerr\'s; a 4K request keeps it', async w => {
  w.sonarr.st.items = [show(10, 500, { profile: 5 }), show(11, 501, { profile: 5 })];
  w.sonarr.st.episodes[10] = eps(10, 1, 2);
  w.sonarr.st.episodes[11] = eps(11, 1, 2);
  w.seerr.st.requests = [tvReq(1, 500), tvReq(2, 501, { is4k: true, mediaStatus: 5, mediaStatus4k: 3 })];
  const r = await w.run();
  assert.equal(r.code, 0, r.out);
  const puts = calls(w.sonarr, 'PUT', '/series/10');
  assert.equal(puts.length, 1, r.out);
  assert.equal(puts[0].body.qualityProfileId, 4);
  assert.ok(item(r, 1).actions.includes('quality profile: Ultra-HD -> HD-1080p'), JSON.stringify(item(r, 1)));
  assert.equal(calls(w.sonarr, 'PUT', '/series/11').length, 0, 'the 4K request keeps its profile');
  assert.equal(item(r, 2).searched, true, 'a 4K request whose 4K copy is missing is still looked after');
  assert.deepEqual(cmds(w.sonarr).map(c => c.seriesId).sort(), [10, 11]);
});

watchTest('anime gets Jellyseerr\'s anime profile', async w => {
  w.sonarr.st.items = [show(10, 500, { type: 'anime', profile: 4 }), show(11, 501, { type: 'anime', profile: 7 })];
  w.sonarr.st.episodes[10] = eps(10, 1, 1, { files: 1 });
  w.sonarr.st.episodes[11] = eps(11, 1, 1, { files: 1 });
  w.seerr.st.requests = [tvReq(1, 500), tvReq(2, 501)];
  const r = await w.run();
  assert.equal(r.code, 0, r.out);
  assert.equal(calls(w.sonarr, 'PUT', '/series/10')[0].body.qualityProfileId, 9);
  assert.equal(calls(w.sonarr, 'PUT', '/series/11')[0].body.qualityProfileId, 9, 'another anime profile is switched too');
  assert.deepEqual(cmds(w.sonarr), [], 'everything aired has a file');
  assert.match(item(r, 1).reason, /has a file/);
});

watchTest('without Jellyseerr\'s anime profile, anime gets one named "anime", and keeps one it has', async w => {
  w.seerr.st.sonarr = [{ id: 0, is4k: false, isDefault: true, activeProfileId: 4, activeAnimeProfileId: null }];
  w.sonarr.st.items = [show(10, 500, { type: 'anime', profile: 5 }), show(11, 501, { type: 'anime', profile: 9 })];
  w.sonarr.st.episodes[10] = eps(10, 1, 1, { files: 1 });
  w.sonarr.st.episodes[11] = eps(11, 1, 1, { files: 1 });
  w.seerr.st.requests = [tvReq(1, 500), tvReq(2, 501)];
  const r = await w.run();
  assert.equal(r.code, 0, r.out);
  assert.equal(calls(w.sonarr, 'PUT', '/series/10')[0].body.qualityProfileId, 7);
  assert.equal(calls(w.sonarr, 'PUT', '/series/11').length, 0);
});

watchTest('a show in Sonarr\'s queue is not searched', async w => {
  w.sonarr.st.items = [show(10, 500)];
  w.sonarr.st.episodes[10] = eps(10, 1, 3);
  w.sonarr.st.queue = [{ id: 1, seriesId: 10, episodeId: 1010, downloadId: 'ABC', title: 'Show.10.S01E01' }];
  w.seerr.st.requests = [tvReq(1, 500)];
  const r = await w.run();
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(cmds(w.sonarr), []);
  assert.equal(item(r, 1).searched, false);
  assert.match(item(r, 1).reason, /queue/);
  assert.equal(calls(w.sonarr, 'PUT', '/series/10').length, 0, 'nothing to change');
});

watchTest('searched 2 hours ago: not again; 7 hours ago: again', async w => {
  // Two seasons each, season 1 asked for: a SeasonSearch, not the whole show.
  w.sonarr.st.items = [show(10, 500, { seasons: { 1: true, 2: true } }), show(11, 501, { seasons: { 1: true, 2: true } })];
  w.sonarr.st.episodes[10] = eps(10, 1, 2);
  w.sonarr.st.episodes[11] = eps(11, 1, 2);
  w.seerr.st.requests = [tvReq(1, 500), tvReq(2, 501)];
  w.searchedAgo({ 'sonarr:10:1': 2 * 3600, 'sonarr:11:1': 7 * 3600 });
  const r = await w.run();
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(cmds(w.sonarr), [{ name: 'SeasonSearch', seriesId: 11, seasonNumber: 1 }]);
  assert.equal(item(r, 1).searched, false);
  assert.match(item(r, 1).reason, /Searched 2h ago/);
  assert.equal(item(r, 2).searched, true);
  assert.ok(Math.floor(Date.now() / 1000) - r.memory['sonarr:11:1'] < 60, 'the new search time is kept');
});

watchTest('available media, and requests not approved, are left alone', async w => {
  w.sonarr.st.items = [show(10, 500, { monitored: false, seasons: { 1: false } }), show(11, 501, { monitored: false })];
  w.sonarr.st.episodes[10] = eps(10, 1, 2);
  w.sonarr.st.episodes[11] = eps(11, 1, 2);
  w.seerr.st.requests = [tvReq(1, 500, { mediaStatus: 5 }), tvReq(2, 501, { status: 1 })];
  const r = await w.run();
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.report.items, []);
  assert.equal(r.report.result, 'ok');
  assert.equal(w.sonarr.calls.filter(c => c.method !== 'GET').length, 0, 'nothing changed in Sonarr');
  assert.equal(calls(w.sonarr, 'GET', '/episode').length, 0);
});

watchTest('six requests waiting: five searches, oldest first; the rest wait', async w => {
  for (let i = 0; i < 6; i++) {
    w.sonarr.st.items.push(show(10 + i, 500 + i));
    w.sonarr.st.episodes[10 + i] = eps(10 + i, 1, 1);
  }
  // Listed newest first, as Jellyseerr does; the newest is request 6.
  w.seerr.st.requests = [6, 5, 4, 3, 2, 1].map(n => tvReq(n, 499 + n, { createdAt: `2026-11-0${n}T10:00:00.000Z` }));
  const r = await w.run();
  assert.equal(r.code, 0, r.out);
  assert.equal(cmds(w.sonarr).length, 5, r.out);
  assert.ok(!cmds(w.sonarr).some(c => c.seriesId === 15), 'the newest request waits');
  assert.equal(item(r, 6).searched, false);
  assert.match(item(r, 6).reason, /Waiting/);
  assert.deepEqual(r.report.items.map(i => i.request), [6, 5, 4, 3, 2, 1], 'newest first');
  assert.match(r.report.message, /6 approved request\(s\) waiting: 5 searched/);
});

watchTest('a whole show asked for gets one SeriesSearch; unaired episodes are not missing', async w => {
  w.sonarr.st.items = [show(10, 500, { seasons: { 0: false, 1: true, 2: true } }), show(11, 501)];
  w.sonarr.st.episodes[10] = [...eps(10, 0, 1), ...eps(10, 1, 2, { files: 2 }), ...eps(10, 2, 2)];
  w.sonarr.st.episodes[11] = eps(11, 1, 2, { airDateUtc: FUTURE });
  w.seerr.st.requests = [tvReq(1, 500, { seasons: [] }), tvReq(2, 501)];
  const r = await w.run();
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(cmds(w.sonarr), [{ name: 'SeriesSearch', seriesId: 10 }]);
  assert.ok(r.memory['sonarr:10:2'] > 0);
  assert.equal(item(r, 2).searched, false);
});

watchTest('a show Sonarr does not have yet, or with no TVDB id yet, is noted and skipped', async w => {
  w.seerr.st.requests = [tvReq(1, 777), tvReq(2, null)];
  const r = await w.run();
  assert.equal(r.code, 0, r.out);
  assert.match(item(r, 1).reason, /Sonarr doesn't have it yet/);
  assert.match(item(r, 2).reason, /no TVDB id/);
  assert.deepEqual(cmds(w.sonarr), []);
});

watchTest('movies: monitored, off a 4K-only profile, and searched when released and missing', async w => {
  w.seerr.st.radarr = [{ id: 0, is4k: false, isDefault: true, activeProfileId: 4 }];
  w.radarr.st.items = [
    { id: 20, tmdbId: 603, title: 'The Matrix', monitored: false, qualityProfileId: 5, hasFile: false, isAvailable: true },
    { id: 21, tmdbId: 604, title: 'Not Out Yet', monitored: true, qualityProfileId: 4, hasFile: false, isAvailable: false },
    { id: 22, tmdbId: 605, title: 'Have It', monitored: true, qualityProfileId: 4, hasFile: true, isAvailable: true },
    { id: 23, tmdbId: 606, title: 'Downloading', monitored: true, qualityProfileId: 4, hasFile: false, isAvailable: true },
  ];
  w.radarr.st.queue = [{ id: 1, movieId: 23, downloadId: 'DEF' }];
  w.seerr.st.requests = [movieReq(1, 603), movieReq(2, 604), movieReq(3, 605), movieReq(4, 606)];
  const r = await w.run();
  assert.equal(r.code, 0, r.out);
  const puts = calls(w.radarr, 'PUT', '/movie/20');
  assert.equal(puts.length, 1, r.out);
  assert.equal(puts[0].body.monitored, true);
  assert.equal(puts[0].body.qualityProfileId, 4);
  assert.deepEqual(cmds(w.radarr), [{ name: 'MoviesSearch', movieIds: [20] }]);
  assert.deepEqual(item(r, 1).actions, ['monitored the movie', 'quality profile: Ultra-HD -> HD-1080p', 'searched for the movie']);
  assert.equal(item(r, 1).kind, 'movie');
  assert.match(item(r, 2).reason, /Not released/);
  assert.match(item(r, 3).reason, /has the file/);
  assert.match(item(r, 4).reason, /queue/);
  assert.ok(r.memory['radarr:20'] > 0);
  assert.equal(w.radarr.calls.filter(c => c.method === 'PUT').length, 1, 'only the one that needed it changed');
});

watchTest('Jellyseerr not answering stops the run with a clear message', async w => {
  await new Promise(resolve => w.seerr.server.close(resolve));
  const r = await w.run();
  assert.notEqual(r.code, 0);
  assert.match(r.out, /Jellyseerr doesn't answer/);
  assert.equal(r.report.result, 'failed');
  assert.match(r.report.message, /Jellyseerr doesn't answer/);
});

watchTest('a Sonarr that is set up but not answering stops the run', async w => {
  await new Promise(resolve => w.sonarr.server.close(resolve));
  w.seerr.st.requests = [tvReq(1, 500)];
  const r = await w.run();
  assert.notEqual(r.code, 0);
  assert.equal(r.report.result, 'failed');
  assert.match(r.report.message, /Sonarr doesn't answer/);
});

watchTest('not set up: off, and nothing asked', async w => {
  // Jellyseerr's settings aren't there.
  let r = await w.run({ WAPA_SEERR_SETTINGS: path.join(w.d, 'missing.json') });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.report.result, 'off');
  assert.match(r.report.message, /Jellyseerr isn't set up/);
  // Requests turned off in wapa-box.conf.
  fs.writeFileSync(path.join(w.d, 'off.conf'), 'PORT=8080\nSEERR_URL=\n');
  r = await w.run({ WAPA_CONF: path.join(w.d, 'off.conf') });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.report.result, 'off');
  // Neither Sonarr nor Radarr.
  r = await w.run({ WAPA_SONARR_XML: path.join(w.d, 'none.xml'), WAPA_RADARR_XML: path.join(w.d, 'none.xml') });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.report.result, 'off');
  assert.match(r.report.message, /Sonarr and Radarr aren't set up/);
  assert.equal(w.seerr.calls.length, 0);
  assert.equal(w.sonarr.calls.length + w.radarr.calls.length, 0);
});

watchTest('many requests are read a page at a time', async w => {
  for (let i = 1; i <= 130; i++) w.seerr.st.requests.push(tvReq(i, 5000 + i, { mediaStatus: 5 }));
  w.seerr.st.requests.push(tvReq(131, 500));
  w.sonarr.st.items = [show(10, 500)];
  w.sonarr.st.episodes[10] = eps(10, 1, 1);
  const r = await w.run();
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(calls(w.seerr, 'GET', '/request').map(c => c.query.skip), ['0', '100']);
  assert.deepEqual(r.report.items.map(i => i.request), [131]);
  assert.equal(item(r, 131).searched, true);
});
