// Unit tests for "What anime is this?" (web/js/whatanime.js): reading trace.moe's answer, times,
// episodes and errors. Then nginx.conf's /trace/search, run in a real nginx when one is
// installed: signed-in accounts only, pictures only, nothing about the browser passed on, and
// trace.moe's limits kept.
// Run with: node --test tests/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const wa = require('../web/js/whatanime.js');
const { freePort } = require('./port');

// trace.moe's answer to /search?anilistInfo&cutBorders (December 2026), trimmed: the AniList
// fields wapa-box reads, plus the media links it ignores.
const ANSWER = {
  quota: 100, quotaUsed: 12, frameCount: 1747909417, error: '',
  result: [
    { anilist: { id: 173, idMal: 173, title: { native: 'tactics', romaji: 'tactics', english: null }, isAdult: false, synonyms: ['タクティクス'] },
      filename: '[Exiled-Destiny]_Tactics_Ep01_(7A2FDBF4).mkv', episode: 1, from: 1180.889, at: 1180.931, to: 1181.014, similarity: 0.8312,
      video: 'https://api.trace.moe/video/173/x.mp4?t=1&now=1&token=t', image: 'https://api.trace.moe/image/173/x.jpg?t=1&now=1&token=t' },
    { anilist: { id: 154587, title: { native: '葬送のフリーレン', romaji: 'Sousou no Frieren', english: "Frieren: Beyond Journey's End" }, isAdult: false },
      episode: 28, from: 1395.5, at: 1396, to: 1398.25, similarity: 0.9731 },
    { anilist: { id: 5, title: { romaji: 'Adult' }, isAdult: true }, episode: 1, from: 1, to: 2, similarity: 0.99 },
    { anilist: 21, episode: null, from: 3725, to: 3725.4, similarity: 0.5 },
    { anilist: { id: 'x' }, similarity: 0.9 },
  ],
};

test("trace.moe's answer: best first, adult titles hidden, titles and quota", () => {
  const r = wa.traceResults(ANSWER);
  assert.deepEqual(r.results.map(m => m.id), [154587, 173, 21]);
  assert.equal(r.hidden, 1);
  assert.equal(r.quota, 100);
  assert.equal(r.used, 12);
  const [frieren, tactics, plain] = r.results;
  assert.equal(frieren.title, "Frieren: Beyond Journey's End", 'English first');
  assert.equal(frieren.romaji, 'Sousou no Frieren');
  assert.equal(frieren.native, '葬送のフリーレン');
  assert.equal(frieren.episode, 'Episode 28');
  assert.equal(tactics.title, 'tactics', 'romaji without an English title');
  assert.equal(plain.title, 'AniList 21', 'an answer without anilistInfo still shows');
  assert.equal(plain.episode, '');
  assert.equal(wa.similarity(frieren.similarity), '97.3%');
  assert.equal(wa.similarity(1), '100.0%');
  assert.ok(!JSON.stringify(r).includes('api.trace.moe'), 'the media links are dropped');
});

test('at most five matches; not an answer at all throws', () => {
  const many = { result: Array.from({ length: 9 }, (_, i) => ({ anilist: { id: i + 1, title: { romaji: `S${i}` } }, similarity: i / 10 })) };
  const r = wa.traceResults(many);
  assert.equal(r.results.length, 5);
  assert.equal(r.results[0].title, 'S8');
  assert.equal(r.quota, null);
  for (const bad of [null, 'x', {}, { result: 'x' }]) assert.throws(() => wa.traceResults(bad), /isn't a list of matches/);
});

test('times and episodes', () => {
  assert.equal(wa.timecode(0), '0:00');
  assert.equal(wa.timecode(1180.9), '19:40');
  assert.equal(wa.timecode(3725), '1:02:05');
  assert.equal(wa.timecode(-3), '0:00');
  assert.equal(wa.timecode('x'), '0:00');
  assert.equal(wa.traceEpisode(3), 'Episode 3');
  assert.equal(wa.traceEpisode([2, 1]), 'Episodes 1–2');
  assert.equal(wa.traceEpisode([7]), 'Episode 7');
  assert.equal(wa.traceEpisode('OVA'), 'Episode OVA');
  assert.equal(wa.traceEpisode('<b>'), '');
  assert.equal(wa.traceEpisode(null), '');
});

test('errors say what to do', () => {
  assert.match(wa.traceError(401), /Sign in again/);
  assert.match(wa.traceError(404), /sudo \.\/install\.sh/);
  assert.match(wa.traceError(413), /too big/);
  assert.match(wa.traceError(415), /PNG or JPEG/);
  assert.match(wa.traceError(402, 'Search quota depleted'), /used up/);
  assert.match(wa.traceError(402, 'Concurrency limit exceeded'), /Someone else is searching/);
  assert.match(wa.traceError(429), /Wait a minute/);
  assert.match(wa.traceError(502), /isn't answering/);
});

test('pictures are drawn at 1280 pixels on the long side at most', () => {
  assert.deepEqual(wa.fitSize(3840, 2160), { w: 1280, h: 720 });
  assert.deepEqual(wa.fitSize(1080, 2400), { w: 576, h: 1280 });
  assert.deepEqual(wa.fitSize(640, 360), { w: 640, h: 360 }, 'never larger');
  assert.deepEqual(wa.fitSize(0, 0), { w: 1, h: 1 });
  assert.equal(wa.TRACE_MAX_BYTES, 1024 * 1024);
});

// ---------- nginx ----------

const NGINX = ['/usr/sbin/nginx', '/usr/bin/nginx'].find(f => fs.existsSync(f));
const CONF = fs.readFileSync(path.join(ROOT, 'nginx.conf'), 'utf8');

// The site as install.sh writes it with Jellyseerr and downloads off (#@WEB is always kept),
// trace.moe and Jellyfin at a stand-in.
function site({ port, dir, stub }) {
  return CONF.split('\n').filter(l => !/#@(SEERR|SEERRJOBS|TR) /.test(l)).join('\n')
    .replace(/#@WEB /g, '')
    .replace(/@PORT@/g, String(port)).replace(/@ROOT@/g, dir).replace(/@RESOLVER@/g, '127.0.0.1')
    .replace('https://$trace/', `http://127.0.0.1:${stub}/`)
    .replaceAll('http://127.0.0.1:8096/', `http://127.0.0.1:${stub}/jf/`);
}

test('the trace.moe lines are marked #@WEB and need no downloads', () => {
  const marked = CONF.split('\n').filter(l => /trace|_signed_in/.test(l) && !/^\s*#(?!@WEB )/.test(l));
  assert.ok(marked.length > 10);
  for (const l of marked) assert.ok(l.includes('#@WEB '), `marked #@WEB: ${l.trim()}`);
});

test('nginx sends only the picture to trace.moe, for signed-in accounts, within its limits',
  { skip: !NGINX && 'nginx is not installed' }, async () => {
    const seen = [];
    const stub = http.createServer((req, res) => {
      if (req.url.startsWith('/jf/Users/Me')) {
        const token = /^MediaBrowser .*Token="(\w+)"/.exec(req.headers.authorization || '')?.[1];
        res.writeHead(token === 'good' ? 200 : 401, { 'Content-Type': 'application/json' }).end('{"Id":"u"}');
        return;
      }
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': 'cf=1' }).end(JSON.stringify(ANSWER));
      });
    });
    await new Promise(r => stub.listen(0, '127.0.0.1', r));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-trace-'));
    fs.chmodSync(dir, 0o755);
    const port = await freePort();
    fs.writeFileSync(path.join(dir, 'site.conf'), site({ port, dir, stub: stub.address().port }));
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
    try {
      const send = ({ method = 'POST', token, type = 'image/jpeg', body = Buffer.from('JPEGDATA'), headers = {} } = {}) => new Promise((resolve, reject) => {
        const h = { ...headers };
        if (type) h['Content-Type'] = type;
        if (token) h.Authorization = `MediaBrowser Client="wapa-box", Token="${token}"`;
        if (method === 'POST') h['Content-Length'] = body.length;
        const req = http.request({ host: '127.0.0.1', port, path: '/trace/search', method, headers: h }, res => {
          let out = '';
          res.on('data', d => { out += d; });
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: out }));
        });
        req.on('error', reject);
        if (method === 'POST') req.write(body);
        req.end();
      });
      for (let i = 0; i < 50; i++) {
        if (await send({ method: 'GET' }).then(() => true, () => false)) break;
        await new Promise(r => setTimeout(r, 100));
      }
      assert.equal((await send()).status, 401, 'no sign-in');
      assert.equal((await send({ token: 'bad' })).status, 401, 'a sign-in Jellyfin refuses');
      assert.equal((await send({ token: 'good', type: 'text/plain' })).status, 415, 'pictures only');
      assert.equal((await send({ token: 'good', method: 'GET' })).status, 403, 'POST only');
      assert.equal(seen.length, 0, 'trace.moe was not asked');

      const picture = Buffer.alloc(300 * 1024, 7);
      const ok = await send({ token: 'good', body: picture, headers: { Cookie: 'wapa=secret', Referer: 'http://wapa.local/', 'X-Forwarded-For': '1.2.3.4' } });
      assert.equal(ok.status, 200);
      assert.equal(wa.traceResults(JSON.parse(ok.body)).results.length, 3);
      assert.equal(ok.headers['set-cookie'], undefined);
      assert.equal(seen.length, 1);
      assert.equal(seen[0].method, 'POST');
      assert.equal(seen[0].url, '/search?anilistInfo&cutBorders');
      assert.equal(seen[0].headers['content-type'], 'image/jpeg');
      assert.ok(seen[0].body.equals(picture), 'the picture arrives whole');
      for (const k of ['cookie', 'authorization', 'referer', 'x-forwarded-for', 'x-real-ip']) assert.equal(seen[0].headers[k], undefined, `${k} is not passed on`);
      assert.match(seen[0].headers['user-agent'], /^wapa-box /);

      assert.equal((await send({ token: 'good', body: Buffer.alloc(2 * 1024 * 1024 + 10) })).status, 413, '2 MB at most');

      // About 6 a minute per device (with a burst of 5), then a polite refusal.
      const burst = [];
      for (let i = 0; i < 6; i++) burst.push((await send({ token: 'good' })).status);
      assert.ok(burst.includes(429), `too many searches are refused: ${burst.join(' ')}`);
    } finally {
      ngx.kill('SIGQUIT');
      await new Promise(r => ngx.once('exit', r));
      stub.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
