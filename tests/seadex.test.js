// Unit tests for SeaDex marks and preferred releases (web/js/seadex.js): reading SeaDex's answer,
// matching Nyaa results to it, and sorting by the account's preferences. Then nginx.conf's
// /seadex/entries, run in a real nginx when one is installed: only the AniList id reaches SeaDex,
// answers are kept, and only managers may ask.
// Run with: node --test tests/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const sd = require('../web/js/seadex.js');
const { freePort } = require('./port');

// SeaDex's answer for Frieren (AniList 154587) as nginx asks for it (December 2026), trimmed:
// a best and an alternative release on Nyaa, and two on a private tracker (hash "<redacted>").
const FRIEREN = {
  items: [{
    alID: 154587, incomplete: false,
    notes: 'PMR is JPN BD Remux+LostYears properly synced to the BD\nLostYears is 9volt WEBRip with BD audio and dub',
    expand: { trs: [
      { dualAudio: true, infoHash: '143ED15E5E3DF072AE91ADAEB149973A887590DD', isBest: true, releaseGroup: 'PMR', tags: [], tracker: 'Nyaa', url: 'https://nyaa.si/view/1961373' },
      { dualAudio: true, infoHash: '<redacted>', isBest: true, releaseGroup: 'PMR', tags: [], tracker: 'AB', url: '/torrents.php?id=86576&torrentid=1167293' },
      { dualAudio: true, infoHash: '<redacted>', isBest: false, releaseGroup: 'LostYears', tags: [], tracker: 'AB', url: '/torrents.php?id=86576&torrentid=1162986' },
      { dualAudio: true, infoHash: 'fb9ce1e001837de7662bd72b3fb79b3fea13d03f', isBest: false, releaseGroup: 'LostYears', tags: ['Incomplete'], tracker: 'Nyaa', url: 'https://nyaa.si/view/1998171' },
    ] },
  }],
  page: 1, perPage: 30, totalItems: 1, totalPages: 1,
};

test("SeaDex's answer: the note and its Nyaa releases, private trackers left out", () => {
  const e = sd.parseSeadex(FRIEREN);
  assert.equal(e.none, false);
  assert.match(e.notes, /^PMR is JPN BD Remux/);
  assert.equal(e.releases.length, 2);
  assert.deepEqual(e.releases[0], { group: 'PMR', hash: '143ed15e5e3df072ae91adaeb149973a887590dd', page: 'https://nyaa.si/view/1961373', best: true, dualAudio: true, tags: [] });
  assert.equal(e.releases[1].best, false);
  assert.deepEqual(sd.seadexTags(e.releases[1]), ['Dual audio', 'Incomplete']);
  assert.equal(sd.seadexSummary(e), 'Best: PMR. Alternative: LostYears.');
});

test('no entry, and odd answers, are handled', () => {
  assert.deepEqual(sd.parseSeadex({ items: [] }), { none: true, notes: '', releases: [] });
  assert.equal(sd.parseSeadex(null).none, true);
  assert.equal(sd.parseSeadex('x').none, true);
  const odd = sd.parseSeadex({ items: [{ notes: 7, expand: { trs: [null, 'x', { tracker: 'Nyaa', url: 'javascript:alert(1)', infoHash: 'zz' },
    { tracker: 'nyaa', url: 'https://nyaa.si/view/5', infoHash: '', releaseGroup: 'G'.repeat(99), tags: ['a', 3, ''], isBest: 'yes' }] } }] });
  assert.equal(odd.notes, '7');
  assert.equal(odd.releases.length, 1, 'only a release with a real Nyaa page or hash');
  assert.equal(odd.releases[0].group.length, 60);
  assert.deepEqual(odd.releases[0].tags, ['a']);
  assert.equal(odd.releases[0].best, false, 'only true is best');
});

test('a Nyaa result matches SeaDex by info hash or by its Nyaa page', () => {
  const e = sd.parseSeadex(FRIEREN);
  const r = (hash, page) => ({ hash, page });
  assert.equal(sd.seadexMatch(r('143ed15e5e3df072ae91adaeb149973a887590dd', 'https://nyaa.si/view/1'), e).group, 'PMR');
  assert.equal(sd.seadexMatch(r('0'.repeat(40), 'https://nyaa.si/view/1998171'), e).group, 'LostYears');
  assert.equal(sd.seadexMatch(r('0'.repeat(40), 'https://nyaa.si/view/1'), e), null);
  assert.equal(sd.seadexMatch(r('', ''), { releases: [{ hash: '', page: '' }] }), null, 'empty fields never match');
  assert.equal(sd.seadexMatch(r('a', 'b'), null), null);
});

test('preferred groups: first named is most wanted, no repeats', () => {
  assert.deepEqual(sd.prefGroups(' SubsPlease, [Erai-raws] ,subsplease,, '), ['SubsPlease', 'Erai-raws']);
  assert.deepEqual(sd.prefGroups(''), []);
  assert.equal(sd.prefGroups(Array.from({ length: 20 }, (_, i) => `g${i}`).join(',')).length, 10);
  assert.deepEqual(sd.cleanPrefs({ groups: ['A'], resolution: '999p', lang: 'xx' }), { groups: ['A'], resolution: '', lang: '' });
  assert.deepEqual(sd.cleanPrefs(null), { groups: [], resolution: '', lang: '' });
  assert.equal(sd.hasPrefs(sd.cleanPrefs({ lang: 'en' })), true);
  assert.equal(sd.hasPrefs(sd.cleanPrefs({})), false);
});

test('subtitle languages, from the name or Nyaa\'s category', () => {
  const r = (title, category = '') => ({ title, category });
  assert.equal(sd.langMatches(r('[Hikari] Lowlight - 05 [VOSTFR][1080p]'), 'fr'), true);
  assert.equal(sd.langMatches(r('[Hikari] Lowlight - 05 [VOSTFR][1080p]'), 'en'), false);
  assert.equal(sd.langMatches(r('[SubsPlease] Show - 01 (1080p)', 'Anime - English-translated'), 'en'), true);
  assert.equal(sd.langMatches(r('[Erai-raws] Show - 01 [1080p][Multiple Subtitle][ENG][POR-BR]'), 'en'), true);
  assert.equal(sd.langMatches(r('[Group] Show - 01 [Multi-Subs]'), 'en'), true);
  assert.equal(sd.langMatches(r('[Group] Show - 01 [PT-BR]'), 'pt'), true);
  assert.equal(sd.langMatches(r('[Group] Show - 01 [GerSub]'), 'de'), true);
  assert.equal(sd.langMatches(r('Gerald - 01'), 'de'), false, 'whole words only');
  assert.equal(sd.langMatches(r('x'), 'nope'), false);
});

test('preferences sort: group first, then picture size, then subtitles', () => {
  const p = sd.cleanPrefs({ groups: ['Lantern', 'Kumo'], resolution: '1080p', lang: 'fr' });
  const s = (group, resolution, title = '') => sd.prefScore({ group, resolution, title, category: '' }, p);
  assert.ok(s('Lantern', '720p') > s('Kumo', '1080p'), 'the first group beats the second');
  assert.ok(s('Kumo', '720p') > s('Other', '1080p', 'VOSTFR'), 'any preferred group beats size and subtitles');
  assert.ok(s('Lantern', '1080p') > s('Lantern', '720p'));
  assert.ok(s('Other', '1080p') > s('Other', '720p', 'VOSTFR'), 'size beats subtitles');
  assert.ok(s('lantern', '') > 0, 'groups in any letter case');
  assert.equal(sd.prefScore({ group: 'Lantern', resolution: '1080p', title: '' }, sd.cleanPrefs({})), 0);
});

// ---------- nginx ----------

const NGINX = ['/usr/sbin/nginx', '/usr/bin/nginx'].find(f => fs.existsSync(f));
const CONF = fs.readFileSync(path.join(ROOT, 'nginx.conf'), 'utf8');

// The site as install.sh writes it with downloads on, SeaDex and access.sh at a stand-in.
function site({ port, dir, stub }) {
  return CONF.split('\n').filter(l => !l.includes('#@SEERR ')).join('\n')
    .replace(/#@(TR|WEB) /g, '')
    .replace(/@PORT@/g, String(port)).replace(/@ROOT@/g, dir)
    .replace(/@TR_RPC@/g, 'http://127.0.0.1:9/transmission/rpc').replace(/@TR_AUTH@/g, '').replace(/@RESOLVER@/g, '127.0.0.1')
    .replaceAll('/var/cache/wapa-box/', `${dir}/cache-`)
    .replace('https://$seadex/', `http://127.0.0.1:${stub}/`)
    .replaceAll('http://unix:/run/wapa-box-access.sock:', `http://127.0.0.1:${stub}/access`);
}

test('SeaDex lines are marked #@TR (managers only), and install.sh keeps #@WEB and fills @RESOLVER@ always', () => {
  for (const l of CONF.split('\n').filter(x => /seadex/i.test(x) && !/^\s*#(?!@TR )/.test(x))) {
    assert.ok(l.includes('#@TR '), `marked #@TR: ${l.trim()}`);
  }
  const install = fs.readFileSync(path.join(ROOT, 'install.sh'), 'utf8');
  assert.match(install, /tr_lines\+=\(-e "s\|#@WEB \|\|" -e "s\|@RESOLVER@\|\$\(name_servers\)\|"\)/);
});

test('nginx passes only the AniList id to SeaDex, keeps answers, and checks the account',
  { skip: !NGINX && 'nginx is not installed' }, async () => {
    const seen = [];
    const stub = http.createServer((req, res) => {
      if (req.url.startsWith('/access/check/downloads/')) {
        const token = /^MediaBrowser .*Token="(\w+)"/.exec(req.headers.authorization || '')?.[1];
        res.writeHead(!token ? 401 : token.startsWith('manage') ? 204 : 403).end();
        return;
      }
      seen.push({ url: req.url, headers: req.headers });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=UTF-8', 'Set-Cookie': 'pb=1', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(FRIEREN));
    });
    await new Promise(r => stub.listen(0, '127.0.0.1', r));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-seadex-'));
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
      const get = (p, token, extra = {}) => new Promise((resolve, reject) => {
        const headers = { ...extra };
        delete headers.method;
        if (token) headers.Authorization = `MediaBrowser Client="wapa-box", Token="${token}"`;
        const req = http.request({ host: '127.0.0.1', port, path: p, method: extra.method || 'GET', headers }, res => {
          let body = '';
          res.on('data', d => { body += d; });
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        });
        req.on('error', reject);
        req.end();
      });
      for (let i = 0; i < 50; i++) {
        if (await get('/seadex/entries').then(() => true, () => false)) break;
        await new Promise(r => setTimeout(r, 100));
      }
      const Q = '/seadex/entries?al=154587';
      assert.equal((await get(Q)).status, 401, 'no sign-in');
      assert.equal((await get(Q, 'viewer')).status, 403, 'watch-only account');
      assert.equal(seen.length, 0);

      const first = await get(`${Q}&filter=x&expand=y`, 'manager1', { Cookie: 'wapa=secret', Referer: 'http://wapa.local/' });
      assert.equal(first.status, 200);
      assert.equal(sd.parseSeadex(JSON.parse(first.body)).releases.length, 2);
      assert.equal(first.headers['x-cache-status'], 'MISS');
      assert.equal(first.headers['set-cookie'], undefined);
      assert.equal(seen.length, 1);
      const u = new URL(seen[0].url, 'http://x');
      assert.equal(u.pathname, '/api/collections/entries/records');
      assert.equal(u.searchParams.get('filter'), 'alID=154587', 'only the id, whatever else was sent');
      assert.equal(u.searchParams.get('expand'), 'trs');
      assert.match(u.searchParams.get('fields'), /expand\.trs\.infoHash/);
      for (const k of ['cookie', 'authorization', 'referer', 'x-forwarded-for']) assert.equal(seen[0].headers[k], undefined, `${k} is not passed on`);
      assert.match(seen[0].headers['user-agent'], /^wapa-box /);

      const again = await get(Q, 'manager2');
      assert.equal(again.headers['x-cache-status'], 'HIT', 'kept, despite no-store');
      assert.equal(seen.length, 1);

      for (const bad of ['/seadex/entries', '/seadex/entries?al=0', '/seadex/entries?al=12a', '/seadex/entries?al=1%26filter%3Dx',
        '/seadex/entries?al=1234567890', '/seadex/entries?al=-1']) {
        assert.equal((await get(bad, 'manager1')).status, 400, `refused: ${bad}`);
      }
      assert.equal((await get(Q, 'manager1', { method: 'POST' })).status, 403, 'GET only');
      assert.equal(seen.length, 1, 'nothing refused reached SeaDex');
    } finally {
      ngx.kill('SIGQUIT');
      await new Promise(r => ngx.once('exit', r));
      stub.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
