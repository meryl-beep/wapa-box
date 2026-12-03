// Unit tests for Nyaa search (web/js/nyaa.js): reading Nyaa's feed, release names, magnet links,
// and who may search. Then nginx.conf's /nyaa/rss, run in a real nginx when one is installed:
// only the allowed search fields reach Nyaa, answers are kept, and only managers may search.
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
const ctx = vm.createContext({ console, URLSearchParams, URL, crypto: globalThis.crypto, location: { hash: '#/' } });
for (const file of ['core.js', 'accounts.js', 'downloads.js', 'nyaa.js', 'seadex.js']) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'web', 'js', file), 'utf8'), ctx, { filename: file });
}
vm.runInContext('session = { token: "tok", userId: "u", name: "Test" }', ctx);
const h = vm.runInContext(`({ nyaaTitle, nyaaSize, nyaaMagnet, parseNyaaRss, nyaaError, nyaaQuery, nyaaHref, isAnime,
  nyaaSearch, nyaaStatus, nyaaTitleButton, nyaaSeen, NYAA_TRACKERS, NYAA_CATEGORIES })`, ctx);

// ---------- A small XML reader ----------
// Node has no DOMParser, so the feed tests use this stand-in. It gives what parseNyaaRss uses:
// getElementsByTagName, children, localName and textContent. The browser tests (tests/e2e/nyaa.js)
// run the real one.
class MiniParser {
  parseFromString(text) {
    const root = { name: '#doc', children: [], all: [] };
    const stack = [root];
    const decode = s => s.replace(/&(lt|gt|amp|quot|apos|#\d+);/g, (_, e) =>
      ({ lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[e] ?? String.fromCharCode(+e.slice(1))));
    const add = node => { stack.at(-1).children.push(node); root.all.push(node); };
    let ok = true;
    const re = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<(\/?)([\w:.-]+)([^>]*?)(\/?)>|([^<]+)/g;
    for (const m of text.matchAll(re)) {
      const top = stack.at(-1);
      if (m[1] !== undefined) top.text = (top.text || '') + m[1];
      else if (m[6] !== undefined) top.text = (top.text || '') + decode(m[6]);
      else if (m[3] && m[2]) { if (stack.pop().name !== m[3]) ok = false; }
      else if (m[3]) {
        const el = { name: m[3], children: [], text: '' };
        add(el);
        if (!m[5]) stack.push(el);
      }
    }
    if (stack.length !== 1 || !ok || !root.children.length) root.all.push({ name: 'parsererror', children: [] });
    const wrap = n => ({
      localName: n.name.split(':').pop(),
      get children() { return n.children.map(wrap); },
      get textContent() { return (n.text || '') + n.children.map(c => wrap(c).textContent).join(''); },
    });
    return { getElementsByTagName: name => root.all.filter(n => n.name === name).map(wrap) };
  }
}

const HASH = '0123456789ABCDEF0123456789ABCDEF01234567';
const FEED = `<?xml version="1.0" encoding="UTF-8"?>
<rss xmlns:atom="http://www.w3.org/2005/Atom" xmlns:nyaa="https://nyaa.si/xmlns/nyaa" version="2.0">
  <channel>
    <title>Nyaa - "frieren" - Torrent File RSS</title>
    <link>https://nyaa.si/</link>
    <atom:link href="https://nyaa.si/?page=rss" rel="self" type="application/rss+xml" />
    <item>
      <title>[SubsPlease] Sousou no Frieren - 28 (1080p) [A1B2C3D4].mkv</title>
        <link>https://nyaa.si/download/1789000.torrent</link>
        <guid isPermaLink="true">https://nyaa.si/view/1789000</guid>
        <pubDate>Fri, 22 Mar 2024 16:02:11 -0000</pubDate>
        <nyaa:seeders>1234</nyaa:seeders>
        <nyaa:leechers>56</nyaa:leechers>
        <nyaa:downloads>7890</nyaa:downloads>
        <nyaa:infoHash>${HASH}</nyaa:infoHash>
        <nyaa:categoryId>1_2</nyaa:categoryId>
        <nyaa:category>Anime - English-translated</nyaa:category>
        <nyaa:size>1.4 GiB</nyaa:size>
        <nyaa:comments>3</nyaa:comments>
        <nyaa:trusted>Yes</nyaa:trusted>
        <nyaa:remake>No</nyaa:remake>
      <description><![CDATA[<a href="https://nyaa.si/view/1789000">#1789000 | [SubsPlease] Sousou no Frieren - 28</a> | 1.4 GiB]]></description>
    </item>
    <item>
      <title>[Judas] Sousou no Frieren (Season 1) [1080p][HEVC x265 10bit][Multi-Subs] (Batch) &amp; extras</title>
        <link>javascript:alert(1)</link>
        <guid isPermaLink="true">https://evil.example/view/1</guid>
        <pubDate>not a date</pubDate>
        <nyaa:seeders>-3</nyaa:seeders>
        <nyaa:leechers>x</nyaa:leechers>
        <nyaa:downloads></nyaa:downloads>
        <nyaa:infoHash>not-a-hash</nyaa:infoHash>
        <nyaa:size>25.3 GiB</nyaa:size>
        <nyaa:trusted>No</nyaa:trusted>
        <nyaa:remake>Yes</nyaa:remake>
    </item>
    <item><description>no title, so not a release</description></item>
  </channel>
</rss>`;

// ---------- Reading Nyaa's feed ----------

test('the feed becomes a list of releases', () => {
  const [a, b, ...rest] = h.parseNyaaRss(FEED, MiniParser);
  assert.equal(rest.length, 0, 'an item without a title is left out');
  assert.equal(a.title, '[SubsPlease] Sousou no Frieren - 28 (1080p) [A1B2C3D4].mkv');
  assert.equal(a.page, 'https://nyaa.si/view/1789000');
  assert.equal(a.torrent, 'https://nyaa.si/download/1789000.torrent');
  assert.equal(a.date, Date.UTC(2024, 2, 22, 16, 2, 11));
  assert.deepEqual([a.seeders, a.leechers, a.downloads], [1234, 56, 7890]);
  assert.equal(a.size, Math.round(1.4 * 1024 ** 3));
  assert.equal(a.hash, HASH.toLowerCase());
  assert.equal(a.category, 'Anime - English-translated');
  assert.equal(a.trusted, true);
  assert.equal(a.remake, false);
  assert.equal(a.group, 'SubsPlease');
  assert.equal(a.resolution, '1080p');
  assert.equal(a.episode, 28);
  assert.match(a.magnet, /^magnet:\?xt=urn:btih:0123456789abcdef/);

  assert.equal(b.title, '[Judas] Sousou no Frieren (Season 1) [1080p][HEVC x265 10bit][Multi-Subs] (Batch) & extras');
  assert.equal(b.page, '', 'only nyaa.si view pages are linked');
  assert.equal(b.torrent, '');
  assert.equal(b.date, 0);
  assert.deepEqual([b.seeders, b.leechers, b.downloads], [0, 0, 0]);
  assert.equal(b.magnet, '', 'no download without a real info hash');
  assert.equal(b.trusted, false);
  assert.equal(b.remake, true);
});

test('something that is not the feed is refused', () => {
  assert.throws(() => h.parseNyaaRss('<html><body>Nyaa is down</body>', MiniParser), /isn't a list of results/);
  assert.throws(() => h.parseNyaaRss('', MiniParser), /isn't a list of results/);
  assert.throws(() => h.parseNyaaRss('<rss><channel><item></channel>', MiniParser), /isn't a list of results/);
  assert.deepEqual([...h.parseNyaaRss('<rss version="2.0"><channel><title>Nyaa</title></channel></rss>', MiniParser)], []);
});

test('sizes in Nyaa\'s units', () => {
  assert.equal(h.nyaaSize('1.4 GiB'), Math.round(1.4 * 1024 ** 3));
  assert.equal(h.nyaaSize('702.3 MiB'), Math.round(702.3 * 1024 ** 2));
  assert.equal(h.nyaaSize('12 KiB'), 12 * 1024);
  assert.equal(h.nyaaSize('1.1 TiB'), Math.round(1.1 * 1024 ** 4));
  assert.equal(h.nyaaSize('500 Bytes'), 500);
  assert.equal(h.nyaaSize('lots'), 0);
  assert.equal(h.nyaaSize(''), 0);
});

// ---------- Release names ----------

test('release group, picture size, and episode from the name', () => {
  const t = s => { const r = h.nyaaTitle(s); return [r.group, r.resolution, r.season, r.episode, r.episodes && r.episodes.join('-'), r.batch]; };
  assert.deepEqual(t('[SubsPlease] Sousou no Frieren - 28 (1080p) [A1B2C3D4].mkv'), ['SubsPlease', '1080p', null, 28, null, false]);
  assert.deepEqual(t('[Erai-raws] Kaiju No. 8 - 12 [720p][Multiple Subtitle]'), ['Erai-raws', '720p', null, 12, null, false]);
  assert.deepEqual(t('[Group] Mob Psycho 100 III - 05v2 [480p].mkv'), ['Group', '480p', null, 5, null, false]);
  assert.deepEqual(t('[Kaze-Raws] Lowlight - 05 (BS11 1920x1080 x264 AAC).mp4'), ['Kaze-Raws', '1080p', null, 5, null, false]);
  assert.deepEqual(t('Lowlight.S01E03.1080p.WEB.H264-GRP'), ['', '1080p', 1, 3, null, false]);
  assert.deepEqual(t('[Erai-raws] Kimetsu no Yaiba S3 - 05 [1080p]'), ['Erai-raws', '1080p', 3, 5, null, false]);
  assert.deepEqual(t('[NightOwl] Lowlight S01 01-12 [1080p HEVC 10bit] (Batch)'), ['NightOwl', '1080p', 1, null, '1-12', true]);
  assert.deepEqual(t('[Judas] Sousou no Frieren (Season 1) [2160p][HEVC x265 10bit] (Batch)'), ['Judas', '2160p', 1, null, null, true]);
  assert.deepEqual(t('[Cerberus] Cowboy Bebop (01 ~ 26) [BD 1080p]'), ['Cerberus', '1080p', null, null, '1-26', true]);
  assert.deepEqual(t('[Group] Some Show - Complete Series [4K]'), ['Group', '2160p', null, null, null, true]);
  assert.deepEqual(t('[Group] Suzume (2022) [BD 1080p]'), ['Group', '1080p', null, null, null, false], 'a year is not an episode');
  assert.deepEqual(t('Some Show Episode 7 720p'), ['', '720p', null, 7, null, false]);
  assert.deepEqual(t(''), ['', '', null, null, null, false]);
  assert.deepEqual(t(undefined), ['', '', null, null, null, false]);
});

// ---------- Magnet links ----------

test('magnet links carry the hash, the name, and Nyaa\'s trackers', () => {
  const m = h.nyaaMagnet(HASH, '[Group] Show - 01 (1080p) & more');
  const u = new URL(m);
  assert.equal(u.protocol, 'magnet:');
  const p = new URLSearchParams(m.slice('magnet:?'.length));
  assert.equal(p.get('xt'), `urn:btih:${HASH.toLowerCase()}`);
  assert.equal(p.get('dn'), '[Group] Show - 01 (1080p) & more', 'the name survives the trip, & included');
  assert.deepEqual(p.getAll('tr'), [...h.NYAA_TRACKERS]);
  assert.ok(h.NYAA_TRACKERS.length >= 3 && h.NYAA_TRACKERS.every(t => /^(udp|https?):\/\//.test(t)));
  assert.equal(h.nyaaMagnet('abc', 'x'), '');
  assert.equal(h.nyaaMagnet(`${HASH}0`, 'x'), '');
  assert.equal(h.nyaaMagnet(`${HASH.slice(1)}&`, 'x'), '');
  assert.equal(h.nyaaMagnet(undefined, 'x'), '');
});

// ---------- Title pages ----------

test('which titles count as anime, and the words searched for', () => {
  assert.equal(h.isAnime({ ProviderIds: { AniList: '1' } }), true);
  assert.equal(h.isAnime({ ProviderIds: { Tmdb: '1', AniDB: '2' } }), true);
  assert.equal(h.isAnime({ Genres: ['Anime', 'Drama'] }), true);
  assert.equal(h.isAnime({ Tags: ['anime'] }), true);
  assert.equal(h.isAnime({ Genres: ['Animation'], OriginalTitle: '葬送のフリーレン' }), true);
  assert.equal(h.isAnime({ Genres: ['Animation'], ProductionLocations: ['Japan'] }), true);
  assert.equal(h.isAnime({ Genres: ['Animation'], OriginalTitle: 'Toy Story', ProductionLocations: ['United States of America'] }), false);
  assert.equal(h.isAnime({ Genres: ['Drama'], ProviderIds: { Tmdb: '1' } }), false);
  assert.equal(h.isAnime({}), false);
  assert.equal(h.nyaaQuery("Frieren: Beyond Journey's End (2023)"), 'Frieren Beyond Journey End');
  assert.equal(h.nyaaQuery('Re:Zero − Starting Life in Another World'), 'Re Zero Starting Life in Another World');
  assert.equal(h.nyaaQuery('葬送のフリーレン'), '葬送のフリーレン');
  assert.equal(h.nyaaQuery(null), '');
  assert.equal(h.nyaaHref('Lowlight'), '#/nyaa?q=Lowlight');
  assert.equal(h.nyaaHref('Frieren Beyond', '葬送のフリーレン'), `#/nyaa?q=Frieren+Beyond&alt=${encodeURIComponent('葬送のフリーレン')}`);
});

// ---------- Asking the server, and who may ----------

// A stand-in for fetch that answers like nginx: /status/me, Transmission, and /nyaa/rss.
function fakeServer({ level = 'manage', nyaa = { status: 200, body: FEED, type: 'application/xml' } } = {}) {
  const calls = [];
  ctx.fetch = async (url, opts = {}) => {
    calls.push({ url, opts });
    const reply = (status, body = '', headers = {}) => ({
      status, ok: status >= 200 && status < 300,
      headers: { get: k => headers[k] ?? null },
      json: async () => JSON.parse(body), text: async () => body,
    });
    if (url === '/status/me') return reply(200, JSON.stringify({ admin: false, downloads: level }));
    if (url === '/tr/') {
      if (level !== 'manage') return reply(403);
      return reply(200, JSON.stringify({ result: 'success', arguments: { version: '4.1.0' } }));
    }
    if (url === '/tr/view/session') return reply(level === 'none' ? 403 : 200, JSON.stringify({ result: 'success', arguments: { version: '4.1.0' } }));
    if (url.startsWith('/nyaa/rss')) return reply(nyaa.status, nyaa.body, { 'Content-Type': nyaa.type, 'X-Cache-Status': nyaa.cache || 'MISS' });
    return reply(404);
  };
  vm.runInContext('trState = null; meState = null; trView = false; nyaaSeen.clear()', ctx);
  ctx.DOMParser = MiniParser;
  return calls;
}

test('only accounts that may manage downloads can search', async () => {
  fakeServer({ level: 'manage' });
  assert.equal((await h.nyaaStatus()).ready, true);
  fakeServer({ level: 'view' });
  const view = await h.nyaaStatus();
  assert.equal(view.ready, false);
  assert.equal(view.view, true);
  fakeServer({ level: 'none' });
  const none = await h.nyaaStatus();
  assert.equal(none.ready, false);
  assert.equal(none.denied, true);
});

test('Find on Nyaa shows on anime title pages, for managers only', async () => {
  const page = () => {
    const actions = { html: '', insertAdjacentHTML(_, s) { this.html += s; }, querySelector: () => null };
    return { actions, view: { querySelector: s => (s === '.hero-actions' ? actions : null) } };
  };
  ctx.location.hash = '#/item/s3';
  const anime = { Id: 's3', Type: 'Series', Name: 'Frieren: Beyond Journey\'s End', OriginalTitle: '葬送のフリーレン', ProviderIds: { AniList: '154587' } };

  fakeServer({ level: 'manage' });
  let p = page();
  await h.nyaaTitleButton(p.view, anime);
  assert.match(p.actions.html, /Find on Nyaa/);
  assert.match(p.actions.html, /href="#\/nyaa\?q=Frieren\+Beyond\+Journey\+End&amp;alt=%E8%91%AC[^"]*&amp;al=154587"/, 'with the AniList id, for SeaDex');

  p = page();
  await h.nyaaTitleButton(p.view, { ...anime, ProviderIds: {}, Genres: ['Drama'] });
  assert.equal(p.actions.html, '', 'not for titles that aren\'t anime');
  p = page();
  await h.nyaaTitleButton(p.view, { ...anime, Type: 'Episode' });
  assert.equal(p.actions.html, '', 'not on episode pages');

  for (const level of ['view', 'none']) {
    fakeServer({ level });
    p = page();
    await h.nyaaTitleButton(p.view, anime);
    assert.equal(p.actions.html, '', `not for "${level}" accounts`);
  }
  fakeServer({ level: 'manage' });
  ctx.location.hash = '#/item/other';
  p = page();
  await h.nyaaTitleButton(p.view, anime);
  assert.equal(p.actions.html, '', 'not once the page has changed');
});

test('a search asks the server once, with the sign-in and only the three fields', async () => {
  const calls = fakeServer();
  const r = await h.nyaaSearch({ q: 'sousou no frieren & co', c: '1_2', f: 2 });
  assert.equal(r.items.length, 2);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/nyaa/rss?q=sousou%20no%20frieren%20%26%20co&c=1_2&f=2');
  assert.match(calls[0].opts.headers.Authorization, /Token="tok"/);
  // What the app sends always fits nginx's allowed shape (see the nginx tests below).
  assert.match(calls[0].url.split('q=')[1].split('&')[0], /^[A-Za-z0-9%._~*'()!+-]{1,900}$/);
  const again = await h.nyaaSearch({ q: 'sousou no frieren & co', c: '1_2', f: 2 });
  assert.equal(calls.length, 1, 'the same search again is answered on this device');
  assert.equal(again.again, true);
  await h.nyaaSearch({ q: 'sousou no frieren & co', c: '1_4', f: 2 });
  assert.equal(calls.length, 2, 'another category asks again');
  const long = h.nyaaQuery('葬'.repeat(500));
  await h.nyaaSearch({ q: long, c: '1_2', f: 0 });
  assert.ok(calls[2].url.split('q=')[1].split('&')[0].length <= 900, 'the longest search box still fits');
});

test('a search explains what went wrong', async () => {
  for (const [status, re] of [[401, /Sign in again/], [403, /can't add downloads/], [429, /Wait a minute/], [400, /simpler words/],
    [404, /isn't set up/], [502, /isn't answering/], [504, /isn't answering/]]) {
    fakeServer({ nyaa: { status, body: '' } });
    await assert.rejects(h.nyaaSearch({ q: 'x', c: '1_2', f: 0 }), re, `status ${status}`);
  }
  // An install from before Nyaa search answers with the app's own page.
  fakeServer({ nyaa: { status: 200, body: '<!doctype html><html></html>', type: 'text/html' } });
  await assert.rejects(h.nyaaSearch({ q: 'x', c: '1_2', f: 0 }), /isn't set up/);
  fakeServer({ nyaa: { status: 200, body: 'Rate limited', type: 'application/xml' } });
  await assert.rejects(h.nyaaSearch({ q: 'x', c: '1_2', f: 0 }), /isn't a list of results/);
  ctx.fetch = async () => { throw new TypeError('Failed to fetch'); };
  await assert.rejects(h.nyaaSearch({ q: 'y', c: '1_2', f: 0 }), /Couldn't reach the server/);
});

test('the categories are Nyaa\'s anime ones, English subs first', () => {
  assert.deepEqual([...h.NYAA_CATEGORIES.map(([k]) => k)], ['1_2', '1_4', '1_3', '1_0']);
});

// ---------- nginx ----------

const NGINX = ['/usr/sbin/nginx', '/usr/bin/nginx'].find(f => fs.existsSync(f));
const CONF = fs.readFileSync(path.join(ROOT, 'nginx.conf'), 'utf8');
const INSTALL = fs.readFileSync(path.join(ROOT, 'install.sh'), 'utf8');

// The site as install.sh writes it, with downloads on (#@TR kept) or off (dropped), and
// Jellyseerr off. stub points Nyaa, Transmission and access.sh at a stand-in on this machine;
// filter, /tr/ at tr-filter.py listening on that port.
function site({ tr = true, port, dir, stub, trAuth = '', filter }) {
  let s = CONF.split('\n').filter(l => !l.includes('#@SEERR ')).join('\n');
  s = tr ? s.replace(/#@TR /g, '') : s.split('\n').filter(l => !l.includes('#@TR ')).join('\n');
  s = s.replace(/@PORT@/g, String(port)).replace(/@ROOT@/g, dir)
    .replace(/@TR_RPC@/g, stub ? `http://127.0.0.1:${stub}/transmission/rpc` : 'http://127.0.0.1:9/transmission/rpc')
    .replace(/@TR_AUTH@/g, trAuth)
    .replace(/@RESOLVER@/g, '127.0.0.1')
    .replaceAll('/var/cache/wapa-box/', `${dir}/cache-`);
  if (stub) {
    s = s.replace('https://$nyaa/', `http://127.0.0.1:${stub}/`)
      .replaceAll('http://unix:/run/wapa-box-access.sock:', `http://127.0.0.1:${stub}/access`);
  }
  if (filter) s = s.replaceAll('http://unix:/run/wapa-box-trfilter.sock:', `http://127.0.0.1:${filter}`);
  return s;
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
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-nyaa-')); fs.chmodSync(d, 0o755); return d; };
const nginxTest = conf => spawnSync(NGINX, ['-t', '-q', '-c', conf], { encoding: 'utf8' });

test('install.sh fills in every placeholder of the Transmission and Nyaa lines', () => {
  const marked = CONF.split('\n').filter(l => l.includes('#@TR ')).join('\n');
  const placeholders = [...new Set(marked.match(/@[A-Z_]+@/g))];
  assert.ok(placeholders.includes('@RESOLVER@'));
  for (const p of placeholders) assert.ok(INSTALL.includes(`s|${p}|`), `install.sh replaces ${p}`);
  // Nyaa only makes sense with Transmission: every line of it is marked, cache and limit included.
  for (const l of CONF.split('\n').filter(x => /nyaa/i.test(x) && !/^\s*#(?!@TR )/.test(x))) {
    assert.ok(l.includes('#@TR '), `marked #@TR: ${l.trim()}`);
  }
  assert.match(INSTALL, /install -d -m 755 \/var\/cache\/wapa-box/, 'the cache folder\'s parent is made');
});

test('nginx accepts the site with downloads on and off', { skip: !NGINX && 'nginx is not installed' }, () => {
  for (const tr of [true, false]) {
    const dir = tmp();
    const out = nginxTest(nginxConf(dir, site({ tr, port: 18080, dir })));
    assert.equal(out.status, 0, `downloads ${tr ? 'on' : 'off'}: ${out.stderr}`);
    if (!tr) assert.doesNotMatch(fs.readFileSync(path.join(dir, 'site.conf'), 'utf8'), /location = \/nyaa|wapa_nyaa|nyaa\.si/);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('nginx passes only the allowed search fields to Nyaa, keeps answers, and checks the account',
  { skip: !NGINX && 'nginx is not installed' }, async () => {
    // The stand-in: access.sh's answers by token, and Nyaa, which sets a cookie and asks not to be cached.
    const seen = [];
    const stub = http.createServer((req, res) => {
      if (req.url.startsWith('/access/check/downloads/')) {
        const token = /^MediaBrowser .*Token="(\w+)"/.exec(req.headers.authorization || '')?.[1];
        res.writeHead(!token ? 401 : token.startsWith('manage') ? 204 : 403).end();
        return;
      }
      seen.push({ url: req.url, headers: req.headers });
      res.writeHead(200, { 'Content-Type': 'application/xml', 'Set-Cookie': 'session=nyaa', 'Cache-Control': 'no-store' });
      res.end(FEED);
    });
    await new Promise(r => stub.listen(0, '127.0.0.1', r));
    const stubPort = stub.address().port;
    const port = await freePort();
    const dir = tmp();
    const conf = nginxConf(dir, site({ port, dir, stub: stubPort }));
    assert.equal(nginxTest(conf).status, 0, nginxTest(conf).stderr);
    const ngx = spawn(NGINX, ['-c', conf, '-g', 'daemon off;'], { stdio: 'ignore' });
    try {
      const get = (p, token, extra = {}) => new Promise((resolve, reject) => {
        const headers = { ...extra };
        if (token) headers.Authorization = `MediaBrowser Client="wapa-box", Token="${token}"`;
        const req = http.request({ host: '127.0.0.1', port, path: p, method: extra.method || 'GET', headers }, res => {
          let body = '';
          res.on('data', d => { body += d; });
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        });
        req.on('error', reject);
        req.end();
      });
      for (let i = 0; i < 50; i++) {   // wait for nginx to listen
        if (await get('/nyaa/rss').then(() => true, () => false)) break;
        await new Promise(r => setTimeout(r, 100));
      }
      const Q = '/nyaa/rss?q=sousou%20no%20frieren&c=1_2&f=2';

      assert.equal((await get(Q)).status, 401, 'no sign-in');
      assert.equal((await get(Q, 'viewer')).status, 403, 'watch-only account');
      assert.equal(seen.length, 0, 'Nyaa was not asked for either');

      const first = await get(`${Q}&page=view&u=someone&id=1`, 'manager1', { Cookie: 'wapa=secret', Referer: 'http://wapa.local/#/nyaa' });
      assert.equal(first.status, 200);
      assert.match(first.body, /Sousou no Frieren - 28/);
      assert.equal(first.headers['x-cache-status'], 'MISS');
      assert.equal(first.headers['set-cookie'], undefined, "Nyaa's cookie doesn't reach the browser");
      assert.equal(seen.length, 1);
      assert.equal(seen[0].url, '/?page=rss&q=sousou%20no%20frieren&c=1_2&f=2', 'only q, c and f, and page=rss');
      const sent = seen[0].headers;
      for (const k of ['cookie', 'x-emby-authorization', 'authorization', 'referer', 'x-forwarded-for', 'x-real-ip']) {
        assert.equal(sent[k], undefined, `${k} is not passed on`);
      }
      assert.match(sent['user-agent'], /^wapa-box /);

      const second = await get(Q, 'manager2');
      assert.equal(second.status, 200);
      assert.equal(second.headers['x-cache-status'], 'HIT', 'kept, whoever asks, despite Nyaa\'s no-store');
      const reordered = await get('/nyaa/rss?f=2&junk=1&c=1_2&q=sousou%20no%20frieren', 'manager1');
      assert.equal(reordered.headers['x-cache-status'], 'HIT', 'order and extra fields make no difference');
      assert.equal(seen.length, 1);

      // An & can only arrive encoded, inside the search words.
      const amp = await get('/nyaa/rss?q=a%26page%3Dview%26c%3D9&c=1_0&f=0', 'manager1');
      assert.equal(amp.status, 200);
      const upstream = new URLSearchParams(seen.at(-1).url.slice(2));
      assert.deepEqual([...upstream.keys()], ['page', 'q', 'c', 'f']);
      assert.equal(upstream.get('page'), 'rss');
      assert.equal(upstream.get('q'), 'a&page=view&c=9');
      assert.equal(upstream.get('c'), '1_0');

      const before = seen.length;
      for (const bad of [
        '/nyaa/rss?q=x&c=2_0&f=0', '/nyaa/rss?q=x&c=1_2%26page%3Dview&f=0', '/nyaa/rss?q=x&c=1_2&f=3',
        '/nyaa/rss?q=x&c=1_2', '/nyaa/rss?c=1_2&f=0', '/nyaa/rss?q=&c=1_2&f=0', '/nyaa/rss?q=a"b&c=1_2&f=0',
        '/nyaa/rss?q=a<b&c=1_2&f=0', `/nyaa/rss?q=${'a'.repeat(901)}&c=1_2&f=0`,
      ]) {
        assert.equal((await get(bad, 'manager1')).status, 400, `refused: ${bad}`);
      }
      assert.equal((await get(Q, 'manager1', { method: 'POST' })).status, 403, 'searching is GET only');
      assert.equal(seen.length, before, 'nothing refused reached Nyaa');

      // About 10 searches a minute per device, then a polite refusal.
      const burst = [];
      for (let i = 0; i < 14; i++) burst.push((await get(`/nyaa/rss?q=burst${i}&c=1_2&f=0`, 'manager1')).status);
      assert.ok(burst.includes(429), `too many searches are refused: ${burst.join(' ')}`);
    } finally {
      ngx.kill('SIGQUIT');
      await new Promise(r => ngx.once('exit', r));
      stub.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

const PYTHON = spawnSync('python3', ['--version']).status === 0 ? 'python3' : null;

test("nginx gives Transmission its own sign-in, never the browser's Jellyfin one, and /tr/ goes through tr-filter.py",
  { skip: (!NGINX && 'nginx is not installed') || (!PYTHON && 'python3 is not installed') }, async () => {
    const seen = [];
    const stub = http.createServer((req, res) => {
      if (req.url.startsWith('/access/check/downloads/')) {
        // access.sh sees the browser's own header (it's what tells it who is asking), and tells
        // nginx whether a manager is a Jellyfin admin.
        const token = /^MediaBrowser .*Token="(\w+)"/.exec(req.headers.authorization || '')?.[1];
        const level = { manage: 'manage', boss: 'admin' }[token];
        res.writeHead(level ? 204 : token ? 403 : 401, level ? { 'X-Wapa-Downloads': level } : {}).end();
        return;
      }
      let body = '';
      req.on('data', d => { body += d; });
      req.on('end', () => {
        seen.push({ url: req.url, headers: req.headers, body });
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"result":"success","arguments":{}}');
      });
    });
    await new Promise(r => stub.listen(0, '127.0.0.1', r));
    // tr-filter.py as a small server, in front of the stand-in Transmission.
    const filterPort = await freePort();
    const filter = spawn(PYTHON, ['-I', path.join(ROOT, 'tr-filter.py'), '--listen', String(filterPort)], {
      env: { ...process.env, TR_RPC: `http://127.0.0.1:${stub.address().port}/transmission/rpc`, WAPA_DOWNLOAD_DIR: '/srv/downloads', PYTHONDONTWRITEBYTECODE: '1' },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    await new Promise(r => filter.stdout.once('data', r));
    const dirs = [];
    try {
      for (const trAuth of ['Basic dHI6c2VjcmV0', '']) {
        const port = await freePort();
        const dir = tmp();
        dirs.push(dir);
        const conf = nginxConf(dir, site({ port, dir, stub: stub.address().port, trAuth, filter: filterPort }));
        assert.equal(nginxTest(conf).status, 0, nginxTest(conf).stderr);
        const ngx = spawn(NGINX, ['-c', conf, '-g', 'daemon off;'], { stdio: 'ignore' });
        try {
          const GET = '{"method":"torrent-get","arguments":{"fields":["id","name"]}}';
          const post = (p, headers, body = GET, method = 'POST') => new Promise((resolve, reject) => {
            const req = http.request({ host: '127.0.0.1', port, path: p, method, headers }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
            req.on('error', reject);
            req.end(body);
          });
          for (let i = 0; i < 50; i++) {
            if (await post('/tr/', {}).then(() => true, () => false)) break;
            await new Promise(r => setTimeout(r, 100));
          }
          const jf = `MediaBrowser Client="wapa-box", Device="Browser", DeviceId="d1", Version="1", Token="manage"`;
          seen.length = 0;
          for (const p of ['/tr/', '/tr/view/list', '/tr/view/session']) {
            assert.equal(await post(p, { Authorization: jf, 'X-Emby-Token': 'manage', 'X-Emby-Authorization': jf }), 200, p);
          }
          assert.equal(await post('/tr/', { Authorization: jf.replace('manage', 'viewer') }), 403);
          assert.equal(seen.length, 3);
          for (const { url, headers } of seen) {
            assert.equal(url, '/transmission/rpc');
            assert.equal(headers.authorization, trAuth || undefined, `Transmission's own sign-in (${trAuth || 'none'})`);
            assert.equal(headers['x-emby-authorization'], undefined);
            assert.equal(headers['x-emby-token'], undefined);
            assert.equal(headers['x-wapa-downloads'], undefined);
          }
          assert.deepEqual(JSON.parse(seen[0].body), JSON.parse(GET));

          // A manager: the limits, yes; a program to run, another folder, or a file on the
          // server, no, and none of those reaches Transmission. Saying "admin" doesn't help.
          seen.length = 0;
          const set = args => JSON.stringify({ method: 'session-set', arguments: args });
          assert.equal(await post('/tr/', { Authorization: jf }, set({ 'alt-speed-enabled': true })), 200);
          assert.equal(seen.length, 1);
          for (const body of [set({ 'script-torrent-done-enabled': true, 'script-torrent-done-filename': '/tmp/x.sh' }),
            set({ 'download-dir': '/etc' }), '{"method":"torrent-add","arguments":{"filename":"/etc/passwd"}}',
            '{"method":"torrent-set-location","arguments":{"ids":[1],"location":"/root","move":true}}']) {
            assert.equal(await post('/tr/', { Authorization: jf }, body), 403, body);
            assert.equal(await post('/tr/', { Authorization: jf, 'X-Wapa-Downloads': 'admin' }, body), 403, `${body}, saying admin`);
          }
          assert.equal(await post('/tr/', { Authorization: jf }, '', 'GET'), 403, 'POST only');
          assert.equal(seen.length, 1);
          // A Jellyfin admin may change anything (still only from home).
          assert.equal(await post('/tr/', { Authorization: jf.replace('manage', 'boss') }, set({ 'download-dir': '/srv/new' })), 200);
          assert.equal(seen.length, 2);
          assert.deepEqual(JSON.parse(seen[1].body), { method: 'session-set', arguments: { 'download-dir': '/srv/new' } });
        } finally {
          ngx.kill('SIGQUIT');
          await new Promise(r => ngx.once('exit', r));
        }
      }
    } finally {
      filter.kill();
      stub.close();
      for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
    }
  });
