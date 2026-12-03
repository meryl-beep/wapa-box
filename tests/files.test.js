// The server tools' file manager: files.py through system-trigger.sh (paths and their checks,
// every action against folders in a temporary directory, the log, the lock, Jellyfin's rescan),
// and nginx in front of it (the gate, uploads, and downloads through X-Accel-Redirect with Range),
// plus the page's helpers in web/js/files.js.
// Run with: node --test tests/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const { freePort } = require('./port');

const root = path.join(__dirname, '..');
const has = cmd => (process.env.PATH || '').split(':').some(d => fs.existsSync(path.join(d, cmd)));
const ok = process.platform === 'linux' && fs.existsSync('/bin/bash') && has('python3') && has('jq') && has('flock');
const ADMIN = 'a'.repeat(32);
const LIB = 'c'.repeat(32);

function run(cmd, args, env, input) {
  return new Promise(resolve => {
    const p = spawn(cmd, args, { env, cwd: root });
    const out = [];
    let err = '';
    p.stdout.on('data', d => out.push(d));
    p.stderr.on('data', d => { err += d; });
    p.stdin.on('error', () => {});
    p.stdin.end(input);
    p.on('close', code => resolve({ code, out: Buffer.concat(out), err }));
  });
}

// Folders to manage, in a temporary directory: media (a library, Movies in Jellyfin) and
// downloads, with things outside them that must stay out of reach.
async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-files-'));
  fs.chmodSync(dir, 0o755);
  const p = (...a) => path.join(dir, ...a);
  for (const d of ['media/Movies/A Film (2020)', 'media/Shows/Show/Season 1', 'downloads/Pack', 'outside', 'bin', 'log', 'state', 'run']) {
    fs.mkdirSync(p(d), { recursive: true });
  }
  fs.writeFileSync(p('media/Movies/A Film (2020)/film.mkv'), 'film'.repeat(1000));
  for (const n of ['Ep 10.mkv', 'Ep 2.mkv', 'ep 1.mkv']) fs.writeFileSync(p('media/Shows/Show/Season 1', n), n);
  fs.writeFileSync(p('downloads/done.mkv'), 'done');
  fs.writeFileSync(p('downloads/Pack/one.mkv'), 'one');
  fs.writeFileSync(p('outside/secret.txt'), 'secret');
  fs.symlinkSync(p('outside'), p('media/escape'));
  fs.symlinkSync(p('outside/secret.txt'), p('media/escape-file'));
  fs.symlinkSync(p('media/Movies'), p('media/inner'));
  fs.writeFileSync(p('jf.key'), 'f'.repeat(32) + '\n');
  // systemd-run only notes what it would start; the test runs the job itself.
  fs.writeFileSync(p('bin/systemd-run'), `#!/bin/bash\nprintf '%s\\n' "$*" >> "${p('log')}/systemd-run.log"\n`, { mode: 0o755 });
  // Jellyfin: its libraries, and the rescans asked of it.
  const jf = { calls: [] };
  jf.server = http.createServer((req, res) => {
    if (req.headers.authorization !== `MediaBrowser Client="wapa-box", Token="${'f'.repeat(32)}"`) return res.writeHead(401).end();
    if (req.url === '/Library/VirtualFolders') {
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify([{ Name: 'Movies', ItemId: LIB, Locations: [p('media/Movies')] }]));
    }
    jf.calls.push(`${req.method} ${req.url}`);
    res.writeHead(204).end();
  });
  await new Promise(r => jf.server.listen(0, '127.0.0.1', r));
  const rootsList = [{ name: 'Media', path: p('media'), kind: 'library' }, { name: 'Downloads', path: p('downloads'), kind: 'downloads' }];
  const fx = { dir, p, jf, rootsList };
  fx.env = () => ({ ...process.env, PATH: `${p('bin')}:${process.env.PATH}`, WAPA_FILES: path.join(root, 'files.py'), WAPA_STATE: p('state'),
    WAPA_FILES_RUN: p('run'), WAPA_TOOLS_LOG: p('log/admin-tools.log'), WAPA_ADMIN_LOCK: p('admin.lock'), WAPA_LOCK: p('update.lock'),
    WAPA_JF: `http://127.0.0.1:${jf.server.address().port}`, WAPA_JF_KEY: p('jf.key'), WAPA_FILES_ROOTS: JSON.stringify(fx.rootsList) });
  fx.log = () => { try { return fs.readFileSync(p('log/admin-tools.log'), 'utf8'); } catch { return ''; } };
  fx.close = () => { jf.server.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  // One request to system-trigger.sh, as nginx sends it: the admin it names, and the body.
  fx.ask = async (method, target, { body = null, headers = [`X-Wapa-User-Id: ${ADMIN}`, 'X-Wapa-User: boss'] } = {}) => {
    const b = body == null ? Buffer.alloc(0) : Buffer.from(body);
    const head = [`${method} ${target} HTTP/1.0`, 'Host: x', ...headers, ...(b.length ? [`Content-Length: ${b.length}`] : []), '', ''].join('\r\n');
    const r = await run('bash', [path.join(root, 'system-trigger.sh')], fx.env(), Buffer.concat([Buffer.from(head), b]));
    const at = r.out.indexOf('\r\n\r\n');
    const lines = r.out.subarray(0, at).toString().split('\r\n');
    const hdr = Object.fromEntries(lines.slice(1).map(l => [l.split(':')[0].toLowerCase(), l.slice(l.indexOf(':') + 1).trim()]));
    const text = r.out.subarray(at + 4).toString();
    return { status: Number(lines[0].split(' ')[1]), headers: hdr, body: text ? JSON.parse(text) : null, err: r.err };
  };
  fx.job = id => run('python3', ['-I', path.join(root, 'files.py'), 'job', id], fx.env());
  const roots = (await fx.ask('GET', '/tools/files/roots')).body.roots;
  fx.id = Object.fromEntries(roots.map(r => [r.name, r.id]));
  fx.q = o => new URLSearchParams(o).toString();
  return fx;
}

test('files: for a named admin only, the roots, and a folder listed folders first, in order, in pages', { skip: !ok }, async () => {
  const fx = await fixture();
  try {
    assert.equal((await fx.ask('GET', '/tools/files/roots', { headers: [] })).status, 403, 'nobody named');
    assert.equal((await fx.ask('GET', '/tools/files/roots', { headers: ['X-Wapa-User-Id: nope'] })).status, 403);
    const roots = (await fx.ask('GET', '/tools/files/roots')).body.roots;
    assert.deepEqual(roots.map(r => [r.name, r.kind, r.path]), [['Media', 'library', fx.p('media')], ['Downloads', 'downloads', fx.p('downloads')]]);
    assert.ok(roots.every(r => /^[0-9a-f]{12}$/.test(r.id)));
    let r = await fx.ask('GET', `/tools/files/list?${fx.q({ root: fx.id.Media, path: '' })}`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.entries.map(e => [e.name, e.type]), [['escape', 'link'], ['inner', 'link'], ['Movies', 'dir'], ['Shows', 'dir'], ['escape-file', 'link']]);
    r = await fx.ask('GET', `/tools/files/list?${fx.q({ root: fx.id.Media, path: 'Shows/Show/Season 1' })}`);
    assert.deepEqual(r.body.entries.map(e => e.name), ['ep 1.mkv', 'Ep 2.mkv', 'Ep 10.mkv'], 'numbers in order, any case');
    assert.deepEqual(r.body.entries.map(e => e.size), [8, 8, 9]);
    assert.ok(r.body.entries.every(e => e.type === 'file' && e.modified > 1.6e9));
    assert.ok(r.body.free > 0 && r.body.size > 0);
    r = await fx.ask('GET', `/tools/files/list?${fx.q({ root: fx.id.Media, path: 'Shows/Show/Season 1', offset: 1, limit: 1 })}`);
    assert.deepEqual([r.body.total, r.body.offset, r.body.entries.map(e => e.name)], [3, 1, ['Ep 2.mkv']], 'a page');
    r = await fx.ask('GET', `/tools/files/list?${fx.q({ root: fx.id.Media, path: 'inner' })}`);
    assert.deepEqual(r.body.entries.map(e => e.name), ['A Film (2020)'], 'a link that stays inside is followed');
    for (const bad of ['GET /tools/files/shell', 'POST /tools/files/list', 'GET /tools/files/delete', 'GET /tools/files/../pkg/installed']) {
      const [m, t] = bad.split(' ');
      assert.equal((await fx.ask(m, t)).status, 404, bad);
    }
    assert.equal(fx.log(), '', 'looking changes nothing and is not logged');
  } finally { fx.close(); }
});

test('files: no way out of the roots: .., odd parts, control characters, symlinks that lead out', { skip: !ok }, async () => {
  const fx = await fixture();
  try {
    const M = fx.id.Media;
    const list = p => fx.ask('GET', `/tools/files/list?${fx.q({ root: M, path: p })}`);
    for (const p of ['..', '../outside', 'Movies/../..', 'Movies/..', 'Movies//A Film (2020)', '/etc', '.', './Movies', 'Movies/', 'Mo\u0000vies', 'x\ny', 'a\u001bb']) {
      assert.equal((await list(p)).status, 400, JSON.stringify(p));
    }
    assert.equal((await list('escape')).status, 403, 'a symlink out');
    assert.equal((await fx.ask('GET', `/tools/files/list?root=${M}&path=%2e%2e`)).status, 400, '.. spelled with %-codes');
    assert.equal((await fx.ask('GET', `/tools/files/list?root=${M}&path=a&path=b`)).status, 400, 'a part twice');
    assert.equal((await fx.ask('GET', `/tools/files/list?root=${M}&path=%ff`)).status, 400, 'not UTF-8');
    assert.equal((await fx.ask('GET', '/tools/files/list?root=../../etc&path=')).status, 400, 'a root is an id');
    assert.equal((await fx.ask('GET', '/tools/files/list?root=0123456789ab&path=')).status, 404, 'an unknown root');
    const post = (action, o) => fx.ask('POST', `/tools/files/${action}?${fx.q({ root: M, ...o })}`);
    assert.equal((await post('ticket', { path: 'escape-file' })).status, 403, 'no download through a link out');
    assert.equal((await post('ticket', { path: 'escape/secret.txt' })).status, 403);
    assert.equal((await post('mkdir', { path: 'escape', name: 'planted' })).status, 403);
    assert.equal((await post('rename', { path: 'escape/secret.txt', name: 'gone.txt' })).status, 403);
    assert.equal((await post('delete', { path: 'escape/secret.txt' })).status, 403);
    assert.equal((await post('move', { path: 'Movies/A Film (2020)', to: 'escape' })).status, 403);
    assert.equal((await post('move', { path: 'escape/secret.txt', to: 'Movies' })).status, 403);
    assert.equal((await fx.ask('POST', `/tools/files/upload?${fx.q({ root: M, path: 'escape', name: 'x', id: 'ab'.repeat(8), offset: 0, size: 1 })}`, { body: 'x' })).status, 403);
    assert.equal((await post('delete', { path: '' })).status, 400, 'not the root itself');
    assert.equal((await post('empty-trash', { path: 'Movies' })).status, 400, 'only a trash folder is emptied');
    for (const name of ['', ' ', '.', '..', 'a/b', '../x', 'x\u0007', 'x\ny', '.wapa-trash', '.wapa-upload-1', 'n'.repeat(256), 'é'.repeat(128)]) {
      assert.equal((await post('mkdir', { path: 'Movies', name })).status, 400, JSON.stringify(name));
      assert.equal((await post('rename', { path: 'Movies/A Film (2020)', name })).status, 400, JSON.stringify(name));
    }
    assert.deepEqual(fs.readdirSync(fx.p('outside')), ['secret.txt'], 'nothing changed outside');
    assert.deepEqual(fs.readdirSync(fx.p('media/Movies')), ['A Film (2020)']);
    // Names a shell would choke on are just names here.
    const odd = `-rf $(id) \`id\` ;rm -rf ~ 'q' "dq" & | > ünï 日本 \\ *?[]`;
    assert.equal((await post('mkdir', { path: 'Movies', name: odd })).status, 200);
    assert.ok(fs.statSync(fx.p('media/Movies', odd)).isDirectory());
    assert.equal((await post('rename', { path: `Movies/${odd}`, name: '-n' })).status, 200);
    assert.ok(fs.existsSync(fx.p('media/Movies/-n')));
    // A symlink is changed itself, never what it points to.
    assert.equal((await post('rename', { path: 'escape', name: 'escape2' })).status, 200);
    assert.equal(fs.readlinkSync(fx.p('media/escape2')), fx.p('outside'));
    assert.equal((await post('delete', { path: 'escape2' })).status, 200);
    assert.ok(fs.lstatSync(fx.p('media/.wapa-trash/escape2')).isSymbolicLink());
    assert.deepEqual(fs.readdirSync(fx.p('outside')), ['secret.txt'], 'what it pointed to stays');
  } finally { fx.close(); }
});

test('files: new folder, rename, move, trash, and the log; Jellyfin rescans the library touched', { skip: !ok }, async () => {
  const fx = await fixture();
  try {
    const { Media: M, Downloads: D } = fx.id;
    const post = (action, o) => fx.ask('POST', `/tools/files/${action}?${fx.q(o)}`);
    // setgid folders hand their group on, as install.sh sets the media folders up.
    fs.chmodSync(fx.p('media/Movies'), 0o2775);
    let r = await post('mkdir', { root: M, path: 'Movies', name: 'New One' });
    assert.equal(r.status, 200);
    let st = fs.statSync(fx.p('media/Movies/New One'));
    const parent = fs.statSync(fx.p('media/Movies'));
    assert.equal(st.mode & 0o7777, 0o2775, 'group writable, setgid like its folder');
    assert.deepEqual([st.uid, st.gid], [parent.uid, parent.gid], "the folder's owner and group");
    assert.equal((await post('mkdir', { root: M, path: 'Movies', name: 'New One' })).status, 409, 'there already');
    r = await post('rename', { root: M, path: 'Movies/New One', name: 'Renamed' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.rescan, ['Movies']);
    assert.ok(fs.existsSync(fx.p('media/Movies/Renamed')));
    assert.equal((await post('rename', { root: M, path: 'Movies/Renamed', name: 'A Film (2020)' })).status, 409, 'never over another');
    // Downloads into the library (the same drive here): a rename, at once.
    r = await post('move', { root: D, path: 'done.mkv', toRoot: M, to: 'Movies/Renamed' });
    assert.equal(r.status, 200);
    assert.ok(fs.existsSync(fx.p('media/Movies/Renamed/done.mkv')) && !fs.existsSync(fx.p('downloads/done.mkv')));
    assert.equal((await post('move', { root: M, path: 'Movies', to: 'Movies/Renamed' })).status, 400, 'not into itself');
    assert.equal((await post('move', { root: M, path: 'Movies', to: 'Movies' })).status, 400);
    fs.writeFileSync(fx.p('downloads/done.mkv'), 'again');
    assert.equal((await post('move', { root: D, path: 'done.mkv', toRoot: M, to: 'Movies/Renamed' })).status, 409, 'never over another');
    // Delete: to the trash, by the same name or a free one; Jellyfin is asked again.
    const calls = fx.jf.calls.length;
    r = await post('delete', { root: M, path: 'Movies/Renamed/done.mkv' });
    assert.equal(r.status, 200);
    assert.equal(r.body.trash, '.wapa-trash');
    assert.ok(fs.existsSync(fx.p('media/.wapa-trash/done.mkv')));
    assert.ok(fs.existsSync(fx.p('media/.wapa-trash/.ignore')), 'Jellyfin leaves the trash out');
    fs.writeFileSync(fx.p('media/Movies/Renamed/done.mkv'), 'two');
    await post('delete', { root: M, path: 'Movies/Renamed/done.mkv' });
    assert.ok(fs.existsSync(fx.p('media/.wapa-trash/done (2).mkv')));
    assert.ok(fx.jf.calls.length > calls);
    assert.ok(fx.jf.calls.every(c => c === `POST /Items/${LIB}/Refresh?Recursive=true&MetadataRefreshMode=Default&ImageRefreshMode=Default&ReplaceAllMetadata=false&ReplaceAllImages=false`), fx.jf.calls[0]);
    const before = fx.jf.calls.length;
    await post('mkdir', { root: D, path: '', name: 'Sorted' });
    await post('rename', { root: D, path: 'Sorted', name: 'Sorted 2' });
    assert.equal(fx.jf.calls.length, before, 'the downloads are no library: no rescan');
    r = await fx.ask('GET', `/tools/files/list?${fx.q({ root: M, path: '' })}`);
    assert.equal(r.body.entries[0].type, 'trash', 'the trash shows first');
    r = await fx.ask('GET', `/tools/files/list?${fx.q({ root: M, path: '.wapa-trash' })}`);
    assert.deepEqual([r.body.inTrash, r.body.trashFolder, r.body.entries.map(e => e.name)], [true, true, ['done (2).mkv', 'done.mkv']]);
    assert.equal((await post('delete', { root: M, path: '.wapa-trash' })).status, 400, 'the trash folder itself stays');
    assert.equal((await post('rename', { root: M, path: '.wapa-trash', name: 'x' })).status, 400);
    // The log: who, what, and how it went.
    const log = fx.log().trim().split('\n').map(l => l.split('\t'));
    assert.ok(log.every(l => l.length === 6 && l[1] === 'boss' && l[2] === ADMIN && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/.test(l[0])), JSON.stringify(log[0]));
    assert.deepEqual(log.map(l => l[3]), ['new folder', 'rename', 'move', 'delete', 'delete', 'new folder', 'rename']);
    assert.deepEqual(log[2].slice(4), ['Downloads/done.mkv -> Media/Movies/Renamed', 'ok (rescanning Movies)']);
    assert.deepEqual(log[3].slice(4), ['Media/Movies/Renamed/done.mkv', 'ok: in Media/.wapa-trash (rescanning Movies)']);
    // The trash: delete for good, and empty it, in the background, one at a time.
    r = await post('delete', { root: M, path: '.wapa-trash/done.mkv' });
    assert.equal(r.status, 202);
    assert.match(fs.readFileSync(fx.p('log/systemd-run.log'), 'utf8'), new RegExp(`--unit=wapa-box-admin-job .* -- \\S*python\\S* -I \\S+files\\.py job ${r.body.id}$`, 'm'));
    assert.equal(JSON.parse(fs.readFileSync(fx.p('state/admin-job.json'), 'utf8')).state, 'queued');
    assert.equal((await post('empty-trash', { root: M })).status, 409, 'one at a time');
    assert.equal((await fx.job(r.body.id)).code, 0);
    assert.ok(!fs.existsSync(fx.p('media/.wapa-trash/done.mkv')) && fs.existsSync(fx.p('media/.wapa-trash/done (2).mkv')));
    let job = JSON.parse(fs.readFileSync(fx.p('state/admin-job.json'), 'utf8'));
    assert.deepEqual([job.state, job.action, job.by, job.detail], ['done', 'delete forever', 'boss', 'Deleted 1 item for good']);
    r = await post('empty-trash', { root: M });
    assert.equal(r.status, 202);
    assert.equal((await fx.job(r.body.id)).code, 0);
    assert.deepEqual(fs.readdirSync(fx.p('media/.wapa-trash')), ['.ignore']);
    assert.match(fs.readFileSync(fx.p('state/admin-job.log'), 'utf8'), /Deleting .*escape2|Deleting .*done \(2\)\.mkv/);
    assert.deepEqual((await post('empty-trash', { root: M })).body, { done: true, empty: true });
    assert.deepEqual(fs.readdirSync(fx.p('outside')), ['secret.txt']);
    // While another server tool action runs (it holds the lock), changes wait, then give up.
    const holder = spawn('flock', [fx.p('admin.lock'), 'sleep', '6']);
    await new Promise(ok => setTimeout(ok, 300));
    try {
      r = await post('mkdir', { root: M, path: '', name: 'Later' });
      assert.equal(r.status, 409);
      assert.equal(r.body.busy, true);
      assert.ok(!fs.existsSync(fx.p('media/Later')));
    } finally { holder.kill(); }
  } finally { fx.close(); }
});

// On Arch, /tmp is a tmpfs, so a folder in the home directory is on another drive.
test('files: a move to another drive is a copy in the background, keeping owner, group and permissions', { skip: !ok }, async t => {
  const other = fs.mkdtempSync(path.join(os.homedir(), '.wapa-files-test-'));
  const fx = await fixture();
  try {
    if (fs.statSync(other).dev === fs.statSync(fx.dir).dev) return t.skip('the home folder is on the same drive as the temporary folder');
    fx.rootsList.push({ name: 'Other', path: other, kind: 'library' });
    fx.id.Other = (await fx.ask('GET', '/tools/files/roots')).body.roots.find(r => r.name === 'Other').id;
    fs.chmodSync(fx.p('downloads/Pack/one.mkv'), 0o640);
    const r = await fx.ask('POST', `/tools/files/move?${fx.q({ root: fx.id.Downloads, path: 'Pack', toRoot: fx.id.Other, to: '' })}`);
    assert.equal(r.status, 202, JSON.stringify(r.body));
    assert.ok(fs.existsSync(fx.p('downloads/Pack')), 'not yet');
    const done = await fx.job(r.body.id);
    assert.equal(done.code, 0, done.err);
    assert.equal(fs.readFileSync(path.join(other, 'Pack/one.mkv'), 'utf8'), 'one');
    assert.equal(fs.statSync(path.join(other, 'Pack/one.mkv')).mode & 0o777, 0o640);
    assert.ok(!fs.existsSync(fx.p('downloads/Pack')), 'the original went');
    assert.deepEqual(fs.readdirSync(other), ['Pack'], 'no part copy left behind');
    assert.match(fx.log(), /\tmove\tDownloads\/Pack -> Other\tstarted\n.*\tmove\tDownloads\/Pack -> Other\tok: Moved Pack\n$/);
    assert.match(fs.readFileSync(fx.p('state/admin-job.log'), 'utf8'), /Copying .*one\.mkv/);
  } finally { fx.close(); fs.rmSync(other, { recursive: true, force: true }); }
});

test('files: uploads come in pieces, in order, and land with the folder\'s owner and group', { skip: !ok }, async () => {
  const fx = await fixture();
  try {
    const M = fx.id.Media;
    const id = '0123456789abcdef0123456789abcdef';
    const data = Buffer.from(Array.from({ length: 30000 }, (_, i) => i % 251));
    const up = (offset, piece, o = {}) => fx.ask('POST', `/tools/files/upload?${fx.q({ root: M, path: 'Movies', name: 'ünï clip.mkv', id, offset, size: data.length, ...o })}`, { body: piece });
    let r = await up(0, data.subarray(0, 12000));
    assert.deepEqual([r.status, r.body], [200, { have: 12000 }]);
    const part = fx.p('media/Movies/.wapa-upload-' + id);
    assert.equal(fs.statSync(part).size, 12000);
    assert.equal((await fx.ask('GET', `/tools/files/list?${fx.q({ root: M, path: 'Movies' })}`)).body.entries.length, 1, 'an upload on its way is not listed');
    r = await up(20000, data.subarray(20000));
    assert.deepEqual([r.status, r.body.have], [409, 12000], 'out of order: says where it is');
    r = await up(0, data.subarray(0, 12000));
    assert.deepEqual([r.status, r.body.have], [409, 12000], 'the first piece again: says where it is');
    assert.equal((await up(12000, data.subarray(12000, 25000), { size: 20000 })).status, 400, 'past the end');
    r = await up(12000, data.subarray(12000, 25000));
    assert.deepEqual(r.body, { have: 25000 });
    r = await up(25000, data.subarray(25000));
    assert.equal(r.status, 200);
    assert.equal(r.body.done, true);
    assert.deepEqual(r.body.rescan, ['Movies']);
    const file = fx.p('media/Movies/ünï clip.mkv');
    assert.ok(fs.readFileSync(file).equals(data), 'the same bytes');
    assert.equal(fs.statSync(file).mode & 0o777, 0o664);
    assert.ok(!fs.existsSync(part));
    assert.match(fx.log(), /\tupload\tMedia\/Movies\/ünï clip\.mkv\tok: 30000 bytes \(rescanning Movies\)\n$/);
    // Over something there: refused before anything is written.
    r = await up(0, data.subarray(0, 10));
    assert.equal(r.status, 409);
    assert.ok(!fs.existsSync(part));
    // An empty file, a piece too big, bad names and ids, and a cancelled upload.
    const zero = await fx.ask('POST', `/tools/files/upload?${fx.q({ root: M, path: 'Movies', name: 'empty.txt', id: 'ab'.repeat(8), offset: 0, size: 0 })}`);
    assert.equal(zero.body.done, true);
    assert.equal(fs.statSync(fx.p('media/Movies/empty.txt')).size, 0);
    const big = await fx.ask('POST', `/tools/files/upload?${fx.q({ root: M, path: 'Movies', name: 'big', id: 'cd'.repeat(8), offset: 0, size: 1e8 })}`,
      { headers: [`X-Wapa-User-Id: ${ADMIN}`, 'Content-Length: 8388609'] });
    assert.equal(big.status, 413);
    for (const o of [{ name: '../x' }, { name: '.wapa-trash' }, { id: 'XYZ' }, { id: '12' }, { offset: -1 }, { size: 'many' }]) {
      assert.equal((await up(0, 'x', o)).status, 400, JSON.stringify(o));
    }
    await fx.ask('POST', `/tools/files/upload?${fx.q({ root: M, path: 'Movies', name: 'stop.mkv', id: 'ef'.repeat(8), offset: 0, size: 10 })}`, { body: 'abc' });
    assert.ok(fs.existsSync(fx.p('media/Movies/.wapa-upload-' + 'ef'.repeat(8))));
    assert.equal((await fx.ask('POST', `/tools/files/upload-cancel?${fx.q({ root: M, path: 'Movies', id: 'ef'.repeat(8) })}`)).status, 200);
    assert.ok(!fs.existsSync(fx.p('media/Movies/.wapa-upload-' + 'ef'.repeat(8))));
    assert.ok(!fs.existsSync(fx.p('media/x')) && !fs.existsSync(fx.p('x')));
  } finally { fx.close(); }
});

test('files: a download link is for one file, for a while, and nginx is told where it is', { skip: !ok }, async () => {
  const fx = await fixture();
  try {
    const M = fx.id.Media;
    let r = await fx.ask('POST', `/tools/files/ticket?${fx.q({ root: M, path: 'Movies/A Film (2020)/film.mkv' })}`);
    assert.equal(r.status, 200);
    const m = /^\/status\/files-get\/([0-9a-f]{32})\/film\.mkv$/.exec(r.body.url);
    assert.ok(m, r.body.url);
    assert.match(fx.log(), /\tdownload\tMedia\/Movies\/A Film \(2020\)\/film\.mkv\tok\n$/);
    r = await fx.ask('GET', `/files-get/${m[1]}`, { headers: [] });
    assert.equal(r.status, 200);
    assert.equal(r.headers['x-accel-redirect'], `/_wapa_files/${M}/Movies/A%20Film%20%282020%29/film.mkv`);
    assert.equal(r.headers['content-type'], 'video/x-matroska');
    assert.match(r.headers['content-disposition'], /^attachment; filename="film\.mkv"; filename\*=UTF-8''film\.mkv$/);
    assert.equal(fs.readlinkSync(fx.p('run/roots', M)), fx.p('media'), 'nginx reaches the root through a link of its own');
    assert.equal(fs.statSync(fx.p('run/tickets')).mode & 0o777, 0o700, 'the links are root\'s alone');
    assert.equal((await fx.ask('GET', `/files-get/${'0'.repeat(32)}`, { headers: [] })).status, 404, 'an unknown link');
    assert.equal((await fx.ask('GET', '/files-get/../../etc/passwd', { headers: [] })).status, 404, 'not a link at all');
    const ticket = fx.p('run/tickets', m[1]);
    fs.writeFileSync(ticket, JSON.stringify({ ...JSON.parse(fs.readFileSync(ticket, 'utf8')), until: 1 }));
    assert.equal((await fx.ask('GET', `/files-get/${m[1]}`, { headers: [] })).status, 404, 'too old');
    assert.equal((await fx.ask('POST', `/tools/files/ticket?${fx.q({ root: M, path: 'Movies' })}`)).status, 400, 'files only');
    fs.chmodSync(fx.p('media/Movies/A Film (2020)/film.mkv'), 0o640);
    assert.equal((await fx.ask('POST', `/tools/files/ticket?${fx.q({ root: M, path: 'Movies/A Film (2020)/film.mkv' })}`)).status, 403, 'nginx could not read it');
    // A file renamed or replaced by a link after the link was given is not sent.
    fs.chmodSync(fx.p('media/Movies/A Film (2020)/film.mkv'), 0o644);
    r = await fx.ask('POST', `/tools/files/ticket?${fx.q({ root: M, path: 'Movies/A Film (2020)/film.mkv' })}`);
    fs.renameSync(fx.p('media/Movies/A Film (2020)/film.mkv'), fx.p('outside/film.mkv'));
    fs.symlinkSync(fx.p('outside/film.mkv'), fx.p('media/Movies/A Film (2020)/film.mkv'));
    assert.equal((await fx.ask('GET', `/files-get/${/files-get\/(\w+)/.exec(r.body.url)[1]}`, { headers: [] })).status, 404);
  } finally { fx.close(); }
});

// ---------- nginx in front of it ----------

const NGINX = ['/usr/sbin/nginx', '/usr/bin/nginx'].find(f => fs.existsSync(f));
test('nginx: files only at home, for admins with two-factor; uploads up to 9 MB; downloads with Range', { skip: !NGINX && 'nginx is not installed' }, async () => {
  const seen = [];
  const files = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-files-ngx-'));
  fs.chmodSync(files, 0o755);
  fs.mkdirSync(path.join(files, 'media', 'A Film'), { recursive: true });
  fs.mkdirSync(path.join(files, 'roots'));
  const name = 'ünï film ?#%.mkv';
  fs.writeFileSync(path.join(files, 'media', 'A Film', name), '0123456789'.repeat(100));
  fs.symlinkSync(path.join(files, 'media'), path.join(files, 'roots', 'abcdef012345'));
  const stub = http.createServer((req, res) => {
    const token = /^MediaBrowser .*Token="(\w+)"/.exec(req.headers.authorization || '')?.[1];
    if (req.url === '/auth/admin-tools') {
      if (!token) return res.writeHead(401).end();
      if (token !== 'boss2fa') return res.writeHead(403).end();
      return res.writeHead(204, { 'X-Wapa-User-Id': ADMIN, 'X-Wapa-User': 'boss' }).end();
    }
    let size = 0;
    req.on('data', d => { size += d.length; });
    req.on('end', () => {
      seen.push(`${req.method} ${req.url} ${req.headers['x-wapa-user-id']} ${size}`);
      if (req.url.startsWith('/files-get/')) {
        return res.writeHead(200, { 'X-Accel-Redirect': `/_wapa_files/abcdef012345/A%20Film/${encodeURIComponent(name)}`, 'Content-Type': 'video/x-matroska',
          'Content-Disposition': `attachment; filename="film.mkv"; filename*=UTF-8''${encodeURIComponent(name)}` }).end();
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    });
  });
  await new Promise(r => stub.listen(0, '127.0.0.1', r));
  const port = stub.address().port;
  async function site(home, fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-nginx-'));
    fs.chmodSync(dir, 0o755);
    const listen = await freePort();
    let text = fs.readFileSync(path.join(root, 'nginx.conf'), 'utf8').split('\n').filter(l => !/#@(SEERR|TR) /.test(l)).join('\n')
      .replace(/@PORT@/g, String(listen)).replace(/@ROOT@/g, dir)
      .replaceAll('http://unix:/run/wapa-box-trigger.sock:', `http://127.0.0.1:${port}`)
      .replaceAll('http://unix:/run/wapa-box-auth/auth.sock:', `http://127.0.0.1:${port}`)
      .replaceAll('/run/wapa-box-files/roots/', path.join(files, 'roots') + '/');
    if (!home) text = text.replace('    127.0.0.0/8 1;\n', '');
    fs.writeFileSync(path.join(dir, 'site.conf'), text);
    fs.writeFileSync(path.join(dir, 'index.html'), 'wapa-box');
    const temp = ['client_body', 'proxy', 'fastcgi', 'uwsgi', 'scgi'].map(k => `${k}_temp_path ${path.join(dir, k)};`).join(' ');
    fs.writeFileSync(path.join(dir, 'nginx.conf'), `${process.getuid?.() === 0 ? 'user root root;' : ''}
pid ${dir}/nginx.pid;
error_log ${dir}/error.log;
events { worker_connections 64; }
http { access_log off; types { video/x-matroska mkv; } ${temp} include ${dir}/site.conf; }
`);
    const conf = path.join(dir, 'nginx.conf');
    const t = spawnSync(NGINX, ['-t', '-q', '-c', conf], { encoding: 'utf8' });
    assert.equal(t.status, 0, t.stderr);
    const ngx = spawn(NGINX, ['-c', conf, '-g', 'daemon off;'], { stdio: 'ignore' });
    const ask = (method, p, token, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
      const h = { ...(token ? { Authorization: `MediaBrowser Client="wapa-box", Token="${token}"` } : {}), ...headers };
      if (body) h['Content-Length'] = body.length;
      const req = http.request({ host: '127.0.0.1', port: listen, path: p, method, headers: h }, res => {
        const got = [];
        res.on('data', d => got.push(d));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(got).toString() }));
      });
      req.on('error', reject);
      req.end(body);
    });
    try {
      for (let i = 0; i < 50; i++) {
        if (await ask('GET', '/').then(() => true, () => false)) break;
        await new Promise(r => setTimeout(r, 100));
      }
      await fn(ask);
    } catch (err) {
      err.message += `\nnginx's error log:\n${fs.readFileSync(path.join(dir, 'error.log'), 'utf8')}`;
      throw err;
    } finally {
      ngx.kill('SIGQUIT');
      await new Promise(r => ngx.once('exit', r));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  try {
    await site(true, async ask => {
      for (const p of ['/status/tools/files/list?root=abcdef012345&path=', '/status/tools/files/roots']) {
        assert.equal((await ask('GET', p)).status, 401);
        assert.equal((await ask('GET', p, 'user')).status, 403);
      }
      assert.equal((await ask('POST', '/status/tools/files/upload?root=x', 'user', { body: Buffer.alloc(1000) })).status, 403);
      assert.equal(seen.length, 0, 'nothing reached the socket');
      assert.equal((await ask('GET', '/status/tools/files/list?root=abcdef012345&path=A%20Film', 'boss2fa', { headers: { 'X-Wapa-User-Id': 'f'.repeat(32) } })).status, 200);
      assert.equal((await ask('POST', '/status/tools/files/upload?root=r&id=1', 'boss2fa', { body: Buffer.alloc(8 * 1024 * 1024) })).status, 200);
      assert.equal((await ask('POST', '/status/tools/files/upload?root=r&id=2', 'boss2fa', { body: Buffer.alloc(9 * 1024 * 1024 + 1) })).status, 413, 'a piece too big');
      assert.deepEqual(seen, [`GET /tools/files/list?root=abcdef012345&path=A%20Film ${ADMIN} 0`, `POST /tools/files/upload?root=r&id=1 ${ADMIN} ${8 * 1024 * 1024}`]);
      for (const p of ['/status/tools/files/shell', '/status/tools/files/list/x', '/status/tools/files/', '/_wapa_files/abcdef012345/A%20Film/x']) {
        await ask('GET', p, 'boss2fa');
      }
      assert.equal(seen.length, 2, 'other shapes never reach the socket');
      assert.equal((await ask('GET', `/_wapa_files/abcdef012345/A%20Film/${encodeURIComponent(name)}`, 'boss2fa')).status, 404, 'the files are internal');
      // A download: no sign-in header (it's a link), the file from nginx, in parts when asked.
      const link = `/status/files-get/${'b'.repeat(32)}/${encodeURIComponent(name)}`;
      let r = await ask('GET', link);
      assert.equal(r.status, 200, r.body);
      assert.equal(r.body, '0123456789'.repeat(100));
      assert.equal(r.headers['content-type'], 'video/x-matroska');
      assert.match(r.headers['content-disposition'], /^attachment; filename="film\.mkv"/);
      assert.equal(r.headers['accept-ranges'], 'bytes');
      assert.equal(seen.at(-1), `GET /files-get/${'b'.repeat(32)} undefined 0`, 'the ticket alone reaches the socket');
      r = await ask('GET', link, null, { headers: { Range: 'bytes=10-19' } });
      assert.deepEqual([r.status, r.body, r.headers['content-range']], [206, '0123456789', 'bytes 10-19/1000']);
      const before = seen.length;
      assert.equal((await ask('GET', `/status/files-get/${'b'.repeat(31)}`)).body, 'wapa-box', 'only a ticket\'s shape: the app, not the socket');
      assert.equal(seen.length, before);
    });
    const n = seen.length;
    await site(false, async ask => {
      assert.equal((await ask('GET', '/status/tools/files/roots', 'boss2fa')).status, 404, 'away from home');
      assert.equal((await ask('GET', `/status/files-get/${'b'.repeat(32)}/x`)).status, 404, 'a download link too');
      assert.equal(seen.length, n, 'nothing reached the socket from away');
    });
  } finally {
    stub.close();
    fs.rmSync(files, { recursive: true, force: true });
  }
});

// ---------- The page's helpers ----------

test('files page: names, paths and pieces as the server wants them', () => {
  const { fileNameWhy, joinPath, crumbs, fileWhen, fileIcon } = require('../web/js/files.js');
  for (const ok of ['film.mkv', 'A Film (2020)', '-n', '.hidden', 'ünï 日本', `$(id) ;'"`]) assert.equal(fileNameWhy(ok), '', ok);
  for (const bad of ['', '  ', '.', '..', 'a/b', 'x\u0007', 'x\ny', '.wapa-trash', '.wapa-upload-1', 'n'.repeat(256), 'é'.repeat(128), null]) {
    assert.notEqual(fileNameWhy(bad), '', JSON.stringify(bad));
  }
  assert.equal(joinPath('', 'a'), 'a');
  assert.equal(joinPath('a/b', 'c'), 'a/b/c');
  assert.deepEqual(crumbs('Media', ''), [{ name: 'Media', path: '' }]);
  assert.deepEqual(crumbs('Media', 'a/b'), [{ name: 'Media', path: '' }, { name: 'a', path: 'a' }, { name: 'b', path: 'a/b' }]);
  assert.deepEqual(crumbs('Media', '.wapa-trash/x').map(c => c.name), ['Media', 'Trash', 'x']);
  assert.match(fileWhen(1.7e9), /2023/);
  assert.deepEqual(['Film.MKV', 'a.srt', 'x.txt'].map(name => fileIcon({ type: 'file', name })), ['movie', 'subtitles', 'description']);
  assert.equal(fileIcon({ type: 'trash', name: '.wapa-trash' }), 'delete');
});
