// autoimport.sh against stand-ins for Sonarr, Radarr, and Transmission: finished downloads that
// Sonarr and Radarr don't know about are imported (copied, never moved), shows and movies are
// added only on an exact match and never searched for, tracked or unfinished torrents are left
// alone, and a second run doesn't redo anything. Run with: node --test tests/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const root = path.join(__dirname, '..');
const SCRIPT = path.join(root, 'autoimport.sh');
const onPath = t => (process.env.PATH || '').split(':').some(d => fs.existsSync(path.join(d, t)));
const shellOk = process.platform === 'linux' && fs.existsSync('/bin/bash') && ['jq', 'curl', 'flock'].every(onPath);

const ANIME = '/srv/media/anime';
const SHOWS = '/srv/media/shows';
const MOVIES = '/srv/media/movies';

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

// A stand-in for Sonarr or Radarr (API v3). st holds what it knows; calls records every request.
//   parse[title]      what /parse answers for a release name
//   lookup[term]      what /series/lookup or /movie/lookup answers
//   items             the shows (or movies) it has; POST /series (/movie) adds to it
//   episodes[id]      a show's episodes, by show id (Sonarr)
//   manual[folder]    () => the files /manualimport finds in a folder
//   queue, history    records with downloadId
async function fakeArr(kind, key) {
  const sonarr = kind === 'sonarr';
  const st = {
    parse: {}, lookup: {}, items: [], episodes: {}, manual: {}, queue: [], history: [], commands: [],
    roots: sonarr ? [{ path: ANIME }, { path: SHOWS }] : [{ path: MOVIES }],
    profiles: sonarr ? [{ id: 1, name: 'Any' }, { id: 7, name: '[Anime] Remux-1080p' }, { id: 8, name: 'WEB-1080p' }]
      : [{ id: 1, name: 'Any' }, { id: 9, name: 'HD Bluray + WEB' }],
  };
  const calls = [];
  const what = sonarr ? 'series' : 'movie';
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      const p = u.pathname.replace(/^\/api\/v3/, '');
      const q = Object.fromEntries(u.searchParams);
      const data = body ? JSON.parse(body) : null;
      calls.push({ method: req.method, path: p, query: q, body: data });
      const send = (code, d) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(d)); };
      if (req.headers['x-api-key'] !== key) return send(401, { message: 'Unauthorized' });
      const get = req.method === 'GET';
      if (get && p === '/system/status') return send(200, { version: sonarr ? '4.0.20' : '5.20.0' });
      if (get && p === '/queue') return send(200, { page: 1, totalRecords: st.queue.length, records: st.queue });
      if (get && p === '/history') {
        const id = (q.downloadId || '').toUpperCase();
        return send(200, { page: 1, records: st.history.filter(r => !id || r.downloadId.toUpperCase() === id) });
      }
      if (get && p === '/parse') return send(200, st.parse[q.title] || { title: q.title });
      if (get && p === `/${what}/lookup`) return send(200, st.lookup[q.term] || []);
      if (get && p === '/rootfolder') return send(200, st.roots);
      if (get && p === '/qualityprofile') return send(200, st.profiles);
      if (get && p === '/episode') return send(200, st.episodes[q.seriesId] || []);
      if (get && p === '/manualimport') {
        if (q.seriesId) return send(500, { message: 'Series folder does not exist' });
        return send(200, st.manual[q.folder] ? st.manual[q.folder]() : []);
      }
      let m;
      if (get && (m = /^\/movie\/(\d+)$/.exec(p))) {
        const item = st.items.find(i => i.id === Number(m[1]));
        return item ? send(200, item) : send(404, { message: 'Not found' });
      }
      if (req.method === 'POST' && p === `/${what}`) {
        const item = { ...data, id: 100 + st.items.length, path: `${data.rootFolderPath}/${data.title}` };
        delete item.addOptions;
        st.items.push(item);
        // Sonarr lists the new show's episodes (in the background, really).
        if (sonarr) st.episodes[item.id] = (st.newEpisodes || []).map(e => ({ ...e, seriesId: item.id }));
        return send(201, item);
      }
      if (req.method === 'POST' && p === '/command') {
        const cmd = { id: 500 + st.commands.length, name: data.name, status: 'queued', body: data };
        st.commands.push(cmd);
        // The import "happens": the files' episodes (or movies) have files now.
        for (const f of data.files || []) {
          if (sonarr) for (const eps of Object.values(st.episodes)) for (const e of eps) if (f.episodeIds.includes(e.id)) e.hasFile = true;
          if (!sonarr) for (const i of st.items) if (i.id === f.movieId) i.hasFile = true;
        }
        return send(201, cmd);
      }
      if (get && (m = /^\/command\/(\d+)$/.exec(p))) {
        const cmd = st.commands.find(c => c.id === Number(m[1]));
        return cmd ? send(200, { ...cmd, status: st.commandStatus || 'completed' }) : send(404, {});
      }
      send(404, { message: `No route ${req.method} ${p}` });
    });
  });
  const port = await listen(server);
  return { st, calls, server, port, url: `http://127.0.0.1:${port}` };
}

// A stand-in for Transmission's RPC: the session-id handshake, a sign-in, and torrent-get.
async function fakeTransmission(auth) {
  const st = { torrents: [], methods: [] };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      if (req.headers.authorization !== auth) { res.writeHead(401); return res.end(); }
      if (req.headers['x-transmission-session-id'] !== 'sid-1') {
        res.writeHead(409, { 'X-Transmission-Session-Id': 'sid-1' });
        return res.end();
      }
      const data = JSON.parse(body);
      st.methods.push(data.method);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (data.method === 'torrent-get') return res.end(JSON.stringify({ result: 'success', arguments: { torrents: st.torrents } }));
      res.end(JSON.stringify({ result: 'method not allowed in this test' }));
    });
  });
  const port = await listen(server);
  return { st, server, url: `http://127.0.0.1:${port}/transmission/rpc` };
}

const configXml = (port, key) => `<Config>\n  <BindAddress>127.0.0.1</BindAddress>\n  <Port>${port}</Port>\n  <UrlBase></UrlBase>\n  <ApiKey>${key}</ApiKey>\n</Config>\n`;

// A torrent as torrent-get describes it: finished and seeding unless told otherwise.
const torrent = (dl, o) => ({
  hashString: 'a'.repeat(40), name: 'x', downloadDir: dl, percentDone: 1, leftUntilDone: 0, status: 6, error: 0,
  trackers: [], comment: '', ...o,
});

// One sandbox: downloads folder, state folder, the three stand-ins, and a way to run the script.
async function world() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-import-'));
  const dl = path.join(d, 'downloads');
  const state = path.join(d, 'state');
  fs.mkdirSync(path.join(dl, '.incomplete'), { recursive: true });
  const sonarr = await fakeArr('sonarr', 'sonarr-key');
  const radarr = await fakeArr('radarr', 'radarr-key');
  const tr = await fakeTransmission('Basic ' + Buffer.from('tr:secret').toString('base64'));
  fs.writeFileSync(path.join(d, 'sonarr.xml'), configXml(sonarr.port, 'sonarr-key'));
  fs.writeFileSync(path.join(d, 'radarr.xml'), configXml(radarr.port, 'radarr-key'));
  // As install.sh would leave it for a Transmission with a password, but as user:password here.
  fs.writeFileSync(path.join(d, 'tr.auth'), 'tr:secret\n', { mode: 0o600 });
  const env = {
    ...process.env, WAPA_STATE: state, WAPA_CONF: path.join(d, 'none.conf'), WAPA_LOCK: path.join(d, 'import.lock'),
    WAPA_SONARR_XML: path.join(d, 'sonarr.xml'), WAPA_RADARR_XML: path.join(d, 'radarr.xml'),
    WAPA_TR_RPC: tr.url, WAPA_TR_SECRET: path.join(d, 'tr.auth'), WAPA_DOWNLOADS: dl,
    WAPA_IMPORT_WAIT: '0', WAPA_IMPORT_TRIES: '3',
  };
  const w = {
    d, dl, state, sonarr, radarr, tr, env,
    // A finished download on disk: a folder with one file in it, or a single file.
    file(name, { folder = false } = {}) {
      const p = path.join(dl, name);
      if (folder) { fs.mkdirSync(p, { recursive: true }); fs.writeFileSync(path.join(p, 'video.mkv'), 'v'); } else fs.writeFileSync(p, 'v');
      return p;
    },
    async run(extra = {}) {
      const res = await run([SCRIPT], { ...env, ...extra });
      let report = null;
      let memory = null;
      try { report = JSON.parse(fs.readFileSync(path.join(state, 'autoimport.json'), 'utf8')); } catch {}
      try { memory = JSON.parse(fs.readFileSync(path.join(state, 'autoimport-state.json'), 'utf8')); } catch {}
      return { ...res, report, memory };
    },
    close() { sonarr.server.close(); radarr.server.close(); tr.server.close(); },
  };
  return w;
}

function importTest(name, fn) {
  test(`autoimport.sh: ${name}`, { skip: !shellOk }, async () => {
    const w = await world();
    try { await fn(w); } finally { w.close(); }
  });
}

const calls = (fake, method, p) => fake.calls.filter(c => c.method === method && c.path === p);
const HASH1 = '1f'.repeat(20);
const HASH2 = '2e'.repeat(20);
const QUALITY = { quality: { id: 7, name: 'Bluray-1080p' }, revision: { version: 1 } };

importTest('a show Sonarr has is imported, as a copy', async w => {
  const name = '[SubsPlease] Sousou no Frieren - 05 (1080p) [ABCD1234].mkv';
  const file = w.file(name);
  w.tr.st.torrents = [torrent(w.dl, { hashString: HASH1, name })];
  w.sonarr.st.parse[name] = {
    title: name, parsedEpisodeInfo: { seriesTitle: 'Sousou no Frieren', absoluteEpisodeNumbers: [5], releaseGroup: 'SubsPlease' },
    series: { id: 5, title: "Frieren: Beyond Journey's End", path: `${ANIME}/Frieren` },
  };
  w.sonarr.st.episodes[5] = [{ id: 51, seriesId: 5, hasFile: false }];
  w.sonarr.st.manual[file] = () => [{
    path: file, series: { id: 5 }, episodes: [{ id: 51 }], ...{ quality: QUALITY }, languages: [{ id: 8, name: 'Japanese' }],
    releaseGroup: 'SubsPlease', indexerFlags: 0, releaseType: 'singleEpisode', rejections: [],
  }];
  const r = await w.run();
  assert.equal(r.code, 0, r.out);
  assert.equal(calls(w.sonarr, 'POST', '/series').length, 0, 'nothing added');
  const cmds = w.sonarr.st.commands;
  assert.equal(cmds.length, 1, r.out);
  assert.deepEqual(cmds[0].body, {
    name: 'ManualImport', importMode: 'copy',
    files: [{ path: file, seriesId: 5, episodeIds: [51], quality: QUALITY, languages: [{ id: 8, name: 'Japanese' }],
      releaseGroup: 'SubsPlease', indexerFlags: 0, releaseType: 'singleEpisode' }],
  });
  assert.ok(fs.existsSync(file), 'the download is still there');
  assert.deepEqual(w.tr.st.methods.filter(m => m !== 'torrent-get'), [], 'Transmission was only asked, never told');
  assert.equal(r.report.result, 'ok');
  assert.match(r.report.checked, /^\d{4}-\d\d-\d\dT/);
  assert.equal(r.report.items.length, 1);
  assert.deepEqual(
    (({ hash, name: n, outcome, target, reason }) => ({ hash, name: n, outcome, target, reason }))(r.report.items[0]),
    { hash: HASH1.toUpperCase(), name, outcome: 'imported', target: `${ANIME}/Frieren`, reason: null });
  assert.equal(r.memory[HASH1.toUpperCase()].outcome, 'imported');
  assert.equal(fs.statSync(path.join(w.state, 'autoimport.json')).mode & 0o777, 0o644, 'the report is readable');
  assert.equal(fs.statSync(path.join(w.state, 'autoimport-state.json')).mode & 0o777, 0o600);
});

importTest('a new anime matched exactly is added, unmonitored and unsearched, then imported', async w => {
  const name = '[SubsPlease] Kusuriya no Hitorigoto - 01 (1080p)';
  const folder = w.file(name, { folder: true });
  w.tr.st.torrents = [torrent(w.dl, { hashString: HASH1, name, trackers: [{ announce: 'http://nyaa.tracker.wf:7777/announce' }] })];
  w.sonarr.st.parse[name] = {
    title: name,
    parsedEpisodeInfo: { seriesTitle: 'Kusuriya no Hitorigoto', seriesTitleInfo: { title: 'Kusuriya no Hitorigoto', titleWithoutYear: 'Kusuriya no Hitorigoto', year: 0 },
      absoluteEpisodeNumbers: [1], releaseGroup: 'SubsPlease' },
  };
  w.sonarr.st.lookup['Kusuriya no Hitorigoto'] = [
    { title: 'The Apothecary Diaries', year: 2023, tvdbId: 421069, alternateTitles: [{ title: 'Kusuriya no Hitorigoto' }], genres: ['Animation'], seasons: [] },
    { title: 'The Apothecary', year: 2015, tvdbId: 1, alternateTitles: [] },
  ];
  w.sonarr.st.newEpisodes = [{ id: 901, hasFile: false }, { id: 902, hasFile: false }];
  const file = path.join(folder, 'video.mkv');
  w.sonarr.st.manual[folder] = () => {
    const show = w.sonarr.st.items.find(i => i.tvdbId === 421069);
    return [
      { path: file, series: show ? { id: show.id } : null, episodes: show ? [{ id: 901 }] : [], quality: QUALITY, languages: [],
        releaseGroup: 'SubsPlease', indexerFlags: 0, releaseType: 'singleEpisode', rejections: [] },
      { path: path.join(folder, 'sample.mkv'), series: show ? { id: show.id } : null, episodes: [{ id: 901 }], quality: QUALITY,
        rejections: [{ reason: 'Sample', type: 'permanent' }] },
    ];
  };
  const r = await w.run();
  assert.equal(r.code, 0, r.out);
  const added = calls(w.sonarr, 'POST', '/series');
  assert.equal(added.length, 1, r.out);
  const b = added[0].body;
  assert.equal(b.tvdbId, 421069);
  assert.equal(b.qualityProfileId, 7, 'the anime profile');
  assert.equal(b.rootFolderPath, ANIME);
  assert.equal(b.seriesType, 'anime');
  assert.equal(b.seasonFolder, true);
  assert.equal(b.monitored, true);
  assert.deepEqual(b.addOptions, { monitor: 'none', searchForMissingEpisodes: false, searchForCutoffUnmetEpisodes: false });
  for (const c of calls(w.sonarr, 'GET', '/manualimport')) assert.equal(c.query.seriesId, undefined, 'asked without seriesId');
  for (const c of calls(w.sonarr, 'POST', '/command')) assert.equal(c.body.name, 'ManualImport', 'no search commands');
  const cmds = w.sonarr.st.commands;
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0].body.importMode, 'copy');
  assert.deepEqual(cmds[0].body.files.map(f => [f.path, f.seriesId, f.episodeIds]), [[file, 100, [901]]], 'the sample is left out');
  const item = r.report.items[0];
  assert.equal(item.outcome, 'added+imported');
  assert.equal(item.target, `${ANIME}/The Apothecary Diaries`);
  assert.ok(fs.existsSync(file));
});

// What auto-download (airing.py) sends Transmission: a magnet link with Nyaa's trackers and no
// comment, so the trackers are all that say it came from Nyaa.
const AIRING_TRACKERS = [...fs.readFileSync(path.join(root, 'airing.py'), 'utf8').match(/^NYAA_TRACKERS = \(([\s\S]*?)\n\)/m)[1]
  .matchAll(/'([^']+)'/g)].map(m => m[1]);

importTest('an episode auto-download sent goes to the anime library, as the show it is', async w => {
  assert.equal(AIRING_TRACKERS.length, 5);
  // No [Group] in front and no absolute numbers: only the trackers say it's anime.
  const name = 'Hoshizora.Haitatsunin.S01E05.1080p.WEB.H264-GRP.mkv';
  const file = w.file(name);
  w.tr.st.torrents = [torrent(w.dl, { hashString: HASH1, name, trackers: AIRING_TRACKERS.map(announce => ({ announce })) })];
  w.sonarr.st.parse[name] = {
    title: name,
    parsedEpisodeInfo: { seriesTitle: 'Hoshizora Haitatsunin', seriesTitleInfo: { title: 'Hoshizora Haitatsunin', titleWithoutYear: 'Hoshizora Haitatsunin', year: 0 },
      seasonNumber: 1, episodeNumbers: [5], releaseGroup: 'GRP' },
  };
  w.sonarr.st.lookup['Hoshizora Haitatsunin'] = [
    { title: 'Starfall Courier', year: 2026, tvdbId: 555001, alternateTitles: [{ title: 'Hoshizora Haitatsunin' }], genres: ['Drama'], seasons: [] },
    { title: 'Hoshizora', year: 2019, tvdbId: 2, alternateTitles: [] },
  ];
  w.sonarr.st.newEpisodes = [{ id: 905, hasFile: false }];
  w.sonarr.st.manual[file] = () => {
    const show = w.sonarr.st.items.find(i => i.tvdbId === 555001);
    return [{ path: file, series: show ? { id: show.id } : null, episodes: show ? [{ id: 905 }] : [], quality: QUALITY, languages: [],
      releaseGroup: 'GRP', indexerFlags: 0, releaseType: 'singleEpisode', rejections: [] }];
  };
  const r = await w.run();
  assert.equal(r.code, 0, r.out);
  const added = calls(w.sonarr, 'POST', '/series');
  assert.equal(added.length, 1, r.out);
  assert.equal(added[0].body.tvdbId, 555001, 'the show it is, by its other title');
  assert.equal(added[0].body.rootFolderPath, ANIME);
  assert.equal(added[0].body.seriesType, 'anime');
  assert.deepEqual(w.sonarr.st.commands.map(c => c.body.files.map(f => [f.path, f.seriesId, f.episodeIds])), [[[file, 100, [905]]]]);
  assert.equal(r.report.items[0].outcome, 'added+imported');
  assert.equal(r.report.items[0].target, `${ANIME}/Starfall Courier`);
});

importTest('a name that matches more than one show adds nothing and says why', async w => {
  const name = 'Hunter x Hunter S01E01 1080p WEB';
  w.file(name);
  w.tr.st.torrents = [torrent(w.dl, { hashString: HASH1, name })];
  w.sonarr.st.parse[name] = { title: name, parsedEpisodeInfo: { seriesTitle: 'Hunter x Hunter', seasonNumber: 1, episodeNumbers: [1] } };
  w.sonarr.st.lookup['Hunter x Hunter'] = [
    { title: 'Hunter x Hunter (2011)', year: 2011, tvdbId: 252322, alternateTitles: [] },
    { title: 'Hunter x Hunter', year: 1999, tvdbId: 79076, alternateTitles: [] },
    { title: 'Hunter x Hunter: Greed Island', year: 2003, tvdbId: 3, alternateTitles: [] },
  ];
  const r = await w.run();
  assert.equal(r.code, 0, r.out);
  assert.equal(calls(w.sonarr, 'POST', '/series').length, 0);
  assert.equal(w.sonarr.st.commands.length + w.radarr.st.commands.length, 0);
  assert.equal(calls(w.radarr, 'POST', '/movie').length, 0);
  const item = r.report.items[0];
  assert.equal(item.outcome, 'not recognised');
  assert.match(item.reason, /More than one show is called "Hunter x Hunter" \(.*\), so none was picked/);
  assert.match(item.reason, /Hunter x Hunter \(1999\)/);
  assert.match(item.reason, /Hunter x Hunter \(2011\) \(2011\)/);
  assert.doesNotMatch(item.reason, /Greed Island/, 'only exact matches are named');
  assert.match(item.reason, /Radarr doesn't read it as a movie/);
  // Not recognised is final: the next run doesn't ask again.
  const before = calls(w.sonarr, 'GET', '/parse').length;
  const again = await w.run();
  assert.equal(again.code, 0);
  assert.equal(calls(w.sonarr, 'GET', '/parse').length, before);
});

importTest('a movie goes through Radarr: added unmonitored, no search, imported as a copy', async w => {
  const name = 'Perfect.Blue.1997.1080p.BluRay.x264-GRP';
  const folder = w.file(name, { folder: true });
  const file = path.join(folder, 'video.mkv');
  w.tr.st.torrents = [torrent(w.dl, { hashString: HASH1, name, status: 0 })];   // stopped after its seed ratio
  w.radarr.st.parse[name] = { title: name, parsedMovieInfo: { movieTitle: 'Perfect Blue', movieTitles: ['Perfect Blue'], year: 1997 } };
  w.radarr.st.lookup['Perfect Blue 1997'] = [
    { title: 'Perfect Blue', originalTitle: 'パーフェクトブルー', year: 1997, tmdbId: 10494, alternateTitles: [] },
    { title: 'Perfect Blue', year: 2002, tmdbId: 2, alternateTitles: [] },
  ];
  w.radarr.st.manual[folder] = () => {
    const movie = w.radarr.st.items.find(i => i.tmdbId === 10494);
    return [
      { path: path.join(folder, 'extra.mkv'), movie: movie ? { id: movie.id } : null, size: 10, quality: QUALITY, languages: [], releaseGroup: 'GRP', indexerFlags: 0, rejections: [] },
      { path: file, movie: movie ? { id: movie.id } : null, size: 9000, quality: QUALITY, languages: [], releaseGroup: 'GRP', indexerFlags: 0, rejections: [] },
    ];
  };
  const r = await w.run();
  assert.equal(r.code, 0, r.out);
  assert.equal(calls(w.sonarr, 'POST', '/series').length, 0);
  const added = calls(w.radarr, 'POST', '/movie');
  assert.equal(added.length, 1, r.out);
  const b = added[0].body;
  assert.equal(b.tmdbId, 10494);
  assert.equal(b.monitored, false);
  assert.equal(b.rootFolderPath, MOVIES);
  assert.equal(b.qualityProfileId, 1);
  assert.equal(b.addOptions.searchForMovie, false);
  const cmds = w.radarr.st.commands;
  assert.equal(cmds.length, 1);
  assert.deepEqual(cmds[0].body, { name: 'ManualImport', importMode: 'copy',
    files: [{ path: file, movieId: 100, quality: QUALITY, languages: [], releaseGroup: 'GRP', indexerFlags: 0 }] });
  assert.equal(r.report.items[0].outcome, 'added+imported');
  assert.equal(r.report.items[0].target, `${MOVIES}/Perfect Blue`);
});

importTest("torrents Sonarr or Radarr sent are left to them", async w => {
  w.file('Show.S01E01.1080p-GRP.mkv');
  w.file('Show.S01E02.1080p-GRP.mkv');
  w.file('Film.2020.1080p-GRP.mkv');
  w.tr.st.torrents = [
    torrent(w.dl, { hashString: HASH1, name: 'Show.S01E01.1080p-GRP.mkv' }),
    torrent(path.join(w.dl, 'tv'), { hashString: HASH2, name: 'Show.S01E02.1080p-GRP.mkv' }),
    torrent(w.dl, { hashString: '3d'.repeat(20), name: 'Film.2020.1080p-GRP.mkv' }),
  ];
  fs.mkdirSync(path.join(w.dl, 'tv'));
  fs.renameSync(path.join(w.dl, 'Show.S01E02.1080p-GRP.mkv'), path.join(w.dl, 'tv', 'Show.S01E02.1080p-GRP.mkv'));
  w.sonarr.st.history = [{ downloadId: HASH1.toUpperCase(), eventType: 'grabbed' }];
  w.sonarr.st.queue = [{ downloadId: HASH2.toUpperCase() }];
  w.radarr.st.history = [{ downloadId: '3D'.repeat(20), eventType: 'downloadFolderImported' }];
  const r = await w.run();
  assert.equal(r.code, 0, r.out);
  assert.equal(calls(w.sonarr, 'GET', '/parse').length + calls(w.radarr, 'GET', '/parse').length, 0, 'not even looked at');
  assert.deepEqual(r.report.items, []);
  assert.match(r.report.message, /Nothing new to import \(3 finished/);
});

importTest('unfinished, paused, checking, or broken torrents are left alone', async w => {
  for (const n of ['a', 'b', 'c', 'd', 'e']) w.file(n);
  fs.writeFileSync(path.join(w.dl, '.incomplete', 'f'), 'v');
  w.tr.st.torrents = [
    torrent(w.dl, { hashString: '01'.repeat(20), name: 'a', percentDone: 0.5, leftUntilDone: 100, status: 4 }),
    torrent(w.dl, { hashString: '02'.repeat(20), name: 'b', percentDone: 0.3, leftUntilDone: 100, status: 0 }),
    torrent(w.dl, { hashString: '03'.repeat(20), name: 'c', status: 2 }),
    torrent(w.dl, { hashString: '04'.repeat(20), name: 'd', error: 3 }),
    torrent('/somewhere/else', { hashString: '05'.repeat(20), name: 'e' }),
    torrent(path.join(w.dl, '.incomplete'), { hashString: '06'.repeat(20), name: 'f' }),
  ];
  const r = await w.run();
  assert.equal(r.code, 0, r.out);
  assert.equal(calls(w.sonarr, 'GET', '/parse').length, 0);
  assert.equal(calls(w.sonarr, 'GET', '/history').length, 0);
  assert.deepEqual(r.report.items, []);
  assert.deepEqual(r.memory, {});
});

importTest('a second run does nothing again', async w => {
  const name = 'Show.S01E01.1080p-GRP.mkv';
  const file = w.file(name);
  w.tr.st.torrents = [torrent(w.dl, { hashString: HASH1, name })];
  w.sonarr.st.parse[name] = { title: name, parsedEpisodeInfo: { seriesTitle: 'Show' }, series: { id: 3, path: `${SHOWS}/Show` } };
  w.sonarr.st.episodes[3] = [{ id: 31, hasFile: false }];
  w.sonarr.st.manual[file] = () => [{ path: file, series: { id: 3 }, episodes: [{ id: 31 }], quality: QUALITY, languages: [], rejections: [] }];
  const first = await w.run();
  assert.equal(first.code, 0, first.out);
  assert.equal(w.sonarr.st.commands.length, 1);
  const parses = calls(w.sonarr, 'GET', '/parse').length;
  const second = await w.run();
  assert.equal(second.code, 0, second.out);
  assert.equal(w.sonarr.st.commands.length, 1, 'not imported twice');
  assert.equal(calls(w.sonarr, 'GET', '/parse').length, parses, 'not even parsed again');
  assert.equal(second.report.items.length, 1, 'the earlier result stays, once');
  assert.equal(second.report.items[0].outcome, 'imported');
  assert.match(second.report.message, /Nothing new/);
});

importTest('a failed import is tried again, up to three runs', async w => {
  const name = 'Show.S01E01.1080p-GRP.mkv';
  const file = w.file(name);
  w.tr.st.torrents = [torrent(w.dl, { hashString: HASH1, name })];
  w.sonarr.st.parse[name] = { title: name, parsedEpisodeInfo: { seriesTitle: 'Show' }, series: { id: 3, path: `${SHOWS}/Show` } };
  w.sonarr.st.episodes[3] = [{ id: 31, hasFile: false }];
  w.sonarr.st.manual[file] = () => [{ path: file, series: { id: 3 }, episodes: [{ id: 31 }], quality: QUALITY, languages: [], rejections: [] }];
  w.sonarr.st.commandStatus = 'failed';
  for (let i = 1; i <= 4; i++) {
    const r = await w.run();
    assert.equal(r.code, 0, 'a failed item is not a failed run');
    assert.equal(w.sonarr.st.commands.length, Math.min(i, 3));
  }
  const r = await w.run();
  assert.equal(r.report.items.length, 3);
  assert.equal(r.report.items[0].outcome, 'failed');
  assert.match(r.report.items[0].reason, /Sonarr's import failed.*gave up after 3 tries/);
});

importTest('Sonarr not answering stops the run with a clear message', async w => {
  w.file('a');
  w.tr.st.torrents = [torrent(w.dl, { hashString: HASH1, name: 'a' })];
  w.sonarr.server.close();
  await new Promise(ok => setTimeout(ok, 100));
  const r = await w.run();
  assert.notEqual(r.code, 0);
  assert.match(r.out, /Sonarr doesn't answer/);
  assert.equal(r.report.result, 'failed');
  assert.match(r.report.message, /Sonarr doesn't answer.*systemctl status sonarr/);
  assert.deepEqual(w.tr.st.methods, [], "Transmission wasn't even asked");
});

importTest('Transmission with the wrong password stops the run', async w => {
  fs.writeFileSync(path.join(w.d, 'tr.auth'), 'tr:wrong\n');
  const r = await w.run();
  assert.notEqual(r.code, 0);
  assert.match(r.out, /Transmission wants a username and password/);
  assert.equal(r.report.result, 'failed');
});

importTest('without Sonarr and Radarr it does nothing, and says so', async w => {
  const r = await w.run({ WAPA_SONARR_XML: path.join(w.d, 'none.xml'), WAPA_RADARR_XML: path.join(w.d, 'none.xml') });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.report.result, 'off');
  assert.deepEqual(w.tr.st.methods, []);
});

importTest('a second run while one is going stops at once', async w => {
  const holder = spawn('flock', [path.join(w.d, 'import.lock'), 'sleep', '5']);
  await new Promise(ok => setTimeout(ok, 300));
  try {
    const r = await w.run();
    assert.equal(r.code, 0);
    assert.match(r.out, /Another autoimport run is going/);
    assert.equal(w.sonarr.calls.length, 0);
  } finally { holder.kill(); }
});
