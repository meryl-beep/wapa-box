// ddns.sh against a stand-in for Cloudflare's API: the name's A record follows the home's public
// address (changed: PATCH of the address alone; missing: POST, DNS-only), no other record is
// touched, the same address isn't asked about twice in a day, an error is reported and exits
// non-zero, and the token never shows in the output or on a command line.
// Run with: node --test tests/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const root = path.join(__dirname, '..');
const SCRIPT = path.join(root, 'ddns.sh');
const which = t => (process.env.PATH || '').split(':').map(d => path.join(d, t)).find(f => fs.existsSync(f));
const shellOk = process.platform === 'linux' && fs.existsSync('/bin/bash') && ['jq', 'curl'].every(which);

const TOKEN = 'cf-secret-Token_0123456789abcdefXYZ';
const ZONE = 'example.com';
const NAME = 'wapa.example.com';
const ZONE_ID = 'a1'.repeat(16);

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

// A stand-in for Cloudflare's API v4. st.records are the zone's DNS records; calls records every
// request, with its Authorization header. st.fail = {code, message} makes record writes fail.
async function fakeCloudflare() {
  const st = { records: [], fail: null, zones: [{ id: ZONE_ID, name: ZONE }] };
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      const p = u.pathname.replace(/^\/client\/v4/, '');
      const q = Object.fromEntries(u.searchParams);
      const data = body ? JSON.parse(body) : null;
      calls.push({ method: req.method, path: p, query: q, body: data, auth: req.headers.authorization });
      const send = (code, d) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(d)); };
      const ok = result => send(200, { success: true, errors: [], messages: [], result });
      const no = (code, message) => send(code, { success: false, errors: [{ code: 1000, message }], messages: [], result: null });
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return no(403, 'Invalid access token');
      const records = `/zones/${ZONE_ID}/dns_records`;
      if (req.method === 'GET' && p === '/zones') return ok(st.zones.filter(z => z.name === q.name));
      if (req.method === 'GET' && p === records) {
        return ok(st.records.filter(r => (!q.type || r.type === q.type) && (!q.name || r.name === q.name)));
      }
      if (req.method !== 'GET' && st.fail) return no(st.fail.code, st.fail.message);
      if (req.method === 'POST' && p === records) {
        const rec = { id: `new${st.records.length}`.padEnd(32, '0'), ...data };
        st.records.push(rec);
        return ok(rec);
      }
      if (req.method === 'PATCH' && p.startsWith(`${records}/`)) {
        const rec = st.records.find(r => r.id === p.slice(records.length + 1));
        if (!rec) return no(404, 'Record does not exist');
        Object.assign(rec, data);
        return ok(rec);
      }
      no(404, `No route ${req.method} ${p}`);
    });
  });
  const port = await listen(server);
  return { st, calls, server, url: `http://127.0.0.1:${port}/client/v4` };
}

const record = (id, name, content, o) => ({ id: id.repeat(16), type: 'A', name, content, ttl: 120, proxied: false, ...o });

// One sandbox: the settings, the token's file, a state folder, the stand-in, and a curl that
// writes down its command line (what the process list would show) before running the real one.
async function world({ conf = `HTTPS=on\nDDNS=on\nHTTPS_NAME=${NAME}\nHTTPS_DOMAIN=${ZONE}\n`, ini = true } = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-ddns-'));
  const state = path.join(d, 'state');
  const bin = path.join(d, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/bash\nprintf '%s\\n' "$*" >> "${d}/curl.log"\nexec "${which('curl')}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(d, 'wapa-box.conf'), conf);
  if (ini) fs.writeFileSync(path.join(d, 'cloudflare.ini'), `# Cloudflare API token used by Certbot\ndns_cloudflare_api_token = ${TOKEN}\n`, { mode: 0o600 });
  const cf = await fakeCloudflare();
  const env = {
    ...process.env, PATH: `${bin}:${process.env.PATH}`, WAPA_STATE: state, WAPA_CONF: path.join(d, 'wapa-box.conf'),
    WAPA_CF_INI: path.join(d, 'cloudflare.ini'), WAPA_CF_API: cf.url, WAPA_DDNS_IP: '203.0.113.7',
  };
  const reportFile = path.join(state, 'ddns.json');
  return {
    d, cf, env, reportFile,
    async run(extra = {}) {
      const res = await run([SCRIPT], { ...env, ...extra });
      let report = null;
      try { report = JSON.parse(fs.readFileSync(reportFile, 'utf8')); } catch {}
      return { ...res, report };
    },
    curlLog() { try { return fs.readFileSync(path.join(d, 'curl.log'), 'utf8'); } catch { return ''; } },
    close() { cf.server.close(); },
  };
}

function ddnsTest(name, opts, fn) {
  test(`ddns.sh: ${name}`, { skip: !shellOk }, async () => {
    const w = await world(opts);
    try { await fn(w); } finally { w.close(); }
  });
}

const writes = w => w.cf.calls.filter(c => c.method !== 'GET');

ddnsTest('the record already has the home address: nothing is changed', {}, async w => {
  w.cf.st.records = [record('b2', NAME, '203.0.113.7'), record('c3', 'other.example.com', '198.51.100.1')];
  const r = await w.run();
  assert.equal(r.code, 0, r.out);
  assert.equal(writes(w).length, 0, 'no write');
  assert.equal(r.report.result, 'unchanged');
  assert.equal(r.report.ip, '203.0.113.7');
  assert.equal(r.report.name, NAME);
  assert.ok(!Number.isNaN(Date.parse(r.report.checked)));
  assert.equal(r.out, '', 'nothing in the journal when nothing changed');
  // It asked for the zone by name, then for this name's A records only.
  assert.deepEqual(w.cf.calls.map(c => [c.method, c.path, c.query]), [
    ['GET', '/zones', { name: ZONE }],
    ['GET', `/zones/${ZONE_ID}/dns_records`, { type: 'A', name: NAME }],
  ]);
});

ddnsTest('the home address changed: the record gets it, and nothing else changes', {}, async w => {
  w.cf.st.records = [record('c3', 'other.example.com', '198.51.100.1'), record('b2', NAME, '198.51.100.20')];
  const r = await w.run();
  assert.equal(r.code, 0, r.out);
  const sent = writes(w);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, 'PATCH');
  assert.equal(sent[0].path, `/zones/${ZONE_ID}/dns_records/${'b2'.repeat(16)}`);
  assert.deepEqual(sent[0].body, { content: '203.0.113.7' }, 'the address alone: proxied and ttl stay as they are');
  assert.deepEqual(w.cf.st.records[1], record('b2', NAME, '203.0.113.7'));
  assert.deepEqual(w.cf.st.records[0], record('c3', 'other.example.com', '198.51.100.1'), 'the other record is untouched');
  assert.equal(r.report.result, 'updated');
  assert.equal(r.report.ip, '203.0.113.7');
  assert.match(r.report.message, /198\.51\.100\.20 to 203\.0\.113\.7/);
  assert.equal(r.out.trim().split('\n').length, 1, 'one line for the change');
  assert.match(r.out, /wapa\.example\.com: 198\.51\.100\.20 -> 203\.0\.113\.7/);
});

ddnsTest('no record yet: one is made, DNS-only, ttl 300', {}, async w => {
  w.cf.st.records = [record('c3', 'other.example.com', '198.51.100.1')];
  const r = await w.run();
  assert.equal(r.code, 0, r.out);
  const sent = writes(w);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, 'POST');
  assert.equal(sent[0].path, `/zones/${ZONE_ID}/dns_records`);
  assert.deepEqual(sent[0].body, { type: 'A', name: NAME, content: '203.0.113.7', ttl: 300, proxied: false });
  assert.equal(r.report.result, 'updated');
  assert.equal(w.cf.st.records.length, 2);
});

ddnsTest('Cloudflare refuses: failed, with its words, and a non-zero exit; the next run tries again', {}, async w => {
  w.cf.st.records = [record('b2', NAME, '198.51.100.20')];
  w.cf.st.fail = { code: 403, message: 'Authentication error' };
  let r = await w.run();
  assert.notEqual(r.code, 0);
  assert.equal(r.report.result, 'failed');
  assert.match(r.report.message, /Cloudflare said no to PATCH .*HTTP 403: Authentication error/);
  assert.match(r.out, /Failed: Cloudflare said no/);
  assert.equal(w.cf.st.records[0].content, '198.51.100.20');
  w.cf.st.fail = null;
  r = await w.run();
  assert.equal(r.code, 0, r.out);
  assert.equal(r.report.result, 'updated');
  assert.equal(w.cf.st.records[0].content, '203.0.113.7');
});

ddnsTest('a zone the token can not see, or Cloudflare not answering, is a failure too', {}, async w => {
  w.cf.st.zones = [];
  let r = await w.run();
  assert.notEqual(r.code, 0);
  assert.equal(r.report.result, 'failed');
  assert.match(r.report.message, /no zone example\.com/);
  assert.equal(writes(w).length, 0);
  r = await w.run({ WAPA_CF_API: 'http://127.0.0.1:9/client/v4' });
  assert.notEqual(r.code, 0);
  assert.match(r.report.message, /Cloudflare didn't answer/);
});

ddnsTest('the token is sent to Cloudflare, and never shows in the output or on a command line', {}, async w => {
  w.cf.st.records = [record('b2', NAME, '198.51.100.20')];
  let r = await w.run();
  assert.equal(r.code, 0, r.out);
  assert.ok(w.cf.calls.length >= 3);
  for (const c of w.cf.calls) assert.equal(c.auth, `Bearer ${TOKEN}`, `${c.method} ${c.path} carried the token`);
  assert.ok(!r.out.includes(TOKEN), 'not in the output');
  assert.ok(w.curlLog().length > 0, 'curl ran through the stand-in that logs its arguments');
  assert.ok(!w.curlLog().includes(TOKEN), "not in curl's arguments, which the process list shows");
  assert.ok(!fs.readFileSync(w.reportFile, 'utf8').includes(TOKEN), 'not in the report');
  // A failure doesn't spill it either.
  w.cf.st.fail = { code: 500, message: 'Internal error' };
  r = await w.run({ WAPA_DDNS_IP: '203.0.113.8' });
  assert.notEqual(r.code, 0);
  assert.ok(!r.out.includes(TOKEN) && !w.curlLog().includes(TOKEN) && !fs.readFileSync(w.reportFile, 'utf8').includes(TOKEN));
});

ddnsTest('the same address is not asked about again until 24 hours have passed', {}, async w => {
  w.cf.st.records = [record('b2', NAME, '203.0.113.7')];
  let r = await w.run();
  assert.equal(r.code, 0, r.out);
  const asked = w.cf.calls.length;
  const first = fs.readFileSync(w.reportFile, 'utf8');
  r = await w.run();
  assert.equal(r.code, 0, r.out);
  assert.equal(w.cf.calls.length, asked, 'Cloudflare was left alone');
  assert.equal(fs.readFileSync(w.reportFile, 'utf8'), first, 'and so was the report');
  // A new address is looked at straight away.
  r = await w.run({ WAPA_DDNS_IP: '203.0.113.99' });
  assert.equal(r.report.result, 'updated');
  assert.equal(w.cf.st.records[0].content, '203.0.113.99');
  // A day later the same address is checked again (the record may have been changed by hand).
  const old = { ...r.report, checked: new Date(Date.now() - 25 * 3600 * 1000).toISOString() };
  fs.writeFileSync(w.reportFile, JSON.stringify(old));
  w.cf.st.records[0].content = '192.0.2.1';
  r = await w.run({ WAPA_DDNS_IP: '203.0.113.99' });
  assert.equal(r.report.result, 'updated');
  assert.equal(w.cf.st.records[0].content, '203.0.113.99');
});

ddnsTest('two A records for the name: nothing is changed', {}, async w => {
  w.cf.st.records = [record('b2', NAME, '198.51.100.20'), record('d4', NAME, '198.51.100.21')];
  const r = await w.run();
  assert.notEqual(r.code, 0);
  assert.equal(r.report.result, 'failed');
  assert.match(r.report.message, /has 2 A records/);
  assert.equal(writes(w).length, 0);
});

ddnsTest('the public address comes from the first service that answers with an IPv4 address', {}, async w => {
  w.cf.st.records = [record('b2', NAME, '198.51.100.20')];
  // Two stand-in "what's my address" services: the first answers with a web page, the second
  // with an address and a newline, as the real ones do.
  const junk = http.createServer((req, res) => res.end('<html>busy</html>'));
  const good = http.createServer((req, res) => res.end('203.0.113.50\n'));
  const urls = `http://127.0.0.1:${await listen(junk)}/ http://127.0.0.1:${await listen(good)}/`;
  try {
    const env = { WAPA_DDNS_IP: '', WAPA_DDNS_IP_URLS: urls };
    let r = await w.run(env);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.report.ip, '203.0.113.50');
    assert.equal(w.cf.st.records[0].content, '203.0.113.50');
    // No service gives an address: failed, and Cloudflare isn't asked anything.
    const asked = w.cf.calls.length;
    r = await w.run({ WAPA_DDNS_IP: '', WAPA_DDNS_IP_URLS: `http://127.0.0.1:${junk.address().port}/` });
    assert.notEqual(r.code, 0);
    assert.equal(r.report.result, 'failed');
    assert.match(r.report.message, /public IPv4 address/);
    assert.equal(w.cf.calls.length, asked);
    r = await w.run({ WAPA_DDNS_IP: '300.1.2.3' });
    assert.notEqual(r.code, 0, 'an address that is not one is refused');
  } finally { junk.close(); good.close(); }
});

for (const [what, opts, said] of [
  ['DDNS off', { conf: `HTTPS=on\nDDNS=off\nHTTPS_NAME=${NAME}\nHTTPS_DOMAIN=${ZONE}\n` }, /sudo DDNS=on \.\/install\.sh/],
  ['HTTPS off', { conf: `HTTPS=off\nDDNS=on\nHTTPS_NAME=${NAME}\nHTTPS_DOMAIN=${ZONE}\n` }, /HTTPS is off/],
  ['no Cloudflare token', { ini: false }, /no Cloudflare token/],
]) {
  ddnsTest(`${what}: it does nothing and says so`, opts, async w => {
    w.cf.st.records = [record('b2', NAME, '198.51.100.20')];
    const r = await w.run();
    assert.equal(r.code, 0, r.out);
    assert.equal(r.report.result, 'off');
    assert.match(r.report.message, said);
    assert.equal(w.cf.calls.length, 0, 'Cloudflare is not asked');
  });
}

test('install.sh installs ddns.sh with its timer, saves DDNS, and removes it all on uninstall', () => {
  const src = fs.readFileSync(path.join(root, 'install.sh'), 'utf8');
  assert.match(src, /install -D -m 755 -- "\$SRC\/ddns\.sh" \/usr\/lib\/wapa-box\/ddns/);
  assert.match(src, /^DDNS=\$DDNS$/m, 'saved in /etc/wapa-box.conf');
  assert.match(src, /\$\{DDNS\+"DDNS=\$DDNS"\}/, 'passed through sudo');
  assert.match(src, /\[\[ \$DDNS == on && \$HTTPS == on && -e \$CF_INI \]\]; then\r?\n\s+services\+=\(wapa-box-ddns\.timer\)/);
  assert.match(src, /wapa-box-ddns\.timer <<EOF[^]*?OnCalendar=\*:0\/5\r?\n/, 'every 5 minutes');
  assert.match(src, /systemctl disable --now wapa-box-ddns\.timer[^\n]*\n\s+rm -f -- [^\n]*wapa-box-ddns\.service[^\n]*wapa-box-ddns\.timer[^\n]*\/usr\/lib\/wapa-box\/ddns[^\n]*ddns\.json/);
});

ddnsTest('--set ADDRESS (setup.sh https, DDNS off): the record points at the server at home, nothing remembered',
  { conf: `HTTPS=on\nHTTPS_NAME=${NAME}\nHTTPS_DOMAIN=${ZONE}\n` }, async w => {
    const r = await run([SCRIPT, '--set', '192.168.3.50'], { ...w.env, WAPA_DDNS_IP: '' });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(w.cf.st.records.map(x => [x.name, x.content, x.proxied]), [[NAME, '192.168.3.50', false]]);
    assert.ok(!fs.existsSync(w.reportFile), 'no report: DDNS is off');
    const again = await run([SCRIPT, '--set', '192.168.3.51'], { ...w.env, WAPA_DDNS_IP: '' });
    assert.equal(again.code, 0, again.out);
    assert.equal(w.cf.st.records.length, 1);
    assert.equal(w.cf.st.records[0].content, '192.168.3.51');
    const bad = await run([SCRIPT, '--set', 'not-an-ip'], { ...w.env, WAPA_DDNS_IP: '' });
    assert.notEqual(bad.code, 0);
    assert.match(bad.out, /IPv4/);
  });
