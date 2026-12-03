// The Airing page and auto-download (PLAN 2.9c, 2.9e) around airing.py, which tests/airing_test.py
// tests itself: nginx's /airing/ (the week for any signed-in account, the rules at home for
// accounts that may add downloads with the level from access.sh, covers through the server), the
// auto-downloader's own socket to the Nyaa search (the same checks and cache as /nyaa/rss), and
// install.sh's units. Then the page's own helpers (web/js/airing.js): weeks, countdowns, marks.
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
const INSTALL = read('install.sh');
const CONF = read('nginx.conf');
const AIRING = read('airing.py');

// ---------- Everyone agrees ----------

test('nginx, airing.py and install.sh agree on the sockets', () => {
  assert.deepEqual([...new Set(CONF.match(/http:\/\/unix:\/run\/wapa-box-airing\.sock:/g))], ['http://unix:/run/wapa-box-airing.sock:']);
  assert.match(INSTALL, /^ListenStream=\/run\/wapa-box-airing\.sock$/m);
  // The auto-downloader's way to the Nyaa search: nginx listens where airing.py and its unit look.
  assert.match(CONF, /^#@TR #@GRAB {5}listen unix:\/run\/wapa-box-grab\/nyaa\.sock;$/m);
  assert.match(AIRING, /^NYAA = os\.environ\.get\('WAPA_GRAB_NYAA', 'unix:\/run\/wapa-box-grab\/nyaa\.sock'\)$/m);
  assert.match(INSTALL, /^Environment=WAPA_GRAB_NYAA=unix:\/run\/wapa-box-grab\/nyaa\.sock$/m);
  assert.ok(INSTALL.includes("'d /run/wapa-box-grab 0750 root wapa-airing -'"), 'a folder only wapa-airing (and root) may enter');
  // The state folder, in airing.py and its units.
  assert.match(AIRING, /^STATE_DIR = os\.environ\.get\('WAPA_AIRING_DIR', '\/var\/lib\/wapa-box\/airing'\)$/m);
  assert.match(INSTALL, /^Environment=WAPA_AIRING_DIR=\/var\/lib\/wapa-box\/airing\nStateDirectory=wapa-box\/airing\nStateDirectoryMode=0700$/m);
});

test('the auto-downloader\'s lines are there only with downloads, and every test and CI step knows them', () => {
  const grab = CONF.split('\n').filter(l => l.includes('#@GRAB'));
  assert.ok(grab.length > 10);
  for (const l of grab) assert.ok(l.startsWith('#@TR #@GRAB '), `downloads first, then GRAB: ${l}`);
  // install.sh: with downloads, both markers go; without, every #@TR line goes, these with them.
  assert.match(INSTALL, /tr_lines\+=\(-e "s\|#@GRAB \|\|"\)/);
  const ci = read('.github/workflows/tests.yml');
  assert.match(ci, /-e 's\|#@GRAB \|\|'/);
  assert.match(ci, /-e '\/#@GRAB \/d'/);
  assert.match(ci, /\/run\/wapa-box-grab/, 'CI makes the folder nginx -t needs');
  assert.match(ci, /python3 -I tests\/airing_test\.py/);
});

test('the auto-downloader\'s Nyaa search is the Nyaa page\'s, with its own limit', () => {
  // The lines of the location block that starts with exactly this line, without comments.
  const block = (text, first) => {
    const lines = text.split('\n');
    const i = lines.indexOf(first);
    assert.ok(i >= 0, first);
    const out = [];
    for (let k = i + 1; !/^\s*}$/.test(lines[k]); k++) out.push(lines[k]);
    return out.map(l => l.trim()).filter(l => l && !l.startsWith('# '));
  };
  const page = block(CONF.replaceAll('#@TR ', ''), '    location = /nyaa/rss {');
  const grab = block(CONF.replaceAll('#@TR #@GRAB ', ''), '    location = /nyaa/rss {');
  const own = l => /^(limit_req |if \(\$wapa_home|auth_request)/.test(l);
  assert.deepEqual(grab.filter(l => !own(l)), page.filter(l => !own(l)));
  assert.ok(grab.includes('limit_req zone=wapa_grab_rate burst=5 nodelay;'));
  assert.ok(grab.includes('proxy_cache_key "nyaa $arg_q $arg_c $arg_f";'), 'the same cache, so the same search is asked once');
  assert.ok(!grab.some(l => /auth_request|wapa_home/.test(l)), 'no account: only wapa-airing can reach the socket');
});

test('every /airing/ location, and what is marked', () => {
  const locations = CONF.split('\n').filter(l => /location [~=]* *"?\^?\/airing\//.test(l)).map(l => l.trim());
  assert.deepEqual(locations, [
    'location = /airing/week {',
    '#@TR location ~ "^/airing/(?<wapa_rules>rules(?:/[1-9][0-9]{0,8})?)$" {',
    '#@WEB location ~ "^/airing/cover/(?<wapa_cover>(?:small|medium|large)/[A-Za-z0-9_-]{1,100}\\.(?:jpg|jpeg|png|webp|gif))$" {',
    'location /airing/ {',
  ]);
});

// ---------- nginx ----------

const NGINX = ['/usr/sbin/nginx', '/usr/bin/nginx'].find(f => fs.existsSync(f));
const nginxSkip = !NGINX && 'nginx is not installed';
const UID = 'a'.repeat(32);
const SPOOF = { 'X-Wapa-Downloads': 'admin', 'X-Wapa-User-Id': 'c'.repeat(32), Cookie: 'wapa=1', 'X-Emby-Token': 'good' };

// The site with downloads (or without), at home or from outside, in a real nginx. Stand-ins on
// ports of their own: access.sh (the tokens "good" may manage downloads, "admin" is a Jellyfin
// admin, "viewer" is signed in but may not), airing.py, and Nyaa.
async function airingSite({ home = true, tr = true } = {}, fn) {
  const checks = [];
  const reached = [];
  const nyaa = [];
  const access = http.createServer((req, res) => {
    const token = /^MediaBrowser .*Token="(\w+)"/.exec(req.headers.authorization || '')?.[1];
    checks.push(`${req.url} ${token || '-'}`);
    const known = ['good', 'admin', 'viewer'].includes(token);
    if (!known) return res.writeHead(401).end();
    if (req.url === '/check/account') return res.writeHead(204, { 'X-Wapa-User-Id': UID }).end();
    if (req.url === '/check/downloads/manage') {
      if (token === 'viewer') return res.writeHead(403).end();
      return res.writeHead(204, { 'X-Wapa-Downloads': token === 'admin' ? 'admin' : 'manage' }).end();
    }
    return res.writeHead(404).end();
  });
  const airing = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      reached.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end('{"ok":true}');
    });
  });
  const feed = http.createServer((req, res) => {
    nyaa.push(req.url);
    res.writeHead(200, { 'Content-Type': 'application/rss+xml' }).end('<rss><channel></channel></rss>');
  });
  for (const s of [access, airing, feed]) {
    await new Promise(r => s.listen(0, '127.0.0.1', r));
    s.unref();
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-airing-nginx-'));
  fs.chmodSync(dir, 0o755);
  fs.writeFileSync(path.join(dir, 'index.html'), 'wapa-box');
  fs.chmodSync(path.join(dir, 'index.html'), 0o644);
  const listen = await freePort();
  const grabSock = path.join(dir, 'nyaa.sock');
  let text = CONF.split('\n').filter(l => !/#@(SEERR|SEERRJOBS|GAMES|TV) /.test(l)).join('\n').replaceAll('#@WEB ', '');
  text = tr ? text.replaceAll('#@TR ', '').replaceAll('#@GRAB ', '') : text.split('\n').filter(l => !l.includes('#@TR ')).join('\n');
  text = text.replace(/@RESOLVER@/g, '127.0.0.1').replace(/@PORT@/g, String(listen)).replace(/@ROOT@/g, dir)
    .replace(/@TR_RPC@/g, 'http://127.0.0.1:9/transmission/rpc').replace(/@TR_AUTH@/g, '')
    .replaceAll('/var/cache/wapa-box/', `${dir}/cache-`)
    .replaceAll('http://unix:/run/wapa-box-access.sock:', `http://127.0.0.1:${access.address().port}`)
    .replaceAll('http://unix:/run/wapa-box-airing.sock:', `http://127.0.0.1:${airing.address().port}`)
    .replaceAll('unix:/run/wapa-box-grab/nyaa.sock', `unix:${grabSock}`)
    .replaceAll('https://$nyaa/', `http://127.0.0.1:${feed.address().port}/`);
  if (!home) text = text.replace('    127.0.0.0/8 1;\n', '');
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
  const t = spawnSync(NGINX, ['-t', '-q', '-c', conf], { encoding: 'utf8' });
  assert.equal(t.status, 0, t.stderr);
  const ngx = spawn(NGINX, ['-c', conf, '-g', 'daemon off;'], { stdio: 'ignore' });
  const ask = (method, p, { token, headers = {}, body, socketPath } = {}) => new Promise((resolve, reject) => {
    const h = { ...headers };
    if (token) h.Authorization = `MediaBrowser Client="wapa-box", Token="${token}"`;
    if (body !== undefined && !h['Content-Type']) h['Content-Type'] = 'application/json';
    const where = socketPath ? { socketPath } : { host: '127.0.0.1', port: listen };
    const req = http.request({ ...where, path: p, method, headers: h }, res => {
      let data = '';
      res.on('data', d => { data += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    req.end(body);
  });
  try {
    for (let i = 0; i < 50; i++) {
      if (await ask('GET', '/').then(() => true, () => false)) break;
      await new Promise(r => setTimeout(r, 100));
    }
    await fn({ ask, checks, reached, nyaa, grabSock });
  } finally {
    ngx.kill('SIGQUIT');
    await new Promise(r => ngx.once('exit', r));
    for (const s of [access, airing, feed]) s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const noBrowser = x => {
  for (const h of ['authorization', 'cookie', 'x-emby-token', 'x-wapa-user-id']) assert.equal(x.headers[h], undefined, `${h} stays out`);
};

test('nginx: the week, for any signed-in account, with only its start passed on', { skip: nginxSkip }, async () => {
  for (const home of [true, false]) {
    await airingSite({ home }, async ({ ask, reached }) => {
      assert.equal((await ask('GET', '/airing/week?from=1800000000')).status, 401, 'no sign-in');
      assert.equal((await ask('GET', '/airing/week?from=1800000000', { token: 'bad', headers: SPOOF })).status, 401);
      assert.equal(reached.length, 0);
      let r = await ask('GET', '/airing/week?from=1800000000&from=5&x=%0A', { token: 'viewer', headers: SPOOF });
      assert.equal(r.status, 200, home ? 'at home' : 'from outside too');
      assert.equal(r.headers['cache-control'], 'no-store');
      assert.equal(reached.length, 1);
      assert.equal(reached[0].method, 'GET');
      assert.equal(reached[0].url, '/airing/week?from=1800000000');
      noBrowser(reached[0]);
      assert.equal(reached[0].headers['x-wapa-downloads'], undefined, 'the browser can\'t claim a level');
      for (const p of ['/airing/week', '/airing/week?from=', '/airing/week?from=abc', '/airing/week?from=-5', '/airing/week?from=1%2B1',
        '/airing/week?from=1234567890123']) {
        assert.equal((await ask('GET', p, { token: 'good' })).status, 400, p);
      }
      assert.equal((await ask('POST', '/airing/week?from=900', { token: 'good', body: '{}' })).status, 403);
      for (const p of ['/airing/', '/airing/weekx?from=900', '/airing/week/?from=900', '/airing/other']) {
        assert.equal((await ask('GET', p, { token: 'good' })).status, 404, p);
      }
      assert.equal(reached.length, 1, 'none of those reached airing.py');
    });
  }
});

test('nginx: the rules, at home, for accounts that may add downloads, with the level from access.sh', { skip: nginxSkip }, async () => {
  await airingSite({}, async ({ ask, reached }) => {
    assert.equal((await ask('GET', '/airing/rules')).status, 401);
    assert.equal((await ask('GET', '/airing/rules/5114', { token: 'viewer', headers: SPOOF })).status, 403);
    assert.equal(reached.length, 0);
    let r = await ask('GET', '/airing/rules', { token: 'good', headers: SPOOF });
    assert.equal(r.status, 200);
    assert.equal(reached[0].url, '/airing/rules');
    assert.equal(reached[0].headers['x-wapa-downloads'], 'manage', 'from access.sh, not the browser');
    noBrowser(reached[0]);
    await ask('GET', '/airing/rules/5114', { token: 'admin' });
    assert.equal(reached[1].headers['x-wapa-downloads'], 'admin');
    const rule = JSON.stringify({ on: true, query: 'Sousou no Frieren', groups: [], resolution: '1080p', subs: 'en', from: 1 });
    r = await ask('PUT', '/airing/rules/5114', { token: 'good', headers: { ...SPOOF, 'Content-Type': 'text/plain' }, body: rule });
    assert.equal(r.status, 200);
    const put = reached.at(-1);
    assert.equal(`${put.method} ${put.url}`, 'PUT /airing/rules/5114');
    assert.equal(put.body, rule);
    assert.equal(put.headers['content-length'], String(Buffer.byteLength(rule)));
    assert.equal(put.headers['content-type'], 'application/json');
    noBrowser(put);
    await ask('DELETE', '/airing/rules/5114', { token: 'good' });
    assert.equal(`${reached.at(-1).method} ${reached.at(-1).url}`, 'DELETE /airing/rules/5114');
    const before = reached.length;
    assert.equal((await ask('POST', '/airing/rules/5114', { token: 'good', body: rule })).status, 403);
    assert.equal((await ask('PUT', '/airing/rules/5114', { token: 'good', body: 'x'.repeat(5000) })).status, 413);
    for (const p of ['/airing/rules/', '/airing/rules/0', '/airing/rules/0123', '/airing/rules/1234567890', '/airing/rules/5114/x',
      '/airing/rulesx']) {
      assert.equal((await ask('GET', p, { token: 'good' })).status, 404, p);
    }
    // nginx tidies the dots away first, so this is the week, which wants its start.
    assert.equal((await ask('GET', '/airing/rules/../week', { token: 'good' })).status, 400);
    assert.equal(reached.length, before, 'none of those reached airing.py');
    // nginx decodes the address before matching it, so an encoded slash is just a slash.
    assert.equal((await ask('GET', '/airing/rules%2F5114', { token: 'good' })).status, 200);
    assert.equal(`${reached.at(-1).method} ${reached.at(-1).url}`, 'GET /airing/rules/5114');
  });
});

test('nginx: the rules from outside, or without downloads, are not there', { skip: nginxSkip }, async () => {
  await airingSite({ home: false }, async ({ ask, checks, reached }) => {
    for (const [m, p] of [['GET', '/airing/rules'], ['GET', '/airing/rules/5114'], ['PUT', '/airing/rules/5114'], ['DELETE', '/airing/rules/5114']]) {
      assert.equal((await ask(m, p, { token: 'good', body: m === 'PUT' ? '{}' : undefined })).status, 404, p);
    }
    assert.equal(reached.length, 0);
    assert.equal(checks.length, 0, 'not even the sign-in is checked');
  });
  await airingSite({ tr: false }, async ({ ask, reached }) => {
    assert.equal((await ask('GET', '/airing/rules', { token: 'good' })).status, 404);
    assert.equal((await ask('GET', '/airing/week?from=900', { token: 'good' })).status, 200, 'the week is there without downloads');
    assert.equal(reached.length, 1);
  });
});

test('nginx: covers for signed-in accounts, AniList\'s cover names only', { skip: nginxSkip }, async () => {
  await airingSite({}, async ({ ask, checks }) => {
    assert.equal((await ask('GET', '/airing/cover/medium/bx5114-Ab_C9.jpg')).status, 401, 'no sign-in');
    assert.equal((await ask('GET', '/airing/cover/large/bx5114.png', { token: 'bad' })).status, 401);
    assert.equal((await ask('POST', '/airing/cover/medium/bx5114.jpg', { token: 'good', body: '{}' })).status, 403);
    const asked = checks.length;
    for (const p of ['/airing/cover/', '/airing/cover/tiny/bx1.jpg', '/airing/cover/medium/bx1.svg', '/airing/cover/medium/../x.jpg',
      '/airing/cover/medium/a%2Fb.jpg', '/airing/cover/medium/a.b.jpg', '/airing/cover/medium/' + 'a'.repeat(101) + '.jpg',
      '/airing/cover/medium/sub/x.jpg', '/airing/cover/medium/x.jpg.html']) {
      assert.equal((await ask('GET', p, { token: 'good' })).status, 404, p);
    }
    assert.equal(checks.length, asked, 'refused before the sign-in is asked');
  });
});

test('nginx: the auto-downloader\'s socket: the Nyaa search and its cache, nothing else', { skip: nginxSkip }, async () => {
  await airingSite({}, async ({ ask, nyaa, checks, grabSock }) => {
    const q = '/nyaa/rss?q=SubsPlease%20Sousou%20no%20Frieren%201080p&c=1_2&f=0';
    let r = await ask('GET', q, { socketPath: grabSock });
    assert.equal(r.status, 200);
    assert.equal(r.headers['x-cache-status'], 'MISS');
    assert.deepEqual(nyaa, ['/?page=rss&q=SubsPlease%20Sousou%20no%20Frieren%201080p&c=1_2&f=0']);
    // The Nyaa page's search for the same words is answered from the same cache, and the other way round.
    r = await ask('GET', q, { token: 'good' });
    assert.equal(r.status, 200);
    assert.equal(r.headers['x-cache-status'], 'HIT');
    await ask('GET', '/nyaa/rss?q=Lowlight&c=1_2&f=0', { token: 'good' });
    r = await ask('GET', '/nyaa/rss?q=Lowlight&c=1_2&f=0', { socketPath: grabSock });
    assert.equal(r.headers['x-cache-status'], 'HIT');
    assert.equal(nyaa.length, 2);
    assert.equal(checks.filter(c => c.startsWith('/check/downloads/manage')).length, 2, 'the socket asks for no account; the page does');
    for (const p of ['/nyaa/rss?q=a;b&c=1_2&f=0', '/nyaa/rss?q=x&c=2_0&f=0', '/nyaa/rss?q=x&c=1_2&f=9', '/nyaa/rss?c=1_2&f=0']) {
      assert.equal((await ask('GET', p, { socketPath: grabSock })).status, 400, p);
    }
    assert.equal((await ask('POST', q, { socketPath: grabSock, body: '{}' })).status, 403);
    for (const p of ['/', '/airing/week?from=900', '/tr/', '/nyaa/rssx?q=x&c=1_2&f=0']) {
      assert.equal((await ask('GET', p, { socketPath: grabSock })).status, 404, p);
    }
    // A few a minute: a burst of new searches is cut off.
    const statuses = [];
    for (let k = 0; k < 9; k++) statuses.push((await ask('GET', `/nyaa/rss?q=burst${k}&c=1_2&f=0`, { socketPath: grabSock })).status);
    assert.ok(statuses.includes(429), statuses.join(' '));
  });
});

// ---------- install.sh ----------

test('install.sh: the service on a socket for nginx only, the timer only with downloads, as a user of its own', () => {
  const part = INSTALL.match(/^# ---------- Airing calendar and auto-download ----------\n([\s\S]*?)^# ---------- Game saves/m)[1];
  assert.match(part, /^install -D -m 755 -- "\$SRC\/airing\.py" \/usr\/lib\/wapa-box\/airing$/m);
  assert.match(INSTALL, /useradd --system --user-group --no-create-home --home-dir \/var\/lib\/wapa-box\/airing --shell \/usr\/bin\/nologin wapa-airing/);
  const socket = part.match(/cat > \/etc\/systemd\/system\/wapa-box-airing\.socket <<EOF\n([\s\S]*?)^EOF$/m)[1];
  for (const line of ['ListenStream=/run/wapa-box-airing.sock', 'SocketUser=root', 'SocketGroup=$acc_group', 'SocketMode=0660', 'Accept=yes']) {
    assert.ok(socket.split('\n').includes(line), line);
  }
  const shared = part.match(/^airing_unit="([\s\S]*?)"$/m)[1].split('\n');
  for (const line of ['User=wapa-airing', 'Group=wapa-airing', 'UMask=0077', 'NoNewPrivileges=true', 'ProtectSystem=strict', 'ProtectHome=true',
    'PrivateTmp=true', 'CapabilityBoundingSet=', 'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6']) {
    assert.ok(shared.includes(line), line);
  }
  // Nothing on the home network but what it needs (the name servers, Transmission).
  assert.ok(shared.includes('IPAddressDeny=10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10 fc00::/7 fe80::/10'));
  const service = part.match(/cat > \/etc\/systemd\/system\/wapa-box-airing@\.service <<EOF\n([\s\S]*?)^EOF$/m)[1].split('\n');
  for (const line of ['ExecStart=/usr/bin/python3 -I /usr/lib/wapa-box/airing', 'StandardInput=socket', 'StandardOutput=socket', '$airing_unit',
    'IPAddressAllow=localhost$auth_dns']) {
    assert.ok(service.includes(line), line);
  }
  const tr = part.match(/^if \[\[ -n \$TR_URL \]\]; then\n([\s\S]*?)^else\n([\s\S]*?)^fi$/m);
  assert.ok(tr, 'with downloads, and without');
  const grab = tr[1].match(/cat > \/etc\/systemd\/system\/wapa-box-autograb\.service <<EOF\n([\s\S]*?)^EOF$/m)[1].split('\n');
  for (const line of ['Type=oneshot', 'ExecStart=/usr/bin/python3 -I /usr/lib/wapa-box/airing --grab', 'Environment=TR_RPC=$TR_RPC', '$grab_cred',
    '$airing_unit', 'IPAddressAllow=localhost$auth_dns$grab_allow']) {
    assert.ok(grab.includes(line), line);
  }
  // Transmission's password reaches it through systemd, never by reading root's file itself.
  assert.match(tr[1], /if \[\[ -s \$TR_SECRET \]\]; then grab_cred="LoadCredential=tr\.auth:\$TR_SECRET"; fi/);
  assert.match(AIRING, /os\.path\.join\(os\.environ\['CREDENTIALS_DIRECTORY'\], 'tr\.auth'\)/);
  const timer = tr[1].match(/cat > \/etc\/systemd\/system\/wapa-box-autograb\.timer <<'EOF'\n([\s\S]*?)^EOF$/m)[1].split('\n');
  for (const line of ['OnBootSec=5min', 'OnUnitInactiveSec=10min', 'WantedBy=timers.target']) assert.ok(timer.includes(line), line);
  assert.match(tr[2], /systemctl disable --now wapa-box-autograb\.timer/);
  assert.match(tr[2], /rm -f -- \/etc\/systemd\/system\/wapa-box-autograb\.service \/etc\/systemd\/system\/wapa-box-autograb\.timer/);
  // Started with the others, and gone on uninstall, the rules kept.
  assert.match(INSTALL, /^if \[\[ -n \$TR_URL \]\]; then services\+=\([^)]*wapa-box-autograb\.timer[^)]*\); fi$/m);
  assert.match(INSTALL, /^services\+=\(wapa-box-airing\.socket\)$/m);
  assert.match(INSTALL, /systemctl disable --now [^\n]*wapa-box-airing\.socket/);
  assert.doesNotMatch(INSTALL, /rm -r[f]* -- \/var\/lib\/wapa-box\/airing/);
});

test('install.sh: Transmission\'s address for the timer, from TR_URL', () => {
  const part = INSTALL.match(/^ {2}tr_host=\$\{TR_URL#\*:\/\/\}\n([\s\S]*?)^ {2}grab_cred=$/m);
  assert.ok(part);
  const script = `set -uo pipefail\nwarn() { echo "warn: $*"; }\ngetent() { [[ $2 == nas.lan ]] && printf '%s\\n' '192.168.3.20    STREAM nas.lan' '192.168.3.20    DGRAM' '192.168.3.21    STREAM'; return 0; }\n`
    + `TR_URL=$1\n${part[0]}\necho "allow=[$grab_allow]"\n`;
  const host = url => spawnSync('bash', ['-c', script, 'x', url], { encoding: 'utf8' }).stdout.trim().split('\n').at(-1);
  if (process.platform !== 'linux') return;
  assert.equal(host('http://127.0.0.1:9091'), 'allow=[ 127.0.0.1]');
  assert.equal(host('http://localhost:9091/transmission/rpc'), 'allow=[]');
  assert.equal(host('http://192.168.3.20:9091'), 'allow=[ 192.168.3.20]');
  assert.equal(host('http://[fd00::5]:9091'), 'allow=[ fd00::5]');
  assert.equal(host('http://nas.lan:9091'), 'allow=[ 192.168.3.20 192.168.3.21]');
  assert.match(spawnSync('bash', ['-c', script, 'x', 'http://gone.lan:9091'], { encoding: 'utf8' }).stdout, /warn: Couldn't find gone\.lan's address/);
});

// ---------- The page's helpers (web/js/airing.js) ----------

// Enough of a browser for the helpers: pictures' addresses read the document's lo-fi setting and
// the stored settings. ago() is requests.js's, here a stand-in.
const ctx = vm.createContext({ console, URLSearchParams, URL, crypto: globalThis.crypto, location: { hash: '#/' }, Date, Intl,
  document: { documentElement: { dataset: {} } }, localStorage: { getItem: () => null, setItem() {}, removeItem() {} } });
for (const file of ['core.js', 'accounts.js', 'downloads.js', 'nyaa.js', 'seadex.js', 'airing.js']) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'web', 'js', file), 'utf8'), ctx, { filename: file });
}
vm.runInContext('session = { token: "tok", userId: "u", name: "Test" }; function ago() { return "5 minutes ago"; }', ctx);
const h = vm.runInContext(`({ airingWeekStart, isoWeek, airingCountdown, airingDayOf, airingEpisode, airingTitle, airingTags, airingWeek,
  airingSummary, autograbWords, autograbWaiting, autograbLine, airingRow })`, ctx);

// One entry of /airing/week, as airing.py gives it.
const show = (id, at, episode, { media = {}, ...more } = {}) => ({ id: id * 1000 + episode, at, episode, auto: false, grabbed: false, ...more,
  media: { id, romaji: `Show ${id}`, english: '', native: '', cover: '', color: '', format: 'TV', ...media } });

test('airing.js: weeks start on Monday in the viewer\'s time, and are numbered as ISO weeks', () => {
  const wed = new Date(2026, 11, 2, 18, 16);
  assert.equal(h.airingWeekStart(0, wed).getTime(), new Date(2026, 10, 30).getTime());
  assert.equal(h.airingWeekStart(-1, wed).getTime(), new Date(2026, 10, 23).getTime());
  assert.equal(h.airingWeekStart(1, wed).getTime(), new Date(2026, 11, 7).getTime());
  assert.equal(h.airingWeekStart(0, new Date(2026, 10, 29, 23, 59)).getTime(), new Date(2026, 10, 23).getTime(), 'Sunday is the week\'s end');
  assert.equal(h.airingWeekStart(0, new Date(2026, 10, 30, 0, 0)).getTime(), new Date(2026, 10, 30).getTime());
  assert.equal(h.isoWeek(new Date(2026, 10, 30)), 49);
  assert.equal(h.isoWeek(new Date(2026, 0, 1)), 1);
  assert.equal(h.isoWeek(new Date(2027, 0, 1)), 53);
  assert.equal(h.isoWeek(new Date(2025, 11, 29)), 1);
  assert.equal(h.airingDayOf(new Date(2026, 11, 2, 23, 59).getTime() / 1000, new Date(2026, 10, 30)), 2);
  assert.equal(h.airingDayOf(new Date(2026, 11, 6, 0, 0).getTime() / 1000, new Date(2026, 10, 30)), 6);
});

test('airing.js: countdowns, episode labels and titles', () => {
  assert.equal(h.airingCountdown(2 * 3600 + 14 * 60 + 59), '2h 14m');
  assert.equal(h.airingCountdown(3 * 86400 + 2 * 3600 + 5), '3d 2h');
  assert.equal(h.airingCountdown(14 * 60), '14m');
  assert.equal(h.airingCountdown(59), '<1m');
  assert.equal(h.airingCountdown(-30), '<1m');
  assert.equal(h.airingEpisode({ episode: 7, media: { format: 'TV' } }), 'EP 07');
  assert.equal(h.airingEpisode({ episode: 1100, media: { format: 'TV' } }), 'EP 1100');
  assert.equal(h.airingEpisode({ episode: 1, media: { format: 'SPECIAL' } }), 'SP 01');
  assert.equal(h.airingTitle({ id: 1, romaji: 'Sousou no Frieren', english: 'Frieren' }), 'Sousou no Frieren');
  assert.equal(h.airingTitle({ id: 1, romaji: '', english: 'Frieren' }), 'Frieren');
  assert.equal(h.airingTitle({ id: 9, romaji: '', english: '', native: '' }), 'AniList 9');
});

test('airing.js: the week by day, its marks, the next episode, and the summary line', () => {
  const start = new Date(2026, 10, 30);
  const at = (day, hh, mm) => new Date(2026, 10, 30 + day, hh, mm).getTime() / 1000;
  const now = at(2, 18, 16);
  const entries = [
    show(170001, at(2, 20, 30), 6, { auto: true }),
    show(170777, at(1, 22, 0), 10, { auto: true, grabbed: true }),
    show(170105, at(2, 15, 0), 1),
    show(170106, at(2, 17, 30), 1, { media: { format: 'SPECIAL' } }),
    show(170109, at(3, 22, 30), 7),
    show(170200, at(7, 1, 0), 3),            // next Monday: not this week
  ];
  const lib = new Map([[170001, 's3']]);
  const follow = { current: new Set([170001, 170109]), planning: new Set([170777]) };
  const week = h.airingWeek(entries, start, now, lib, follow);
  // (Arrays made in the page's context are spread into this one's to compare.)
  assert.deepEqual([...week.days.map(d => d.entries.length)], [0, 1, 3, 1, 0, 0, 0]);
  assert.deepEqual([...week.days[2].entries.map(e => e.media.id)], [170105, 170106, 170001], 'in airing order');
  assert.equal(week.next.media.id, 170001);
  assert.equal(week.days[2].entries[2].next, true);
  assert.deepEqual([...week.days[2].entries.map(e => e.aired)], [true, true, false]);
  assert.deepEqual(JSON.parse(JSON.stringify(week.days[2].entries[2].tags)), ['lib', 'fol', 'auto']);
  assert.deepEqual(JSON.parse(JSON.stringify(week.days[1].entries[0].tags)), ['fol', 'auto', 'got']);
  assert.deepEqual(JSON.parse(JSON.stringify(week.days[2].entries[0].tags)), ['new']);
  assert.equal(week.count, 5);
  assert.equal(week.following, 3);
  assert.equal(week.library, 1);
  const line = h.airingSummary(week, start, now, true);
  assert.equal(line, 'Week 49 // 5 episodes · 3 you follow · 1 in your library · next in <span class="airing-soon" data-next-in>2h 14m</span>');
  assert.equal(h.airingSummary(week, start, now, false), 'Week 49 // 5 episodes · 1 in your library · next in <span class="airing-soon" data-next-in>2h 14m</span>');
  // After the week's last episode: no "next".
  const later = h.airingWeek(entries, start, at(6, 23, 0), lib, follow);
  assert.equal(later.next, null);
  assert.doesNotMatch(h.airingSummary(later, start, at(6, 23, 0), true), /next in/);
});

test('airing.js: a row is a link to the show in the library, else a button; names are escaped', () => {
  const start = new Date(2026, 10, 30);
  const at = new Date(2026, 11, 2, 20, 30).getTime() / 1000;
  const lib = new Map([[170001, 's3']]);
  const [inLib, other] = h.airingWeek([show(170001, at, 6), show(5, at + 60, 2, { media: { romaji: '<img src=x onerror=alert(1)>', cover: '/airing/cover/medium/bx5.jpg', color: '#ff0000' } })],
    start, at - 3600, lib, { current: new Set(), planning: new Set() }).days[2].entries;
  const a = h.airingRow(inLib, 0, lib, at - 3600);
  assert.match(a, /^<li><a class="airing-row state is-next" href="#\/item\/s3" data-at="\d+"/);
  assert.match(a, /<span class="airing-in" data-in="\d+">in 1h 0m<\/span>/);
  const b = h.airingRow(other, 1, lib, at - 3600);
  assert.match(b, /^<li><button class="airing-row state" type="button" data-entry="1"/);
  assert.match(b, /data-cover="\/airing\/cover\/medium\/bx5\.jpg" style="background-color:#ff0000"/);
  assert.doesNotMatch(b, /<img/);
  assert.match(b, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('airing.js: auto-download\'s search words, what it waits for, and the System page\'s line', () => {
  assert.equal(h.autograbWords({ groups: ['SubsPlease'], query: 'Sousou no Frieren', resolution: '1080p' }), 'SubsPlease Sousou no Frieren 1080p');
  assert.equal(h.autograbWords({ groups: ['A', 'B'], query: 'Show', resolution: '' }), 'Show');
  const now = 1800000000;
  assert.deepEqual([...h.autograbWaiting({ rule: { on: false } }, now)], ['Off: nothing is looked for.']);
  assert.deepEqual([...h.autograbWaiting({ rule: null }, now)], []);
  const waiting = [...h.autograbWaiting({ rule: { on: true }, waiting: [{ episode: 4 }, { episode: 5 }], next: now - 5, missed: [2] }, now)];
  assert.equal(waiting[0], 'Looking for episode 4, 5 on Nyaa: searching at the next run (every 10 minutes).');
  assert.match(waiting[1], /^Gave up on episode 2: not on Nyaa a day after airing\./);
  assert.match(h.autograbWaiting({ rule: { on: true }, waiting: [1, 2, 3, 4].map(episode => ({ episode })), next: now }, now)[0], /episode 1–4/);
  assert.match(h.autograbWaiting({ rule: { on: true }, waiting: [], media: { next: { episode: 6, at: now + 3 * 3600 } } }, now)[0],
    /^Waiting for episode 6, which airs .* \(in 3h 0m\)\.$/);
  assert.match(h.autograbWaiting({ rule: { on: true }, waiting: [], media: { status: 'FINISHED', next: null } }, now)[0], /finished airing/);
  assert.equal(h.autograbLine([{ on: true }, { on: false }], null), 'Auto-download: 1 show on · it hasn\'t run yet.');
  assert.match(h.autograbLine([], { at: Math.floor(Date.now() / 1000) - 300, ok: false, text: 'Searched 1 show, grabbed 0 episodes.',
    errors: ['Frieren: too many searches just now.', 'x'] }), /^Auto-download: no show on · last ran .*: Searched 1 show, grabbed 0 episodes\. Frieren: too many searches just now\. \(and 1 more\)$/);
});
