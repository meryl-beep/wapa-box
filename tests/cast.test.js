// Casting (PLAN 2.13, web/js/cast.js). The helpers that make what a TV plays: the cast link
// address (never the token), the file or Jellyfin's HLS, the subtitle tracks, and the progress
// reports, checked against the shapes nginx and the sign-in service let through. Then nginx's
// /cast/ for real, in front of the real sign-in service (auth/wapa-auth.py) and a stand-in
// Jellyfin: the token goes to Jellyfin in a header and nowhere else, only the shapes a TV plays,
// CORS for the Chromecast, the token taken out of text answers, and the page's CSP.
// tests/auth_test.py tests the links themselves (expiry, another item, sign-out, odd addresses).
// Run with: node --test tests/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const { spawn, spawnSync } = require('node:child_process');
const { freePort } = require('./port');

const ROOT = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n');

const ctx = vm.createContext({ console, URLSearchParams, URL, crypto: globalThis.crypto, performance });
for (const file of ['core.js', 'playback.js', 'cast.js']) {
  vm.runInContext(read(`web/js/${file}`), ctx, { filename: file });
}
const h = vm.runInContext('({ castCapable, castAddress, castMedia, castReport, castId, deviceProfile, CAST_SUPPORT, CAST_SDK })', ctx);
const plain = x => JSON.parse(JSON.stringify(x));

// The shapes nginx's /cast/ location lets through, and the sign-in service's own (CAST_PATH).
const NGINX_CAST = new RegExp(`${/location ~ "(\^\/cast\/[^"]+)\\z" \{/.exec(read('nginx.conf'))[1]}$`);
const pyParts = /^CAST_PATH = re\.compile\(\n((?:\s+r'[^']*'\n?)+)\)/m.exec(read('auth/wapa-auth.py'))[1];
const SERVICE_CAST = new RegExp(`^${[...pyParts.matchAll(/r'([^']*)'/g)].map(m => m[1]).join('').replace(/\(\?P</g, '(?<')}$`);
const REFUSED = /[?&](?:api_?key|enabletrickplay|enablesubtitlesinmanifest)=/i;

const LINK = '0123456789abcdef'.repeat(2);
const ORIGIN = 'https://box.example.net';
const ITEM = 'f00dfeedf00dfeedf00dfeedf00dfeed';
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

// Every address a TV is given passes nginx's location and the sign-in service's check.
function passes(url) {
  const u = new URL(url);
  assert.equal(u.origin, ORIGIN, url);
  assert.match(u.pathname, NGINX_CAST, `nginx: ${url}`);
  assert.match(u.pathname, SERVICE_CAST, `service: ${url}`);
  assert.doesNotMatch(url, REFUSED, url);
  for (const [k, v] of u.searchParams) if (k.toLowerCase() === 'subtitlemethod') assert.equal(v, 'Encode', url);
}

// ---------- Which browsers get Google's code ----------

test('Google Cast is offered in Chrome, Edge and other Chromium browsers on a secure page, not on the TV screen', () => {
  const yes = [
    { ua: CHROME, secure: true },
    { ua: CHROME.replace('Chrome/', 'HeadlessChrome/'), secure: true },
    { ua: `${CHROME} Edg/140.0.0.0`, brands: [{ brand: 'Microsoft Edge' }], secure: true },
    { ua: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36', secure: true },
    { ua: 'Mozilla/5.0', brands: [{ brand: 'Chromium' }], secure: true },
  ];
  for (const c of yes) assert.equal(h.castCapable(c), true, c.ua);
  const no = [
    { ua: CHROME, secure: false },                       // plain HTTP on the network: Chrome refuses
    { ua: CHROME, secure: true, tv: true },              // the TV screen itself
    { ua: 'Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0', secure: true },
    { ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15', secure: true },
    { ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/140.0 Mobile/15E148 Safari/604.1', secure: true },
    {},
  ];
  for (const c of no) assert.equal(h.castCapable(c), false, JSON.stringify(c));
});

test("the TV gets the profile every Chromecast plays: H.264 with AAC or MP3 in MP4, and HLS for the rest", () => {
  const p = plain(h.deviceProfile(h.CAST_SUPPORT));
  assert.deepEqual(p.DirectPlayProfiles.map(d => [d.Container, d.VideoCodec, d.AudioCodec]), [['mp4,m4v', 'h264', 'aac,mp3']]);
  assert.equal(p.TranscodingProfiles[0].Protocol, 'hls');
  assert.equal(h.CAST_SDK, 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1');
});

// ---------- Addresses ----------

test('a /jf/ address becomes the same one under the cast link, with any sign-in taken out', () => {
  assert.equal(h.castAddress(`/jf/Videos/${ITEM}/stream?static=true&ApiKey=secret&MediaSourceId=${ITEM}`, ORIGIN, LINK),
    `${ORIGIN}/cast/${LINK}/Videos/${ITEM}/stream?static=true&MediaSourceId=${ITEM}`);
  assert.equal(h.castAddress(`/jf/Items/${ITEM}/Images/Primary?api_key=secret`, ORIGIN, LINK), `${ORIGIN}/cast/${LINK}/Items/${ITEM}/Images/Primary`);
  assert.equal(h.castAddress(`/jf/Items/${ITEM}/Images/Primary?APIKEY=secret&maxHeight=720`, ORIGIN, LINK),
    `${ORIGIN}/cast/${LINK}/Items/${ITEM}/Images/Primary?maxHeight=720`);
  // Jellyfin's ids with dashes or capitals, as the cast addresses write them.
  assert.equal(h.castAddress('/jf/Videos/C1C2C3C4-D1D2-E1E2-F1F2-A1A2A3A4A5A6/stream', ORIGIN, LINK),
    `${ORIGIN}/cast/${LINK}/Videos/c1c2c3c4d1d2e1e2f1f2a1a2a3a4a5a6/stream`);
  assert.equal(h.castId('C1C2C3C4-D1D2-E1E2-F1F2-A1A2A3A4A5A6'), 'c1c2c3c4d1d2e1e2f1f2a1a2a3a4a5a6');
  // Nothing else is turned into a cast address.
  for (const [url, link] of [['/auth/cast/new', LINK], ['https://elsewhere/jf/Videos/x', LINK], [`/jfx/Videos/${ITEM}/stream`, LINK],
    [`/jf/Videos/${ITEM}/stream`, 'short'], [`/jf/Videos/${ITEM}/stream`, LINK.toUpperCase()], [null, LINK]]) {
    assert.equal(h.castAddress(url, ORIGIN, link), null, `${url} ${link}`);
  }
});

// A 4K remux (MKV, not for a Chromecast as it is) and a 1080p web file that is.
const REMUX = {
  Id: ITEM, Container: 'mkv', Bitrate: 78e6, DefaultAudioStreamIndex: 1, SupportsDirectPlay: false,
  MediaStreams: [
    { Index: 0, Type: 'Video', Codec: 'hevc', Width: 3840, Height: 2160 },
    { Index: 1, Type: 'Audio', Codec: 'ac3', Channels: 6, Language: 'eng', IsDefault: true },
    { Index: 2, Type: 'Subtitle', Codec: 'subrip', Language: 'eng', IsTextSubtitleStream: true, DisplayTitle: 'English' },
    { Index: 3, Type: 'Subtitle', Codec: 'ass', Language: 'jpn', IsTextSubtitleStream: true, DisplayTitle: 'Japanese - ASS' },
    { Index: 4, Type: 'Subtitle', Codec: 'pgssub', Language: 'eng', IsTextSubtitleStream: false, DisplayTitle: 'English - PGS' },
  ],
};
const WEB = {
  Id: 'ABCDEF01-2345-6789-ABCD-EF0123456789', Container: 'mp4', Bitrate: 9e6, DefaultAudioStreamIndex: 1, SupportsDirectPlay: true,
  MediaStreams: [
    { Index: 0, Type: 'Video', Codec: 'h264', Width: 1920, Height: 1080 },
    { Index: 1, Type: 'Audio', Codec: 'aac', Channels: 2, Language: 'eng', IsDefault: true },
    { Index: 2, Type: 'Audio', Codec: 'aac', Channels: 2, Language: 'ger' },
    { Index: 3, Type: 'Subtitle', Codec: 'srt', Language: 'eng', IsTextSubtitleStream: true, DisplayTitle: 'English' },
  ],
};
const media = (source, more = {}) => plain(h.castMedia({
  itemId: ITEM, source, playSessionId: 'ps1', deviceId: 'dev1', audio: 1, sub: null, link: LINK, origin: ORIGIN, ...more,
}));

test('a file the TV plays as it is: the file itself, with the text subtitles as WebVTT tracks', () => {
  const m = media(WEB, { sub: 3 });
  const src = 'abcdef0123456789abcdef0123456789';
  assert.equal(m.url, `${ORIGIN}/cast/${LINK}/Videos/${ITEM}/stream?static=true&MediaSourceId=${src}&PlaySessionId=ps1&DeviceId=dev1`);
  assert.equal(m.contentType, 'video/mp4');
  assert.equal(m.method, 'DirectPlay');
  assert.equal(m.sourceId, src);
  assert.deepEqual(m.tracks, [{ id: 4, index: 3, name: 'English', language: 'eng',
    url: `${ORIGIN}/cast/${LINK}/Videos/${ITEM}/${src}/Subtitles/3/Stream.vtt` }]);
  assert.deepEqual(m.active, [4], 'the chosen subtitle shows');
  assert.equal(m.burn, false);
  assert.equal(m.poster, `${ORIGIN}/cast/${LINK}/Items/${ITEM}/Images/Primary?maxHeight=720&quality=90`);
  for (const url of [m.url, m.poster, ...m.tracks.map(t => t.url)]) passes(url);
});

test("another audio track than the file's own, or a file the TV can't play: Jellyfin's HLS at 1080p", () => {
  const m = media(WEB, { audio: 2 });
  assert.equal(m.contentType, 'application/x-mpegURL');
  assert.equal(m.method, 'Transcode');
  assert.match(m.url, new RegExp(`^${ORIGIN}/cast/${LINK}/Videos/${ITEM}/master\\.m3u8\\?`));
  const q = new URL(m.url).searchParams;
  assert.equal(q.get('AudioStreamIndex'), '2');
  assert.equal(q.get('VideoCodec'), 'h264');
  assert.equal(q.get('MaxHeight'), '1080');
  assert.equal(q.get('VideoBitRate'), '20000000');
  passes(m.url);
  const r = media(REMUX, { sub: 3 });
  assert.equal(r.contentType, 'application/x-mpegURL');
  assert.equal(new URL(r.url).searchParams.get('MaxHeight'), '1080', 'a 4K file comes down to 1080p');
  assert.deepEqual(r.tracks.map(t => [t.id, t.index]), [[3, 2], [4, 3]], 'styled ASS goes as plain WebVTT');
  assert.deepEqual(r.active, [4]);
  passes(r.url);
});

test('a picture subtitle can only be burned in: HLS with the subtitle in the picture, no side track on', () => {
  const m = media(REMUX, { sub: 4 });
  const q = new URL(m.url).searchParams;
  assert.equal(q.get('SubtitleStreamIndex'), '4');
  assert.equal(q.get('SubtitleMethod'), 'Encode');
  assert.equal(m.burn, true);
  assert.equal(m.sub, 4);
  assert.deepEqual(m.active, []);
  passes(m.url);
  // Even a direct-play file is transcoded for it.
  const w = media({ ...WEB, MediaStreams: [...WEB.MediaStreams, { Index: 9, Type: 'Subtitle', Codec: 'pgssub', IsTextSubtitleStream: false }] }, { sub: 9 });
  assert.equal(w.method, 'Transcode');
});

test('no address the TV gets ever carries a sign-in', () => {
  for (const m of [media(WEB), media(WEB, { audio: 2, sub: 3 }), media(REMUX, { sub: 4 })]) {
    assert.doesNotMatch(JSON.stringify(m), /api_?key|token/i);
  }
});

test("progress reports for what the TV plays: its own play session, position in ticks, the TV's tracks", () => {
  const now = { itemId: ITEM, sourceId: ITEM, playSessionId: 'ps9', method: 'Transcode', audio: 2, sub: null };
  assert.deepEqual(plain(h.castReport(now, 61.5, true)), {
    ItemId: ITEM, MediaSourceId: ITEM, PlaySessionId: 'ps9', PositionTicks: 615000000, IsPaused: true, CanSeek: true,
    PlayMethod: 'Transcode', AudioStreamIndex: 2, SubtitleStreamIndex: -1,
  });
  const r = plain(h.castReport({ ...now, audio: null, sub: 3 }, -4, false));
  assert.equal(r.PositionTicks, 0);
  assert.equal(r.IsPaused, false);
  assert.equal(r.SubtitleStreamIndex, 3);
  assert.equal('AudioStreamIndex' in r, false);
});

test('nginx and the sign-in service agree on the shapes a TV may ask for', () => {
  const ok = [`Videos/${ITEM}/master.m3u8`, `Videos/${ITEM}/main.m3u8`, `Videos/${ITEM}/stream`, `Videos/${ITEM}/stream.mkv`,
    `Videos/${ITEM}/hls1/main/0.ts`, `Videos/${ITEM}/hls1/main/-1.mp4`, `Videos/${ITEM}/hls1/main/12.m4s`,
    `Videos/${ITEM}/${ITEM}/Subtitles/3/Stream.vtt`, `Videos/${ITEM}/${ITEM}/Subtitles/3/0/Stream.vtt`,
    `Items/${ITEM}/Images/Primary`, `Items/${ITEM}/Images/Backdrop/0`, `Items/${ITEM}/Images/Thumb`];
  const no = [`Videos/${ITEM}/Download`, `Videos/${ITEM}/stream/x`, `Videos/${ITEM}/../Users/Me`, `Users/${ITEM}/Items`,
    `Items/${ITEM}/PlaybackInfo`, `Items/${ITEM}/Images/Logo`, `Videos/${ITEM.toUpperCase()}/stream`, `Videos/${ITEM}/%2e/stream`,
    `Videos/${ITEM}/${ITEM}/Subtitles/3/Stream.ass`, `Videos/${ITEM}//stream`, `Sessions/Playing`];
  for (const p of ok) {
    assert.match(`/cast/${LINK}/${p}`, NGINX_CAST, `nginx: ${p}`);
    assert.match(`/cast/${LINK}/${p}`, SERVICE_CAST, `service: ${p}`);
  }
  for (const p of no) {
    assert.doesNotMatch(`/cast/${LINK}/${p}`, NGINX_CAST, `nginx: ${p}`);
    assert.doesNotMatch(`/cast/${LINK}/${p}`, SERVICE_CAST, `service: ${p}`);
  }
});

test('install.sh tells the sign-in service the HTTPS address, and only when HTTPS is on', () => {
  const install = read('install.sh');
  assert.match(install, /^cast_base=$/m);
  assert.match(install, /if \[\[ \$HTTPS == on \]\]; then auth_https=1; cast_base=https:\/\/\$HTTPS_NAME; fi/);
  assert.match(install, /^Environment=WAPA_CAST_BASE=\$cast_base$/m);
});

// ---------- nginx, for real ----------

const NGINX = ['/usr/sbin/nginx', '/usr/bin/nginx'].find(f => fs.existsSync(f));
const PYTHON = (process.env.PATH || '').split(':').filter(Boolean).map(d => path.join(d, 'python3')).find(f => fs.existsSync(f));
const UID = 'a'.repeat(32);
const FILM = '5'.repeat(32);
const OTHER = '6'.repeat(32);
const TOKEN = `tok${'7'.repeat(29)}`;       // the account's sign-in, as Jellyfin gave it out
const SIGNIN = { Authorization: `MediaBrowser Client="wapa-box", Device="Browser", DeviceId="d1", Version="1", Token="${TOKEN}"` };
const BASE = 'https://box.example.net';

// The site in a real nginx, with the real sign-in service on a unix socket and a stand-in
// Jellyfin that knows one account and two items, and keeps every other request it gets.
async function castSite(fn) {
  const reached = [];
  const jf = http.createServer((req, res) => {
    const token = /Token="([^"]*)"/.exec(req.headers.authorization || '')?.[1];
    const json = (status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (req.url === '/Users/Me') return token === TOKEN ? json(200, { Id: UID, Name: 'alex', Policy: { IsAdministrator: false } }) : res.writeHead(401).end();
    const item = /^\/Users\/(\w+)\/Items\/(\w+)$/.exec(req.url);
    if (item) return token === TOKEN && item[1] === UID && [FILM, OTHER].includes(item[2]) ? json(200, { Id: item[2], RunTimeTicks: 36e9 }) : res.writeHead(404).end();
    reached.push({ method: req.method, url: req.url, headers: req.headers });
    // What a Jellyfin answer might carry that must not reach the TV: its own CORS and a cookie.
    const own = { 'Access-Control-Allow-Origin': 'https://jellyfin.example', 'Set-Cookie': 'jf=1' };
    if (/\/master\.m3u8\?/.test(req.url)) {
      return res.writeHead(200, { ...own, 'Content-Type': 'application/vnd.apple.mpegurl' })
        .end(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nmain.m3u8?MediaSourceId=${FILM}&api_key=${TOKEN}\n`);
    }
    if (/\/Stream\.vtt$/.test(req.url)) return res.writeHead(200, { ...own, 'Content-Type': 'text/vtt' }).end(`WEBVTT\n\n00:00.000 --> 00:01.000\nkey ${TOKEN}\n`);
    if (/\/stream\?/.test(req.url)) return res.writeHead(206, { ...own, 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-3/100', 'Accept-Ranges': 'bytes' }).end('ftyp');
    if (/\/Images\//.test(req.url)) return res.writeHead(200, { ...own, 'Content-Type': 'image/jpeg' }).end('jpeg');
    return res.writeHead(404).end();
  });
  await new Promise(r => jf.listen(0, '127.0.0.1', r));
  jf.unref();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-cast-'));
  fs.chmodSync(dir, 0o755);
  fs.writeFileSync(path.join(dir, 'index.html'), 'wapa-box');
  fs.chmodSync(path.join(dir, 'index.html'), 0o644);
  fs.writeFileSync(path.join(dir, 'jellyfin.key'), `${'0'.repeat(32)}\n`);
  const sock = path.join(dir, 'auth.sock');
  const listen = await freePort();
  const text = read('nginx.conf').split('\n').filter(l => !/#@(SEERR|SEERRJOBS|TR|GAMES|TV) /.test(l)).join('\n')
    .replaceAll('#@WEB ', '').replace(/@RESOLVER@/g, '127.0.0.1').replace(/@PORT@/g, String(listen)).replace(/@ROOT@/g, dir)
    .replaceAll('http://unix:/run/wapa-box-auth/auth.sock:', `http://unix:${sock}:`)
    .replaceAll('http://127.0.0.1:8096', `http://127.0.0.1:${jf.address().port}`);
  assert.doesNotMatch(text.replace('# @HOME_NETS@', ''), /@[A-Z_]+@/, 'no placeholder left');
  fs.writeFileSync(path.join(dir, 'site.conf'), text);
  const temp = ['client_body', 'proxy', 'fastcgi', 'uwsgi', 'scgi'].map(k => `${k}_temp_path ${path.join(dir, k)};`).join(' ');
  fs.writeFileSync(path.join(dir, 'nginx.conf'), `${process.getuid?.() === 0 ? 'user root root;' : ''}
pid ${dir}/nginx.pid;
error_log ${dir}/error.log;
events { worker_connections 64; }
http { access_log off; ${temp} include ${dir}/site.conf; }
`);
  const conf = path.join(dir, 'nginx.conf');
  let ngx = null;
  const ended = p => (!p || p.exitCode !== null || p.signalCode !== null ? Promise.resolve() : new Promise(r => p.once('exit', r)));
  let log = '';
  const service = spawn(PYTHON, ['-I', path.join(ROOT, 'auth', 'wapa-auth.py')], {
    env: {
      PATH: process.env.PATH, WAPA_AUTH_SOCK: sock, WAPA_AUTH_STATE: path.join(dir, 'state'),
      WAPA_JF: `http://127.0.0.1:${jf.address().port}`, WAPA_ANILIST: 'http://127.0.0.1:9', WAPA_CONF: path.join(dir, 'wapa-box.conf'),
      WAPA_JF_KEY_FILE: path.join(dir, 'jellyfin.key'), WAPA_CAST_BASE: BASE, http_proxy: 'http://127.0.0.1:9',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  service.stdout.on('data', d => { log += d; });
  service.stderr.on('data', d => { log += d; });
  const ask =(method, p, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const hd = { ...headers };
    if (body !== undefined) hd['Content-Type'] = 'application/json';
    const req = http.request({ host: '127.0.0.1', port: listen, path: p, method, headers: hd }, res => {
      let data = '';
      res.on('data', d => { data += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    req.end(body);
  });
  try {
    const t = spawnSync(NGINX, ['-t', '-q', '-c', conf], { encoding: 'utf8' });
    assert.equal(t.status, 0, t.stderr);
    ngx = spawn(NGINX, ['-c', conf, '-g', 'daemon off;'], { stdio: 'ignore' });
    let up = false;
    for (let i = 0; i < 100 && !up; i++) {
      up = await ask('GET', '/auth/cast').then(r => r.status === 200, () => false);
      if (!up) await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(up, `nginx and the sign-in service answer: ${log}`);
    await fn({ ask, reached, log: () => log });
  } finally {
    ngx?.kill('SIGQUIT');
    service.kill('SIGTERM');
    await Promise.all([ended(ngx), ended(service)]);
    jf.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const skip = (!NGINX && 'nginx is not installed') || (!PYTHON && 'python3 is not installed');

test('nginx: a cast link plays its item; the sign-in goes to Jellyfin in a header, and nothing of the TV\'s but the range', { skip }, async () => {
  await castSite(async ({ ask, reached, log }) => {
    let r = await ask('GET', '/auth/cast');
    assert.equal(JSON.parse(r.body).base, BASE);
    r = await ask('POST', '/auth/cast/new', { headers: SIGNIN, body: JSON.stringify({ ItemId: FILM }) });
    assert.equal(r.status, 200, r.body);
    const { id } = JSON.parse(r.body);
    assert.match(id, /^[0-9a-f]{32}$/);
    const base = `/cast/${id}/Videos/${FILM}`;

    r = await ask('GET', `${base}/stream?static=true&MediaSourceId=${FILM}`, { headers: {
      Authorization: 'MediaBrowser Token="someone-elses"', 'X-Emby-Token': 'someone-elses', Cookie: 'wapa=1',
      Range: 'bytes=0-3', Origin: 'https://www.gstatic.com', 'Accept-Encoding': 'gzip', 'X-Wapa-Cast-Auth': 'MediaBrowser Token="x"',
    } });
    assert.equal(r.status, 206);
    assert.equal(r.body, 'ftyp');
    const got = reached.at(-1);
    assert.equal(got.url, `/Videos/${FILM}/stream?static=true&MediaSourceId=${FILM}`);
    assert.equal(got.headers.authorization, `MediaBrowser Token="${TOKEN}"`, 'the sign-in, from the service');
    assert.equal(got.headers.range, 'bytes=0-3');
    for (const name of ['x-emby-token', 'cookie', 'origin', 'accept-encoding', 'x-wapa-cast-auth']) {
      assert.equal(got.headers[name], undefined, `${name} isn't passed on`);
    }
    // The TV's player may fetch from Google's page: any origin, and the range headers readable.
    assert.equal(r.headers['access-control-allow-origin'], '*');
    assert.match(r.headers['access-control-expose-headers'], /Content-Range/);
    assert.equal(r.headers['set-cookie'], undefined);
    assert.equal(r.headers['x-wapa-cast-auth'], undefined);
    assert.equal(r.headers['x-wapa-cast-token'], undefined);

    // Text answers come back with the token taken out, whatever Jellyfin wrote.
    r = await ask('GET', `${base}/master.m3u8?MediaSourceId=${FILM}&VideoCodec=h264`);
    assert.equal(r.status, 200);
    assert.match(r.body, /^#EXTM3U\n/);
    assert.match(r.body, new RegExp(`main\\.m3u8\\?MediaSourceId=${FILM}&api_key=\\n`));
    r = await ask('GET', `/cast/${id}/Videos/${FILM}/${FILM}/Subtitles/3/Stream.vtt`);
    assert.equal(r.status, 200);
    assert.match(r.body, /^WEBVTT/);
    assert.ok(!r.body.includes(TOKEN));
    r = await ask('GET', `/cast/${id}/Items/${FILM}/Images/Primary?maxHeight=720&quality=90`);
    assert.equal(r.status, 200);

    // A browser's preflight is answered without asking anyone; other methods are refused.
    const n = reached.length;
    r = await ask('OPTIONS', `${base}/stream`, { headers: { Origin: 'https://www.gstatic.com', 'Access-Control-Request-Headers': 'range' } });
    assert.equal(r.status, 204);
    assert.equal(r.headers['access-control-allow-origin'], '*');
    assert.match(r.headers['access-control-allow-headers'], /Range/);
    assert.equal((await ask('POST', `${base}/stream`, { body: '{}' })).status, 403);
    assert.equal((await ask('DELETE', `${base}/stream`)).status, 403);
    assert.equal(reached.length, n, 'Jellyfin was not asked');

    // Signing out ends the link.
    assert.equal((await ask('POST', '/auth/cast/revoke', { headers: SIGNIN, body: '{}' })).status, 204);
    assert.equal((await ask('GET', `${base}/stream?static=true`)).status, 403);
    assert.equal(reached.length, n);
    assert.ok(!log().includes(TOKEN), 'the token is never logged');
    assert.ok(!log().includes(id), 'nor the link');
  });
});

test('nginx: other items, other links, odd addresses and the check itself get nowhere', { skip }, async () => {
  await castSite(async ({ ask, reached }) => {
    const r = await ask('POST', '/auth/cast/new', { headers: SIGNIN, body: JSON.stringify({ ItemId: FILM }) });
    const { id } = JSON.parse(r.body);
    const base = `/cast/${id}/Videos/${FILM}`;
    const tries = [
      [`/cast/${id}/Videos/${OTHER}/stream`, 403],                   // another item
      [`/cast/${id}/Items/${OTHER}/Images/Primary`, 403],
      [`/cast/${'0'.repeat(32)}/Videos/${FILM}/stream`, 403],        // a link that doesn't exist
      [`${base}/stream?ApiKey=x`, 403],                                // a sign-in of its own
      [`${base}/stream?api_key=${TOKEN}`, 403],
      [`${base}/master.m3u8?EnableTrickplay=true`, 403],              // would put the token in a playlist
      [`${base}/master.m3u8?SubtitleMethod=Hls`, 403],
      [`${base}/stre%61m`, 403],                                       // nginx reads it as stream; the service sees the %
      [`/cast/${id}/Users/Me`, 404],                                   // other things Jellyfin answers
      [`/cast/${id}/Users/${UID}/Items/${FILM}`, 404],
      [`${base}/Download`, 404],
      [`/cast/${id}/Items/${FILM}/PlaybackInfo`, 404],
      [`${base}/%2e%2e/%2e%2e/Users/Me`, 404],
      [`${base}/stream%3FApiKey=x`, 404],
      ['/cast/check', 404],                                            // the service's check, from outside
      ['/auth/../cast/check', 404],
      ['/auth/%2e%2e/cast/check', 404],
      ['/auth/cast/check', 404],
      ['/_cast', 404],
    ];
    for (const [p, status] of tries) {
      const a = await ask('GET', p, { headers: { 'X-Original-URI': `${base}/stream` } });
      assert.equal(a.status, status, p);
      assert.equal(a.headers['x-wapa-cast-auth'], undefined, p);
      assert.equal(a.headers['x-wapa-cast-token'], undefined, p);
      assert.ok(!a.body.includes(TOKEN), p);
    }
    assert.deepEqual(reached, [], 'Jellyfin was never asked');
  });
});

test("nginx: the page's CSP lets in Google's Cast scripts and nothing else from outside", { skip }, async () => {
  await castSite(async ({ ask }) => {
    const csp = (await ask('GET', '/')).headers['content-security-policy'];
    assert.match(csp, /^frame-ancestors 'none'; script-src 'self' 'wasm-unsafe-eval' /);
    const scripts = /script-src ([^;]+)/.exec(csp)[1].split(' ');
    assert.deepEqual(scripts.filter(s => /^https?:/.test(s)),
      ['https://www.gstatic.com/cv/js/sender/', 'https://www.gstatic.com/cast/sdk/libs/sender/', 'https://www.gstatic.com/eureka/clank/']);
    assert.ok(!scripts.includes("'unsafe-inline'") && !scripts.includes("'unsafe-eval'") && !scripts.includes('*'));
    assert.match(csp, /worker-src 'self' blob:/);
    // JASSUB's worker comes with its own policy: Emscripten makes some of its functions with
    // new Function, which a worker may do only when its own file's policy allows it.
    const worker = (await ask('GET', '/vendor/jassub/jassub-worker.js')).headers['content-security-policy'];
    assert.match(worker, /^frame-ancestors 'none'; script-src /);
    const workerScripts = /script-src ([^;]+)/.exec(worker)[1].split(' ');
    assert.ok(workerScripts.includes("'unsafe-eval'") && workerScripts.includes("'wasm-unsafe-eval'"), worker);
    assert.deepEqual(workerScripts.filter(s => /^https?:|^chrome-extension:/.test(s)), [], 'nothing from elsewhere in the worker');
    const other = (await ask('GET', '/vendor/jassub/jassub.umd.js')).headers['content-security-policy'];
    assert.equal(other, csp, "JASSUB's other files have the page's policy");
  });
});
