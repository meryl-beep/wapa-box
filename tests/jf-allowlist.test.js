// nginx.conf's /jf/ allow-list: only the Jellyfin requests wapa-box's browser code makes are
// passed on to Jellyfin; anything else under /jf/ gets 404. Three checks:
//   1. Every Jellyfin call in web/js/ is in the list below (CALLS), so a new call can't be
//      forgotten: it fails here until it has a line in nginx.conf and in CALLS.
//   2. Real nginx, rendered the way install.sh renders it, in front of a stand-in Jellyfin:
//      every call passes (in any letter case, with a trailing slash), unused parts of Jellyfin
//      get 404 in every spelling tried, and the password sign-in, web page and PIN reset blocks
//      still answer as before.
//   3. Every path the preview's mock Jellyfin (preview/mock.js) answers is allowed too. The
//      browser tests run against the mock, not nginx, so this keeps the two in step.
// Run with: node --test tests/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const { freePort } = require('./port');

const ROOT = path.join(__dirname, '..');
const CONF = fs.readFileSync(path.join(ROOT, 'nginx.conf'), 'utf8');
const MOCK = fs.readFileSync(path.join(ROOT, 'preview', 'mock.js'), 'utf8');
const NGINX = ['/usr/sbin/nginx', '/usr/bin/nginx'].find(f => fs.existsSync(f));

// Realistic Jellyfin ids: 32 hex digits, and the dashed form some answers use.
const USER = '4d7c2f0a9b1e4c3d8e5f6a7b8c9d0e1f';
const ITEM = 'f3a8e2b1c4d5468798a0b1c2d3e4f5a6';
const SOURCE = '0b9c8d7e6f5a4b3c2d1e0f9a8b7c6d5e';
const DASHED = 'f3a8e2b1-c4d5-4687-98a0-b1c2d3e4f5a6';
const TOKEN = '6b5a4c3d2e1f0a9b8c7d6e5f4a3b2c1d';

// ---------- 1. What web/js/ calls ----------

// Each Jellyfin call in web/js/, as the code writes it (ids and other ${...} parts shown as {},
// query string left off), with the requests it makes. These all must pass nginx.
const CALLS = {
  // Sign-in and the server's name
  '/System/Info/Public': [['GET', '/System/Info/Public']],
  '/QuickConnect/Enabled': [['GET', '/QuickConnect/Enabled']],
  '/QuickConnect/Initiate': [['POST', '/QuickConnect/Initiate']],
  '/QuickConnect/Connect': [['GET', '/QuickConnect/Connect?secret=8f2e6c4a1b3d5f7e9a0c2e4f6a8b0d1c']],
  '/QuickConnect/Authorize': [['POST', '/QuickConnect/Authorize?code=123456']],
  '/Users/AuthenticateWithQuickConnect': [['POST', '/Users/AuthenticateWithQuickConnect']],
  // Home, libraries, search, title pages
  '/Users/{}/Views': [['GET', `/Users/${USER}/Views`]],
  '/Users/{}/Items': [['GET', `/Users/${USER}/Items?searchTerm=frieren&Recursive=true&IncludeItemTypes=Movie%2CSeries%2CEpisode&Limit=50`],
    ['GET', `/Users/${USER}/Items?PersonIds=${ITEM}&Recursive=true&StartIndex=0&Limit=100`]],
  '/Users/{}/Items/Resume': [['GET', `/Users/${USER}/Items/Resume?Limit=12&MediaTypes=Video`]],
  '/Users/{}/Items/Latest': [['GET', `/Users/${USER}/Items/Latest?Limit=16&ParentId=${ITEM}`]],
  '/Users/{}/Items/{}': [['GET', `/Users/${USER}/Items/${ITEM}?Fields=MediaSources`], ['GET', `/Users/${USER}/Items/${DASHED}`]],
  '/Users/{}/{}/{}': [['POST', `/Users/${USER}/PlayedItems/${ITEM}`], ['DELETE', `/Users/${USER}/PlayedItems/${ITEM}`],
    ['POST', `/Users/${USER}/FavoriteItems/${ITEM}`], ['DELETE', `/Users/${USER}/FavoriteItems/${ITEM}`]],
  '/Users/{}/PlayedItems/{}': [['POST', `/Users/${USER}/PlayedItems/${ITEM}`]],
  '/Genres': [['GET', '/Genres?UserId=' + USER + '&IncludeItemTypes=Movie%2CSeries&Limit=80']],
  '/Persons': [['GET', `/Persons?searchTerm=anya&Limit=16&userId=${USER}`]],
  '/Shows/NextUp': [['GET', `/Shows/NextUp?UserId=${USER}&SeriesId=${ITEM}&Limit=1`]],
  '/Shows/{}/Seasons': [['GET', `/Shows/${ITEM}/Seasons?UserId=${USER}`]],
  '/Shows/{}/Episodes': [['GET', `/Shows/${ITEM}/Episodes?seasonId=${SOURCE}&UserId=${USER}&Fields=Overview`]],
  '/Items/{}/Similar': [['GET', `/Items/${ITEM}/Similar?UserId=${USER}&Limit=16`]],
  '/Items/{}/Images/Primary': [['GET', `/Items/${ITEM}/Images/Primary?maxHeight=450&quality=90&ApiKey=${TOKEN}`]],
  '/Items/{}/Images/Backdrop': [['GET', `/Items/${ITEM}/Images/Backdrop?maxWidth=1920&quality=85&ApiKey=${TOKEN}`],
    ['GET', `/Items/${ITEM}/Images/Backdrop/0?ApiKey=${TOKEN}`]],
  // The player
  '/Items/{}/PlaybackInfo': [['POST', `/Items/${ITEM}/PlaybackInfo`]],
  '/Videos/{}/stream': [['GET', `/Videos/${ITEM}/stream?static=true&MediaSourceId=${SOURCE}&PlaySessionId=abc123&DeviceId=d1&ApiKey=${TOKEN}`]],
  '/Videos/{}/master.m3u8': [
    ['GET', `/Videos/${ITEM}/master.m3u8?MediaSourceId=${SOURCE}&VideoCodec=h264&AudioCodec=aac&MaxHeight=1080&SubtitleMethod=&ApiKey=${TOKEN}`],
    // What master.m3u8 points at (relative to /Videos/<id>/): the variant playlist, its pieces
    // (MPEG-TS, or fMP4 with its -1 start piece), the older hls/ layout, and the preview pictures.
    ['GET', `/Videos/${ITEM}/main.m3u8?MediaSourceId=${SOURCE}&PlaySessionId=abc123&ApiKey=${TOKEN}`],
    ['GET', `/Videos/${ITEM}/hls1/main/0.ts?PlaySessionId=abc123&runtimeTicks=0&actualSegmentLengthTicks=60000000`],
    ['GET', `/Videos/${ITEM}/hls1/main/-1.mp4?PlaySessionId=abc123`],
    ['GET', `/Videos/${ITEM}/hls1/main/17.mp4?PlaySessionId=abc123`],
    ['GET', `/Videos/${ITEM}/hls/8f3c2d1e/stream.m3u8?ApiKey=${TOKEN}`],
    ['GET', `/Videos/${ITEM}/hls/8f3c2d1e/3.ts?ApiKey=${TOKEN}`],
    ['GET', `/Videos/${ITEM}/Trickplay/320/tiles.m3u8?MediaSourceId=${SOURCE}&ApiKey=${TOKEN}`],
    ['GET', `/Videos/${ITEM}/Trickplay/320/0.jpg?MediaSourceId=${SOURCE}&ApiKey=${TOKEN}`]],
  // The timeline's preview pictures (player.js), one sheet of them at a time
  '/Videos/{}/Trickplay/{}/{}.jpg': [['GET', `/Videos/${ITEM}/Trickplay/320/4.jpg?MediaSourceId=${SOURCE}&ApiKey=${TOKEN}`]],
  '/Videos/{}/{}/Subtitles/{}/Stream.vtt': [['GET', `/Videos/${ITEM}/${SOURCE}/Subtitles/3/Stream.vtt?ApiKey=${TOKEN}`],
    ['GET', `/Videos/${ITEM}/${SOURCE}/Subtitles/3/0/Stream.vtt?ApiKey=${TOKEN}`]],
  '/Videos/{}/{}/Subtitles/{}/Stream.ass': [['GET', `/Videos/${ITEM}/${SOURCE}/Subtitles/2/Stream.ass?ApiKey=${TOKEN}`]],
  '/Videos/{}/{}/Attachments/{}': [['GET', `/Videos/${ITEM}/${SOURCE}/Attachments/5?ApiKey=${TOKEN}`]],
  '/Items/{}/RemoteSearch/Subtitles/{}': [['GET', `/Items/${ITEM}/RemoteSearch/Subtitles/ger`],
    ['POST', `/Items/${ITEM}/RemoteSearch/Subtitles/srt-ger-1955341`]],
  '/MediaSegments/{}': [['GET', `/MediaSegments/${ITEM}`]],
  '/Playback/BitrateTest': [['GET', '/Playback/BitrateTest?size=2000000']],
  '/Sessions/Playing': [['POST', '/Sessions/Playing']],
  '/Sessions/Playing/Progress': [['POST', '/Sessions/Playing/Progress']],
  '/Sessions/Playing/Stopped': [['POST', '/Sessions/Playing/Stopped']],
  // Saving to a phone or tablet (saved.js): the original file (from a byte, with Range), or a
  // smaller MP4 copy; its subtitles and poster use the player's and the title pages' calls.
  '/Items/{}/Download': [['GET', `/Items/${ITEM}/Download`], ['GET', `/Items/${DASHED}/Download`]],
  '/Videos/{}/stream.mp4': [['GET', `/Videos/${ITEM}/stream.mp4?MediaSourceId=${SOURCE}&DeviceId=d1&PlaySessionId=abc123&VideoCodec=h264&AudioCodec=aac&MaxHeight=720&VideoBitRate=3000000`]],
  // Watch together (SyncPlay): permission, clock, group requests, and Jellyfin's socket
  '/Users/Me': [['GET', '/Users/Me']],
  '/GetUtcTime': [['GET', '/GetUtcTime']],
  '/SyncPlay/List': [['GET', '/SyncPlay/List']],
  '/SyncPlay/New': [['POST', '/SyncPlay/New']],
  '/SyncPlay/Join': [['POST', '/SyncPlay/Join']],
  '/SyncPlay/Leave': [['POST', '/SyncPlay/Leave']],
  '/SyncPlay/SetNewQueue': [['POST', '/SyncPlay/SetNewQueue']],
  '/SyncPlay/Pause': [['POST', '/SyncPlay/Pause']],
  '/SyncPlay/Unpause': [['POST', '/SyncPlay/Unpause']],
  '/SyncPlay/Seek': [['POST', '/SyncPlay/Seek']],
  '/SyncPlay/Buffering': [['POST', '/SyncPlay/Buffering']],
  '/SyncPlay/Ready': [['POST', '/SyncPlay/Ready']],
  '/SyncPlay/Ping': [['POST', '/SyncPlay/Ping']],
  '/socket': [['GET', `/socket?ApiKey=${TOKEN}&deviceId=d1`]],
  // Accounts and System pages (Jellyfin lets only admins do these)
  '/Users': [['GET', '/Users']],
  '/Users/New': [['POST', '/Users/New']],
  '/Users/Password': [['POST', `/Users/Password?userId=${USER}`]],
  '/Users/{}/Policy': [['POST', `/Users/${USER}/Policy`]],
  '/Users/{}': [['DELETE', `/Users/${USER}`]],
  '/Library/MediaFolders': [['GET', '/Library/MediaFolders']],
  '/System/Configuration/encoding': [['GET', '/System/Configuration/encoding'], ['POST', '/System/Configuration/encoding']],
};
// In web/js/ but refused on purpose: password sign-in only goes through /auth/ (core.js tries
// Jellyfin's own only when the sign-in service isn't installed).
const REFUSED_CALLS = { '/Users/AuthenticateByName': 403 };

// The Jellyfin paths web/js/ builds: api('/…'), send('/…'), `${API}/…`, `${base}/…` (base is
// `${API}/Videos/${id}/${st.version}`, see player.js) and '/jf/…' (Quick Connect).
function jellyfinCalls() {
  const found = new Map();
  const add = (raw, file) => {
    const shape = raw.split('?')[0].replace(/\$\{[^}]*\}/g, '{}');
    if (!found.has(shape)) found.set(shape, file);
  };
  const dir = path.join(ROOT, 'web', 'js');
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const [, , p] of src.matchAll(/\b(?:api|send)\(\s*(['`])(\/(?:(?!\1).)*)\1/g)) add(p, file);
    for (const [, p] of src.matchAll(/\$\{API\}(\/[^`]*)`/g)) if (p !== '/Videos/${id}/${st.version}') add(p, file);
    for (const [, p] of src.matchAll(/\$\{base\}(\/[^`]*)`/g)) add(`/Videos/{}/{}${p}`, file);
    for (const [, p] of src.matchAll(/['`]\/jf(\/[^'`]*)['`]/g)) add(p, file);
  }
  return found;
}

test('every Jellyfin call in web/js/ is in the allow-list test', () => {
  const found = jellyfinCalls();
  assert.ok(found.size > 30, `found the calls (${found.size})`);
  for (const [shape, file] of found) {
    assert.ok(shape in CALLS || shape in REFUSED_CALLS,
      `${file} calls Jellyfin's ${shape}: add it to nginx.conf's $wapa_jf_allowed and to CALLS here`);
  }
  for (const shape of [...Object.keys(CALLS), ...Object.keys(REFUSED_CALLS)]) {
    assert.ok(found.has(shape), `CALLS lists ${shape}, which web/js/ no longer calls: drop it (and its nginx line if nothing else needs it)`);
  }
});

// ---------- 3. What the preview's mock answers ----------

// The mock's Jellyfin routes ([method, /regex/, …] in its routes table), its Quick Connect paths,
// and the ones it answers before the table (styled subtitles, the speed test, and what saving to
// a device asks: the file, the MP4 copy, WebVTT subtitles and the poster), each turned into a
// real request: (\w+) and the mock's user "u" become ids.
function mockRequests() {
  const table = MOCK.slice(MOCK.indexOf('const routes = ['), MOCK.indexOf('];', MOCK.indexOf('const routes = [')));
  const out = [];
  for (const [, method, re] of table.matchAll(/\['(GET|POST|DELETE)', \/\^(.+?)\$\/,/g)) {
    const p = re.replace(/\\\//g, '/').replace(/\(\\w\+\)/g, ITEM).replace(/^\/Users\/u\//, `/Users/${USER}/`);
    assert.doesNotMatch(p, /[\\()[\]^$*+?]/, `turned the mock's /${re}/ into a plain path`);
    out.push([method, p]);
  }
  for (const [, method, p] of MOCK.matchAll(/path === '(GET|POST) (\/[^']+)'/g)) out.push([method, p]);
  assert.match(MOCK, /\\\/jf\\\/Videos\\\/\\w\+\\\/\\w\+\\\/Subtitles\\\/\\d\+\\\/Stream\\\.ass/);
  assert.match(MOCK, /startsWith\('\/jf\/Playback\/BitrateTest'\)/);
  out.push(['GET', `/Videos/${ITEM}/${SOURCE}/Subtitles/2/Stream.ass`], ['GET', '/Playback/BitrateTest?size=2000000']);
  assert.match(MOCK, /\\\/jf\\\/Items\\\/\\w\+\\\/Download/);
  assert.match(MOCK, /\\\/jf\\\/Videos\\\/\\w\+\\\/stream\\\.mp4/);
  assert.match(MOCK, /\\\/jf\\\/Videos\\\/\\w\+\\\/\\w\+\\\/Subtitles\\\/\\d\+\\\/Stream\\\.vtt/);
  assert.match(MOCK, /\\\/jf\\\/Items\\\/\\w\+\\\/Images\\\/Primary/);
  out.push(['GET', `/Items/${ITEM}/Download`], ['GET', `/Videos/${ITEM}/stream.mp4?MaxHeight=720`],
    ['GET', `/Videos/${ITEM}/${SOURCE}/Subtitles/3/Stream.vtt`], ['GET', `/Items/${ITEM}/Images/Primary?maxHeight=360&quality=85`]);
  return out;
}

test('the mock\'s Jellyfin routes are all found', () => {
  const reqs = mockRequests();
  assert.ok(reqs.length >= 35, `found ${reqs.length}`);
  for (const p of ['GET /QuickConnect/Enabled', 'POST /Users/AuthenticateWithQuickConnect', `GET /MediaSegments/${ITEM}`,
    `GET /Users/${USER}/Items/Latest`, 'POST /System/Configuration/encoding']) {
    assert.ok(reqs.some(([m, u]) => `${m} ${u}` === p), `has ${p}`);
  }
});

// ---------- 2. Real nginx in front of a stand-in Jellyfin ----------

// The site as install.sh writes it (Jellyseerr and downloads off), with Jellyfin at the stand-in.
function site({ port, dir, jf }) {
  return CONF.split('\n').filter(l => !l.includes('#@SEERR ') && !l.includes('#@TR ')).join('\n')
    .replace(/@PORT@/g, String(port)).replace(/@ROOT@/g, dir)
    .replaceAll('http://127.0.0.1:8096/', `http://127.0.0.1:${jf}/`);
}
function nginxConf(dir, siteText) {
  fs.writeFileSync(path.join(dir, 'site.conf'), siteText);
  const temp = ['client_body', 'proxy', 'fastcgi', 'uwsgi', 'scgi'].map(k => `${k}_temp_path ${path.join(dir, k)};`).join(' ');
  fs.writeFileSync(path.join(dir, 'nginx.conf'), `${process.getuid?.() === 0 ? 'user root root;' : ''}
pid ${dir}/nginx.pid;
error_log ${dir}/error.log;
events { worker_connections 64; }
http { access_log off; ${temp} include ${dir}/site.conf; }
`);
  return path.join(dir, 'nginx.conf');
}

// Jellyfin parts wapa-box doesn't use. Each must get 404 and never reach Jellyfin.
const NOT_USED = [
  ['GET', '/Auth/Keys'], ['POST', `/Auth/Keys?app=evil`], ['GET', '/Auth/Providers'],
  ['GET', '/System/Configuration'], ['POST', '/System/Configuration'], ['POST', '/System/Configuration/network'],
  ['GET', '/System/Configuration/network'], ['GET', '/System/Info'], ['POST', '/System/Restart'], ['POST', '/System/Shutdown'],
  ['GET', '/System/Logs'], ['GET', '/System/Logs/Log?name=log_20261201.log'], ['GET', '/System/ActivityLog/Entries'],
  ['GET', '/Plugins'], ['DELETE', `/Plugins/${ITEM}`], ['GET', '/Packages'], ['POST', '/Packages/Installed/Shoko'],
  ['GET', '/Repositories'], ['POST', '/Repositories'],
  ['GET', '/Startup/User'], ['POST', '/Startup/User'], ['POST', '/Startup/Complete'],
  ['POST', '/Library/Refresh'], ['GET', '/Library/Refresh'], ['POST', '/Library/VirtualFolders?name=x'], ['DELETE', '/Library/VirtualFolders?name=x'],
  ['GET', '/Devices'], ['DELETE', '/Devices?id=abc'], ['GET', '/ScheduledTasks'], ['POST', `/ScheduledTasks/Running/${ITEM}`],
  ['GET', '/Environment/DirectoryContents?path=/etc'], ['GET', '/Environment/Drives'],
  ['GET', '/Sessions'], ['POST', '/Sessions/Logout'], ['POST', `/Sessions/${ITEM}/Message`],
  ['GET', '/Users/Public'], ['POST', `/Users/${USER}`], ['POST', `/Users/${USER}/Configuration`],
  ['POST', `/Users/${USER}/Password`], ['POST', '/Users/Configuration?userId=' + USER],
  ['GET', `/Items/${ITEM}/File`], ['DELETE', `/Items/${ITEM}`],
  ['POST', `/Items/${ITEM}`], ['POST', `/Items/${ITEM}/Refresh`], ['POST', `/Items/${ITEM}/Images/Primary`],
  ['DELETE', `/Items/${ITEM}/Images/Primary`], ['GET', '/Items?Recursive=true'],
  ['DELETE', `/Videos/${ITEM}/AlternateSources`], ['DELETE', '/Videos/ActiveEncodings?deviceId=x&playSessionId=y'],
  ['GET', '/LiveTv/Programs'], ['GET', '/Notifications/Services'], ['GET', '/Branding/Configuration'],
  ['GET', '/QuickConnect/Authorized'], ['POST', '/QuickConnect/Enabled'], ['GET', '/QuickConnect/Initiate'],
  ['GET', '/emby/Plugins'], ['GET', `/emby/Users/${USER}/Views`], ['GET', '/'], ['GET', '/jf'],
  // SyncPlay parts wapa-box doesn't use (yet), and the socket by another method or spelling
  ['GET', `/SyncPlay/${ITEM}`], ['POST', '/SyncPlay/Queue'], ['POST', '/SyncPlay/Stop'], ['POST', '/SyncPlay/SetShuffleMode'],
  ['POST', '/SyncPlay/List'], ['GET', '/SyncPlay/New'], ['POST', '/socket'], ['GET', '/socket/x'], ['GET', '/emby/socket'],
  ['POST', '/GetUtcTime'], ['POST', '/Users/Me'],
  // Allowed paths with a method the app doesn't use
  ['GET', '/Users/New'], ['DELETE', '/Users/New'], ['GET', `/Users/${USER}/Policy`], ['GET', `/Users/${USER}`],
  ['DELETE', `/Users/${USER}/Items/${ITEM}`], ['POST', '/System/Info/Public'], ['GET', '/Sessions/Playing'],
  ['GET', `/Items/${ITEM}/PlaybackInfo`], ['DELETE', `/Items/${ITEM}/RemoteSearch/Subtitles/ger`],
  ['POST', `/Items/${ITEM}/Download`], ['DELETE', `/Items/${ITEM}/Download`],
  // Allowed shapes with something else in an id's place, or more after
  ['GET', '/Users/Me/Views'], ['GET', `/Users/${USER}/Items/${ITEM}/Intros`], ['GET', `/Users/${USER}/Items/Root`],
  ['GET', `/Items/${ITEM}/Images/Primary/0/extra`], ['GET', `/Videos/${ITEM}/${SOURCE}/Subtitles/3/Stream.vtt/x`],
  ['GET', `/Videos/${ITEM}/${SOURCE}/Attachments/5/x`], ['GET', `/Videos/${ITEM}/stream.mkv/x`],
  ['GET', `/Videos/${ITEM}/hls1/main/0.exe`], ['GET', `/Videos/${ITEM}/Trickplay/320/x.png`],
  ['GET', '/Items/Download'], ['GET', `/Items/${ITEM}/Download/x`], ['GET', `/Items/${ITEM}/${SOURCE}/Download`],
];

// The same unused paths, spelled to slip past: nginx must clean these up before checking.
const SPELLINGS = [
  '/jf//Plugins', '/jf/./Plugins', '/jf/%50lugins', '/jf/plugins', '/jf/PLUGINS/',
  `/jf/Items/${ITEM}/Similar/../../../Plugins`, `/jf/Items/${ITEM}/Similar/%2e%2e/%2e%2e/%2e%2e/Plugins`,
  `/jf/Items/${ITEM}/Similar/..%2F..%2F..%2FPlugins`, `/jf/Items/${ITEM}/Similar%2F..%2F..%2F..%2FPlugins`,
  `/jf/Users/${USER}/Views/../../../System/Configuration`, `/jf/Users/${USER}/Views%2F..%2F..%2F..%2FSystem%2FConfiguration`,
  `/jf/Items/${ITEM}/Images/Primary%3F/../../../../Plugins`, `/jf/Items/${ITEM}/Images/Primary%23/x`,
  '/jf/System/Info/Public/../../Logs', '/jf/System/Info/Public%2F..%2F..%2FLogs', '/jf/emby/System/Info/Public',
  '/jf/Emby/Users/New', '/jf/Users/New%0A', '/jf/System/Info/Public%0a', `/jf/Videos/${ITEM}/stream%3Fx=/../../../Plugins`,
];

// Password sign-in, Jellyfin's web page and its PIN reset keep their own answers.
const BLOCKED = [
  ['POST', '/jf/Users/AuthenticateByName', 403], ['POST', '/jf/users/authenticatebyname', 403],
  ['POST', '/jf/USERS/AUTHENTICATEBYNAME/', 403], ['POST', '/jf//Users//AuthenticateByName', 403],
  ['POST', '/jf/Users/%41uthenticateByName', 403], ['POST', '/jf/Users%2FAuthenticateByName', 403],
  ['POST', `/jf/Items/${ITEM}/../../Users/AuthenticateByName`, 403], ['POST', '/jf/emby/Users/AuthenticateByName', 403],
  ['POST', `/jf/Users/${USER}/Authenticate?pw=x`, 403], ['POST', `/jf/emby/Users/${USER}/Authenticate`, 403],
  ['GET', '/jf/web/', 404], ['GET', '/jf/web/index.html', 404], ['GET', '/jf/WEB/', 404], ['GET', '/jf/web', 404],
  ['POST', '/jf/Users/ForgotPassword', 403], ['POST', '/jf/Users/ForgotPassword/Pin', 403],
  ['POST', '/jf/users/forgotpassword/', 403], ['POST', '/jf/emby/Users/ForgotPassword', 403],
  // nginx itself refuses a NUL in the path.
  ['POST', '/jf/Users/New%00', 400],
];

// A request with the path sent exactly as written (encoded parts, dots and all).
function request(port, method, p, body) {
  return new Promise((resolve, reject) => {
    const headers = { Authorization: `MediaBrowser Client="wapa-box", Device="test", DeviceId="d1", Version="1", Token="${TOKEN}"` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, res => {
      let text = '';
      res.on('data', d => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('nginx passes only what wapa-box uses to Jellyfin', { skip: !NGINX && 'nginx is not installed' }, async t => {
  // The stand-in Jellyfin answers everything with what it was asked, and keeps a list.
  const seen = [];
  const jf = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ method: req.method, url: req.url }));
  });
  // A WebSocket upgrade (Jellyfin's /socket): accept it and send one message.
  jf.on('upgrade', (req, sock) => {
    seen.push(`UPGRADE ${req.url}`);
    sock.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nhello');
  });
  await new Promise(r => jf.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-jf-'));
  fs.chmodSync(dir, 0o755);
  const port = await freePort();
  const conf = nginxConf(dir, site({ port, dir, jf: jf.address().port }));
  const check = spawnSync(NGINX, ['-t', '-q', '-c', conf], { encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
  const ngx = spawn(NGINX, ['-c', conf, '-g', 'daemon off;'], { stdio: 'ignore' });
  try {
    for (let i = 0; i < 50; i++) {   // wait for nginx to listen
      if (await request(port, 'GET', '/jf/System/Info/Public').then(() => true, () => false)) break;
      await new Promise(r => setTimeout(r, 100));
    }

    // Passes, and Jellyfin gets exactly the path and query asked for, without /jf.
    const passes = async (method, p, why) => {
      seen.length = 0;
      const r = await request(port, method, `/jf${p}`, method === 'POST' ? '{}' : undefined);
      assert.equal(r.status, 200, `${method} /jf${p} passes (${why})`);
      assert.deepEqual(JSON.parse(r.body), { method, url: p }, `${method} /jf${p} reaches Jellyfin unchanged`);
    };
    const refused = async (method, p, status, why) => {
      seen.length = 0;
      const r = await request(port, method, p, method === 'POST' ? '{}' : undefined);
      assert.equal(r.status, status, `${method} ${p} gets ${status} (${why})`);
      assert.deepEqual(seen, [], `${method} ${p} never reaches Jellyfin`);
    };

    await t.test('every call web/js/ makes passes', async () => {
      for (const [shape, reqs] of Object.entries(CALLS)) for (const [m, p] of reqs) await passes(m, p, shape);
    });

    await t.test('in any letter case, with a trailing slash, or a doubled slash', async () => {
      // Jellyfin itself takes all of these.
      for (const [m, p] of [['GET', `/users/${USER}/views`], ['GET', `/USERS/${USER.toUpperCase()}/ITEMS/RESUME?Limit=1`],
        ['GET', '/system/info/public/'], ['POST', '/sessions/playing/progress/'], ['GET', `/Videos/${ITEM}/MASTER.M3U8?x=1`],
        ['GET', `/items/${ITEM}/images/primary`], ['POST', '/quickconnect/initiate'], ['GET', `/Shows/${DASHED}/Seasons/`]]) {
        await passes(m, p, 'spelling');
      }
      seen.length = 0;
      const r = await request(port, 'GET', `/jf//Users//${USER}//Views`);
      assert.equal(r.status, 200);
      assert.equal(JSON.parse(r.body).url, `/Users/${USER}/Views`, 'doubled slashes are cleaned up first');
    });

    await t.test('every path the preview\'s mock answers passes', async () => {
      for (const [m, p] of mockRequests()) {
        // The mock signs in with a password when the sign-in service isn't installed; nginx doesn't.
        if (p in REFUSED_CALLS) await refused(m, `/jf${p}`, REFUSED_CALLS[p], 'password sign-in');
        else await passes(m, p, 'preview/mock.js');
      }
    });

    await t.test('Jellyfin\'s socket is passed on as a WebSocket (watch together)', async () => {
      seen.length = 0;
      const r = await new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: `/jf/socket?ApiKey=${TOKEN}&deviceId=d1`,
          headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13' } });
        req.on('upgrade', (res, sock, head) => {
          let text = head.toString();
          sock.on('data', d => { text += d; });
          sock.on('end', () => resolve({ status: res.statusCode, text }));
          sock.on('error', reject);
        });
        req.on('response', res => resolve({ status: res.statusCode, text: '' }));
        req.on('error', reject);
        req.end();
      });
      assert.equal(r.status, 101, 'the upgrade reaches Jellyfin and its answer comes back');
      assert.equal(r.text, 'hello', 'and the socket carries messages both ways');
      assert.deepEqual(seen, [`UPGRADE /socket?ApiKey=${TOKEN}&deviceId=d1`]);
    });

    await t.test('unused parts of Jellyfin get 404', async () => {
      for (const [m, p] of NOT_USED) await refused(m, `/jf${p}`, 404, 'not used');
    });

    await t.test('and so do spellings meant to slip past', async () => {
      for (const p of SPELLINGS) for (const m of ['GET', 'POST']) await refused(m, p, 404, 'cleaned up, then not used');
    });

    await t.test('password sign-in, the web page and the PIN reset are refused as before', async () => {
      for (const [m, p, status] of BLOCKED) await refused(m, p, status, 'blocked');
    });
  } finally {
    ngx.kill();
    jf.close();
    await new Promise(r => ngx.on('exit', r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Jellyfin 10.11 and newer turn off the older sign-in forms on a new install (legacy
// authorization): only "Authorization: MediaBrowser ..." and ?ApiKey= keep working. The browser
// app, the preview and the demo must not send the older ones (comments and the error log's
// scrubbing of old entries aside).
test('the browser app signs in only the ways Jellyfin 10.11+ accepts with legacy authorization off', () => {
  const ROOT_DIR = path.join(__dirname, '..');
  const files = ['web/js', 'demo'].flatMap(d => fs.readdirSync(path.join(ROOT_DIR, d)).filter(f => f.endsWith('.js')).map(f => path.join(d, f)));
  for (const f of files) {
    const code = fs.readFileSync(path.join(ROOT_DIR, f), 'utf8').split('\n')
      .filter(l => !/^\s*\/\//.test(l) && !/const scrub =/.test(l)).join('\n');
    assert.doesNotMatch(code, /X-Emby-(Authorization|Token)|X-MediaBrowser-Token/i, `${f}: an older sign-in header`);
    assert.doesNotMatch(code, /api_key\s*[=:]/, `${f}: api_key instead of ApiKey`);
    assert.doesNotMatch(code, /['"`]Emby /, `${f}: the older "Emby" scheme`);
  }
  const core = fs.readFileSync(path.join(ROOT_DIR, 'web/js/core.js'), 'utf8');
  assert.match(core, /MediaBrowser Client="\$\{CLIENT\}", Device="Browser", DeviceId="\$\{DEVICE_ID\}"/, 'DeviceId is in the sign-in (Quick Connect needs it)');
});
