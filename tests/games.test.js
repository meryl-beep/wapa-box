// Games (web/js/games.js, web/games/play.js, install.sh --with-games, nginx.conf's #@GAMES lines):
// reading the games folder's listing, what the player frame gives EmulatorJS, the installer's
// option and its pinned EmulatorJS, and the site in a real nginx when one is installed (only
// signed-in accounts get the list and the files, nothing outside the folder, the frame's headers).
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
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const ctx = vm.createContext({ console, URLSearchParams, URL, crypto: globalThis.crypto, location: { hash: '#/' } });
for (const file of ['core.js', 'games.js']) vm.runInContext(read(`web/js/${file}`), ctx, { filename: file });
const g = vm.runInContext('({ GAME_SYSTEMS, PSX_BIOS, parseGameList, parseSystems, gameConfig, gameTitle, gameFileUrl, gamePlayUrl, tvTakes, recentGames, romTarget })', ctx);
const plain = v => JSON.parse(JSON.stringify(v));
const sys = dir => g.GAME_SYSTEMS.find(s => s.dir === dir);
const file = (name, size = 1) => ({ name, type: 'file', mtime: 'Mon, 01 Dec 2026 10:00:00 GMT', size });

// ---------- Adding games ----------

test('a dropped file goes in its system folder; a zip asks which; pictures only on a system page; the rest is left out', () => {
  const t = (name, here = null) => plain(g.romTarget(name, here));
  assert.deepEqual(t('Star Courier (USA).gba'), { dir: 'gba' });
  assert.deepEqual(t('Lantern.SFC'), { dir: 'snes' }, 'any letter case');
  assert.deepEqual(t('Pocket.gb'), { dir: 'gb' }, 'a .gb plays on both Game Boys: it goes with the first');
  assert.deepEqual(t('Disc.chd'), { dir: 'psx' });
  assert.deepEqual(t('SCPH5501.BIN'), { dir: 'psx' }, 'the PlayStation BIOS, not a Mega Drive .bin');
  assert.deepEqual(t('Sonic.bin'), { dir: 'megadrive' });
  assert.equal(t('Arcade.zip').ask.length, g.GAME_SYSTEMS.length, 'a .zip could be any system');
  assert.deepEqual(t('Arcade.7z', 'nes'), { dir: 'nes' }, 'on a system page, a .zip goes there');
  assert.deepEqual(t('Lantern.png', 'nes'), { dir: 'nes' }, 'box art on its system page');
  assert.match(t('Lantern.png').why, /picture/);
  assert.match(t('Sonic.md', 'nes').why, /NES/, "a Mega Drive game on the NES page isn't put there");
  for (const bad of ['readme.txt', 'noextension', '.hidden.nes', 'a/b.nes', 'a\\b.nes']) assert.ok(t(bad).why, bad);
});

// ---------- The listing ----------

test('a system folder: games with their box art, sorted by title; pictures, notes, hidden files and BIOS left out', () => {
  const out = plain(g.parseGameList(sys('snes'), [
    file('Zelda_(USA).sfc', 1024), file('zelda_(usa).PNG'), file('Mario 10.smc'), file('Mario 2.smc'), file('Mario 2.jpg'),
    file('readme.txt'), file('.secret.sfc'), file('Packed.zip'), { name: 'subfolder', type: 'directory' }, file('a/b.sfc'), null,
  ]));
  assert.deepEqual(out.games.map(x => x.title), ['Mario 2', 'Mario 10', 'Packed', 'Zelda (USA)'], 'numbers sort as numbers');
  assert.deepEqual(out.games.find(x => x.title === 'Zelda (USA)'), { file: 'Zelda_(USA).sfc', title: 'Zelda (USA)', art: 'zelda_(usa).PNG', size: 1024 },
    'a picture of the same name, in any letter case, is the box art');
  assert.equal(out.games.find(x => x.title === 'Mario 10').art, null);
  assert.equal(out.bios, null, 'only the PlayStation has a BIOS');
  assert.deepEqual(plain(g.parseGameList(sys('nes'), 'not a list')), { games: [], bios: null });
});

test('the PlayStation: its BIOS is found (USA first) and is no game; .cue and loose .bin tracks are not games', () => {
  const out = plain(g.parseGameList(sys('psx'), [file('scph1001.bin'), file('SCPH5501.BIN'), file('Game.chd'), file('Game2.cue'), file('Game2 (Track 1).bin'), file('Game3.pbp')]));
  assert.equal(out.bios, 'SCPH5501.BIN');
  assert.deepEqual(out.games.map(x => x.file), ['Game.chd', 'Game3.pbp']);
  assert.equal(plain(g.parseGameList(sys('psx'), [file('Game.chd')])).bios, null);
});

test('the games folder: the systems wapa-box knows, in its own order', () => {
  const list = [{ name: 'psx', type: 'directory' }, { name: 'nes', type: 'directory' }, { name: 'dreamcast', type: 'directory' }, file('snes')];
  assert.deepEqual(plain(g.parseSystems(list)).map(s => s.dir), ['nes', 'psx']);
  assert.deepEqual(plain(g.parseSystems(null)), []);
});

// ---------- Play on TV and Recently played (PLAN 2.10d) ----------

test('Play on TV is offered for the files the TV takes: all the browser plays, but only .chd and .pbp for the PlayStation', () => {
  for (const s of g.GAME_SYSTEMS) {
    if (s.dir === 'psx') continue;
    for (const ext of [...s.ext, 'zip', '7z']) assert.equal(g.tvTakes(s, `Game.${ext.toUpperCase()}`), true, `${s.dir} .${ext}`);
  }
  for (const f of ['Red.chd', 'Red.PBP']) assert.equal(g.tvTakes(sys('psx'), f), true, f);
  for (const f of ['Red.iso', 'Red.img', 'Red.zip', 'Red.7z']) assert.equal(g.tvTakes(sys('psx'), f), false, f);
  assert.equal(g.tvTakes(sys('nes'), 'notes.txt'), false);
  assert.equal(g.tvTakes(undefined, 'Game.nes'), false, 'no system: nothing');
});

test('Recently played: each game\'s newest save, newest first, matched to the games still there; backups left out', () => {
  const at = (system, file, when) => ({ system, file, size: 8, when });
  const lists = {
    nes: g.parseGameList(sys('nes'), [file('Lantern_Quest_(USA).nes'), file('Lantern_Quest_(USA).png'), file('Static Runner.nes')]),
    snes: g.parseGameList(sys('snes'), [file('Paper Moons.smc')]),
  };
  const saves = [
    at('nes', 'Lantern_Quest_(USA).srm', 200),
    at('nes', 'Lantern_Quest_(USA).srm.bak', 900),     // a backup: never counts
    at('snes', 'Paper Moons.srm', 100),
    at('snes', 'Paper Moons.state', 300),              // the same game, later: one card, at 300
    at('snes', 'Gone.srm', 800),                       // its game is no longer there
    at('psx', 'Red Static.srm', 700),                  // no list for that system
    at('nes', 'Static Runner.state.bak', 1000),
    { system: 'nes', file: 42 }, null, 'junk',
  ];
  const out = plain(g.recentGames(saves, lists));
  assert.deepEqual(out.map(r => [r.sys.dir, r.game.file, r.when]), [['snes', 'Paper Moons.smc', 300], ['nes', 'Lantern_Quest_(USA).nes', 200]]);
  assert.equal(out[1].game.art, 'Lantern_Quest_(USA).png', 'with its box art');
  assert.equal(g.recentGames(saves, lists, 1).length, 1, 'at most max of them');
  const many = Array.from({ length: 12 }, (_, i) => at('nes', `G${i}.srm`, i));
  const big = { nes: g.parseGameList(sys('nes'), many.map((_, i) => file(`G${i}.nes`))) };
  assert.deepEqual(plain(g.recentGames(many, big)).map(r => r.game.file), ['G11.nes', 'G10.nes', 'G9.nes', 'G8.nes', 'G7.nes', 'G6.nes', 'G5.nes', 'G4.nes'], 'eight by default');
  assert.deepEqual(plain(g.recentGames(null, lists)), []);
  assert.deepEqual(plain(g.recentGames(saves, {})), []);
});

// ---------- The player frame ----------

test('the frame gives EmulatorJS the core, the file on this server, and the BIOS when there is one', () => {
  assert.equal(g.gamePlayUrl('nes', 'A Game #1.nes', null), 'games/play.html?sys=nes&file=A+Game+%231.nes');
  assert.deepEqual(plain(g.gameConfig('?sys=nes&file=A+Game+%231.nes')),
    { core: 'fceumm', gameUrl: '/games/file/nes/A%20Game%20%231.nes', gameName: 'A Game #1', biosUrl: '', sys: 'nes', saveName: 'A Game #1' });
  assert.deepEqual(plain(g.gameConfig(g.gamePlayUrl('psx', 'Red.chd', 'scph5501.bin').split('?')[1])),
    { core: 'pcsx_rearmed', gameUrl: '/games/file/psx/Red.chd', gameName: 'Red', biosUrl: '/games/file/psx/scph5501.bin', sys: 'psx', saveName: 'Red' });
  // The save's name is the game's file name without its extension, underscores and all (as RetroArch names it).
  assert.equal(g.gameConfig('?sys=snes&file=Super_Metroid_(USA).v1.sfc').saveName, 'Super_Metroid_(USA).v1');
  assert.equal(g.gameConfig('?sys=snes&file=Packed.zip').saveName, 'Packed');
  assert.equal(g.gameConfig('?sys=nes&file=Game.nes&bios=scph5501.bin').biosUrl, '', 'no BIOS for systems without one');
  assert.equal(g.gameConfig('?sys=psx&file=Red.chd&bios=..%2F..%2Fetc%2Fpasswd').biosUrl, '', 'only BIOS names it knows');
  for (const bad of ['?sys=dreamcast&file=x.cdi', '?sys=nes&file=..%2F..%2Fsecret.nes', '?sys=nes&file=.hidden.nes', '?sys=nes&file=notes.txt', '?sys=nes', '']) {
    assert.equal(g.gameConfig(bad), null, bad);
  }
  for (const s of g.GAME_SYSTEMS) assert.match(g.gameFileUrl(s.dir, 'x'), /^\/games\/file\/[a-z0-9]+\/x$/);
});

test('the frame keeps EmulatorJS on this server: data, the sign-in only for game files, no netplay', () => {
  const js = read('web/games/play.js');
  assert.match(js, /EJS_pathtodata: '\/emulatorjs\/data\/'/);
  assert.match(js, /u\.origin === location\.origin && u\.pathname\.startsWith\('\/games\/file\/'\)/);
  assert.match(js, /EJS_Buttons: \{ netplay: false \}/);
  assert.match(js, /EJS_threads: false/);
  assert.doesNotMatch(js, /cdn\.emulatorjs|https?:\/\//);
  const htmlPage = read('web/games/play.html');
  assert.match(htmlPage, /<script src="\.\.\/js\/core\.js"><\/script>\s*<script src="\.\.\/js\/games\.js"><\/script>\s*<script src="saves\.js"><\/script>\s*<script src="play\.js"><\/script>/);
  assert.doesNotMatch(read('web/games/saves.js'), /https?:\/\//);
});

// ---------- Saves on the server: the frame's side (web/games/saves.js, play.js) ----------

// core.js, games.js and saves.js with a localStorage of their own, signed in as alice.
const ALICE = 'a'.repeat(32), BOB = 'b'.repeat(32);
function savesApi() {
  const ls = new Map();
  const c = vm.createContext({ console, URLSearchParams, URL, crypto: globalThis.crypto, location: { hash: '#/' },
    localStorage: { getItem: k => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => ls.set(k, String(v)), removeItem: k => ls.delete(k) } });
  for (const f of ['web/js/core.js', 'web/js/games.js', 'web/games/saves.js']) vm.runInContext(read(f), c, { filename: f });
  vm.runInContext(`session = { token: 'tok', userId: '${ALICE.slice(0, 8)}-${ALICE.slice(8, 12)}-${ALICE.slice(12, 16)}-${ALICE.slice(16, 20)}-${ALICE.slice(20)}', name: 'alice' }`, c);
  return vm.runInContext('({ gameSaveUrl, gameSaveHash, gameSaveChoice, gameSavesOwn, gameSaveKeeper, gameSaveAccount, store })', c);
}
const bytes = (...x) => Uint8Array.from(x);
const settle = () => new Promise(r => setImmediate(r));

test('saves: the address, a save\'s fingerprint, and what to do as a game starts', () => {
  const s = savesApi();
  assert.equal(s.gameSaveAccount(), ALICE, 'the account as nginx names it: no dashes');
  assert.equal(s.gameSaveUrl('nes', 'A Game #1 (USA).srm'), '/games/saves/nes/A%20Game%20%231%20(USA).srm');
  assert.equal(s.gameSaveUrl('snes', 'Pokémon?.state'), '/games/saves/snes/Pok%C3%A9mon%3F.state');
  assert.equal(s.gameSaveHash(bytes(1, 2, 3)), s.gameSaveHash(bytes(1, 2, 3)));
  assert.notEqual(s.gameSaveHash(bytes(1, 2, 3)), s.gameSaveHash(bytes(1, 2, 4)));
  assert.notEqual(s.gameSaveHash(bytes(0)), s.gameSaveHash(bytes(0, 0)), 'the length counts');
  const big = new Uint8Array(8192), changed = new Uint8Array(8192);
  changed[4000] = 1;
  assert.notEqual(s.gameSaveHash(big), s.gameSaveHash(changed));
  const C = s.gameSaveChoice, A = bytes(1), B = bytes(2);
  assert.equal(C(null, null, null), 'keep');
  assert.equal(C(null, A, null), 'upload', 'the server has none: this browser\'s goes there (a save from before)');
  assert.equal(C(A, null, null), 'load');
  assert.equal(C(A, bytes(1), null), 'keep');
  assert.equal(C(B, A, null), 'load', 'never had the same copy: the server\'s wins');
  assert.equal(C(B, A, s.gameSaveHash(B)), 'upload', 'the server has the last copy both had: this browser\'s is newer');
  assert.equal(C(B, A, s.gameSaveHash(A)), 'load', 'the server\'s changed since (the TV, another browser)');
});

// Emscripten's file system, as far as gameSavesOwn uses it.
function fakeFS(files) {
  const f = new Map(Object.entries(files));
  const dirs = new Set(['/data', '/data/saves']);
  const parent = p => p.slice(0, p.lastIndexOf('/'));
  const under = d => [...f.keys(), ...dirs].filter(p => p.startsWith(`${d}/`));
  return {
    files: f, dirs,
    readFile(p) { if (!f.has(p)) throw new Error('ENOENT'); return f.get(p); },
    writeFile(p, d) { if (!dirs.has(parent(p))) throw new Error('ENOENT'); f.set(p, d); },
    readdir(d) { if (!dirs.has(d)) throw new Error('ENOENT'); return ['.', '..', ...under(d).filter(p => parent(p) === d).map(p => p.slice(d.length + 1))]; },
    mkdir(d) { if (dirs.has(d)) throw new Error('EEXIST'); dirs.add(d); },
    rmdir(d) { if (!dirs.has(d) || under(d).length) throw new Error('ENOTEMPTY'); dirs.delete(d); },
    rename(a, b) { if (!f.has(a) || f.has(b) || !dirs.has(parent(b))) throw new Error('EINVAL'); f.set(b, f.get(a)); f.delete(a); },
  };
}

test('saves: this browser\'s own copies are kept apart per account, before the game starts', () => {
  const { gameSavesOwn: own } = savesApi();
  const D = '/data/saves';
  const fs1 = fakeFS({ [`${D}/Static%20Runner.srm`]: 'from before', [`${D}/Other.srm`]: 'other' });
  own(fs1, D, ALICE);
  assert.equal(fs1.files.get(`${D}/.wapa-account`), ALICE, 'saves from before go to whoever plays first');
  assert.equal(fs1.files.get(`${D}/Static%20Runner.srm`), 'from before');
  own(fs1, D, BOB);
  assert.equal(fs1.files.has(`${D}/Static%20Runner.srm`), false, 'bob starts without alice\'s');
  assert.equal(fs1.files.get(`${D}/.wapa-${ALICE}/Static%20Runner.srm`), 'from before', 'hers are put aside');
  assert.equal(fs1.files.get(`${D}/.wapa-${ALICE}/Other.srm`), 'other');
  assert.equal(fs1.files.get(`${D}/.wapa-account`), BOB);
  fs1.files.set(`${D}/Static%20Runner.srm`, 'bob\'s');
  own(fs1, D, ALICE);
  assert.equal(fs1.files.get(`${D}/Static%20Runner.srm`), 'from before', 'hers come back');
  assert.equal(fs1.files.get(`${D}/.wapa-${BOB}/Static%20Runner.srm`), 'bob\'s');
  assert.equal(fs1.dirs.has(`${D}/.wapa-${ALICE}`), false, 'her folder goes once it\'s empty');
  const before = JSON.stringify([...fs1.files]);
  own(fs1, D, ALICE);
  for (const odd of ['', '../x', 'A'.repeat(32), ALICE.slice(1)]) own(fs1, D, odd);
  assert.equal(JSON.stringify([...fs1.files]), before, 'the same account, or none: nothing moves');
});

// saves.py and nginx, played by a stand-in: GET and PUT by address, or down, or the app's page.
function fakeSaves() {
  const kept = new Map(), asked = [];
  const srv = { kept, asked, down: false, failPuts: false, appPage: false };
  const res = (status, body = new Uint8Array(0), type = null) => ({
    status, headers: { get: k => (k.toLowerCase() === 'content-type' ? type : null) },
    arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
  });
  srv.send = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    asked.push({ url, method, auth: opts.headers?.Authorization, keepalive: !!opts.keepalive, body: opts.body ? Array.from(opts.body) : null });
    await null;
    if (srv.down) throw new TypeError('Failed to fetch');
    if (srv.appPage) return res(200, new TextEncoder().encode('<!doctype html>'), 'text/html');
    if (method === 'PUT') {
      if (srv.failPuts) return res(502);
      kept.set(url, Uint8Array.from(opts.body));
      return res(204);
    }
    return kept.has(url) ? res(200, kept.get(url), 'application/octet-stream') : res(404, new Uint8Array(0), 'application/json');
  };
  srv.puts = () => asked.filter(a => a.method === 'PUT');
  return srv;
}
const SRM = '/games/saves/nes/Static%20Runner.srm';
const STATE = '/games/saves/nes/Static%20Runner.state';
const CFG = { sys: 'nes', saveName: 'Static Runner' };

test('saves: the game\'s save goes to the server when it changes, and comes back the next time', async () => {
  const s = savesApi();
  const srv = fakeSaves();
  const notes = [];
  let k = s.gameSaveKeeper(CFG, srv.send, t => notes.push(t));
  assert.equal(await k.begin(null), null, 'none anywhere yet');
  assert.equal(srv.asked[0].url, SRM);
  assert.match(srv.asked[0].auth, /^MediaBrowser .*Token="tok"/, 'with the sign-in, and nothing that says whose');
  k.store(bytes(1, 2));
  await settle();
  assert.deepEqual(Array.from(srv.kept.get(SRM)), [1, 2]);
  k.store(bytes(1, 2));
  await settle();
  assert.equal(srv.puts().length, 1, 'the same save isn\'t sent again');
  // While one is on its way, the newest waits its turn, and the ones in between are skipped.
  k.store(bytes(3));
  k.store(bytes(4));
  k.store(bytes(5));
  await settle();
  assert.deepEqual(srv.puts().map(p => p.body), [[1, 2], [3], [5]]);
  assert.ok(srv.puts().every(p => !p.keepalive));
  // On the way out: at once, with keepalive (small enough), and nothing older after it.
  k.store(bytes(6));
  k.store(bytes(7));
  k.store(bytes(8), true);
  k.store(bytes(9));
  await settle();
  assert.deepEqual(srv.puts().slice(3).map(p => [p.body, p.keepalive]), [[[6], false], [[8], true]]);
  assert.deepEqual(Array.from(srv.kept.get(SRM)), [8]);
  // The next time: the server's goes into the game.
  k = s.gameSaveKeeper(CFG, srv.send, t => notes.push(t));
  assert.deepEqual(Array.from(await k.begin(null)), [8]);
  assert.equal(await s.gameSaveKeeper(CFG, srv.send, t => notes.push(t)).begin(bytes(8)), null, 'the same here: nothing to load');
  assert.deepEqual(notes, []);
  // A save too big for keepalive still goes on the way out, without it.
  k.store(new Uint8Array(70000).fill(1), true);
  await settle();
  assert.equal(srv.puts().at(-1).keepalive, false);
  assert.equal(srv.kept.get(SRM).length, 70000);
});

test('saves: changes this browser couldn\'t send go to the server next time, unless the server\'s changed since', async () => {
  const s = savesApi();
  const srv = fakeSaves();
  const notes = [];
  let k = s.gameSaveKeeper(CFG, srv.send, t => notes.push(t));
  await k.begin(null);
  k.store(bytes(1));
  await settle();
  // The server stops taking them: said once, tried again with each look.
  srv.failPuts = true;
  k.store(bytes(2));
  await settle();
  k.store(bytes(2));
  await settle();
  assert.equal(srv.puts().length, 3);
  assert.deepEqual(notes, ['Couldn\'t store the save on the server: it\'s in this browser for now.']);
  // Next time the server has the copy from before, and this browser the newer one: it goes up.
  srv.failPuts = false;
  k = s.gameSaveKeeper(CFG, srv.send, t => notes.push(t));
  assert.equal(await k.begin(bytes(2)), null);
  await settle();
  assert.deepEqual(Array.from(srv.kept.get(SRM)), [2]);
  // But when the server's changed since (the TV played it), the server's wins.
  srv.kept.set(SRM, bytes(3));
  k = s.gameSaveKeeper(CFG, srv.send, t => notes.push(t));
  assert.deepEqual(Array.from(await k.begin(bytes(4))), [3]);
  // Each account's record of what the server had is its own.
  assert.ok(s.store.get('gameSaves')[`${ALICE}/nes/Static Runner`]);
});

test('saves: when the server\'s saves don\'t answer, the game goes on and its saves stay in this browser', async () => {
  const s = savesApi();
  for (const how of ['down', 'appPage']) {
    const srv = fakeSaves();
    srv[how] = true;   // no answer, or nginx without the saves service (the app's own page)
    const notes = [];
    const k = s.gameSaveKeeper(CFG, srv.send, t => notes.push(t));
    assert.equal(await k.begin(bytes(1)), null, how);
    assert.deepEqual(notes, ['The server\'s saves didn\'t answer: this time, saves stay in this browser.'], how);
    srv[how] = false;
    k.store(bytes(2));
    k.store(bytes(3), true);
    await settle();
    assert.equal(srv.puts().length, 0, `${how}: nothing is sent this time, so a newer save on the server stays`);
  }
  // stop(): the server's save couldn't be put into the game, so this browser's mustn't replace it.
  const srv = fakeSaves();
  srv.kept.set(SRM, bytes(9));
  const k = s.gameSaveKeeper(CFG, srv.send, () => {});
  await k.begin(bytes(1));
  k.stop();
  k.store(bytes(1));
  await settle();
  assert.equal(srv.puts().length, 0);
});

test('saves: save states go to the server, or stay in the page until it\'s left', async () => {
  const s = savesApi();
  const srv = fakeSaves();
  let k = s.gameSaveKeeper(CFG, srv.send, () => {});
  assert.deepEqual({ ...(await k.loadState()) }, { bytes: null, from: 'none' });
  assert.equal(await k.saveState(bytes(20)), 'server');
  assert.deepEqual(Array.from(srv.kept.get(STATE)), [20]);
  let got = await k.loadState();
  assert.deepEqual([Array.from(got.bytes), got.from], [[20], 'server']);
  srv.down = true;
  assert.equal(await k.saveState(bytes(21)), 'here');
  srv.down = false;
  got = await k.loadState();
  assert.deepEqual([Array.from(got.bytes), got.from], [[21], 'here'], 'the one the server didn\'t take is the newest');
  srv.down = true;
  k = s.gameSaveKeeper(CFG, srv.send, () => {});
  assert.deepEqual({ ...(await k.loadState()) }, { bytes: null, from: 'offline' });
});

test('the frame uses EmulatorJS 4.2.3\'s own save hooks, and sends saves through the page around it', () => {
  const js = read('web/games/play.js');
  // From EmulatorJS 4.2.3's loader.js (EJS_ready, EJS_onGameStart, EJS_onSaveState, EJS_onLoadState),
  // emulator.js (the saveDatabaseLoaded event) and GameManager.js (the rest).
  for (const hook of ["emu().on('saveDatabaseLoaded', FS =>", "emu().on('saveSaveFiles', bytes =>", 'EJS_ready:', 'EJS_onGameStart:',
    'EJS_onSaveState: ({ state })', 'EJS_onLoadState:', 'gm.getSaveFilePath()', 'gm.loadSaveFiles()', 'gm.restart()',
    'gameManager.saveSaveFiles()', 'gameManager.loadState(bytes)', "gameSavesOwn(FS, '/data/saves', gameSaveAccount())"]) {
    assert.ok(js.includes(hook), hook);
  }
  assert.match(js, /send = parent\.fetch\.bind\(parent\)/);
  assert.match(js, /window\.wapaGameLeave = leave;/);
  assert.match(js, /addEventListener\('pagehide', leave\)/);
  assert.match(read('web/js/games.js'), /cleanup = \(\) => \{ try \{ frame\.contentWindow\?\.wapaGameLeave\?\.\(\); \} catch \{\} frame\.src = 'about:blank'/);
});

test('saves.py knows the same systems as the Games page', () => {
  const systems = read('saves.py').match(/^SYSTEMS = \(([^)]*)\)$/m)[1].match(/'[a-z0-9]+'/g).map(x => x.slice(1, -1));
  assert.deepEqual(systems, plain(g.GAME_SYSTEMS.map(s => s.dir)));
});

test('the app and the preview have the Games menu item and load games.js', () => {
  for (const f of ['web/index.html', 'preview/index.html']) {
    const page = read(f);
    assert.match(page, /<a class="nav-item" href="#\/games" data-nav="games" hidden>/, f);
    assert.match(page, /js\/games\.js"><\/script>/, f);
  }
  assert.match(read('web/js/router.js'), /page === 'games'\) await gamesPage\(view, id, query\)/);
});

// ---------- install.sh ----------

const INSTALL = read('install.sh');

test('install.sh pins EmulatorJS and a core for every system, by version and SHA-256', () => {
  assert.match(INSTALL, /^EJS_VERSION=\d+\.\d+\.\d+$/m);
  const pkgs = [...INSTALL.match(/^EJS_PKGS=\(\n([\s\S]*?)^\)$/m)[1].matchAll(/^ {2}"([a-z0-9_-]+) ([0-9a-f]{64})"$/gm)].map(m => m[1]);
  assert.equal(pkgs[0], 'emulatorjs');
  for (const s of g.GAME_SYSTEMS) assert.ok(pkgs.includes(`core-${s.core}`), `a core for ${s.dir} (${s.core})`);
  const lines = INSTALL.match(/^EJS_PKGS=\(\n([\s\S]*?)^\)$/m)[1].trim().split('\n');
  assert.equal(lines.length, pkgs.length, 'every line has a name and a SHA-256');
  // The folders it makes are the ones the app knows.
  assert.deepEqual(INSTALL.match(/^GAME_SYSTEMS=\(([^)]*)\)/m)[1].split(' '), plain(g.GAME_SYSTEMS.map(s => s.dir)));
  // Checked before anything is unpacked, from npm over HTTPS; never a game or a BIOS.
  assert.match(INSTALL, /sha256sum -c --quiet -/);
  assert.match(INSTALL, /https:\/\/registry\.npmjs\.org\/@emulatorjs\/\$name\/-\/\$name-\$EJS_VERSION\.tgz/);
  assert.match(INSTALL, /--exclude='\*-thread-\*'/);
});

test('install.sh takes --with-games and --without-games, and remembers them with GAMES_DIR', () => {
  assert.match(INSTALL, /--with-games\) games_opt=yes ;;/);
  assert.match(INSTALL, /--without-games\) games_opt=no ;;/);
  assert.match(INSTALL, /^option WITH_GAMES "Games" games "\$games_opt" games_there$/m);
  assert.match(INSTALL, /# shellcheck disable=SC2153\nif \[\[ \$WITH_GAMES == yes \]\]; then with_games=true; fi/);
  const conf = INSTALL.match(/^cat > "\$CONF" <<EOF\n([\s\S]*?)^EOF$/m)[1];
  assert.match(conf, /^WITH_GAMES=\$WITH_GAMES$/m);
  assert.match(conf, /^GAMES_DIR=\$GAMES_DIR$/m);
  // --update passes it on to the new install.sh, and sudo passes GAMES_DIR on.
  assert.match(INSTALL, /if \[\[ \$games_opt == yes \]\]; then pass\+=\(--with-games\); elif \[\[ \$games_opt == no \]\]; then pass\+=\(--without-games\); fi/);
  assert.match(INSTALL, /\$\{GAMES_DIR\+"GAMES_DIR=\$GAMES_DIR"\}/);
  // The nginx lines go in with it, or out without it.
  assert.match(INSTALL, /games_lines=\(-e '\/#@GAMES \/d'\)\nif \$with_games; then games_lines=\(-e "s\|#@GAMES \|\|" -e "s\|@GAMES_DIR@\|\$GAMES_DIR\|"\); fi/);
  assert.match(INSTALL, /"\$\{games_lines\[@\]\}"/);
});

const haveBash = process.platform === 'linux' && fs.existsSync('/bin/bash');
test('install.sh passes --with-games, --without-games and GAMES_DIR on to the root run, and lists them in --help', { skip: !haveBash && 'needs bash on Linux' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-games-'));
  fs.chmodSync(dir, 0o755);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const log = path.join(dir, 'sudo.log');
  fs.writeFileSync(path.join(bin, 'sudo'), `#!/bin/bash\nprintf '%s\\n' "$*" >> "${log}"\nexit 0\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'pacman'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  const run = (args, env) => new Promise(resolve => {
    const p = spawn('bash', [path.join(ROOT, 'install.sh'), ...args], { env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, ...env } });
    let out = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { out += d; });
    p.on('close', code => resolve({ code, out }));
  });
  try {
    if (process.getuid?.() === 0) return;   // as root it would really install
    let r = await run(['--with-games'], { GAMES_DIR: '/srv/my games' });
    assert.equal(r.code, 0, r.out);
    assert.match(fs.readFileSync(log, 'utf8'), /GAMES_DIR=\/srv\/my games bash \S+install\.sh --with-games$/m);
    r = await run(['--without-games'], {});
    assert.match(fs.readFileSync(log, 'utf8'), /install\.sh --without-games$/m);
    r = await run(['--with-game'], {});
    assert.match(r.out, /Unknown option: --with-game/);
    r = await run(['--help'], {});
    assert.match(r.out, /--with-games/);
    assert.match(r.out, /FIREWALL_FORCE=1 turns it on anyway/, 'the whole help, up to the first command');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('install.sh checks GAMES_DIR before using it in nginx', () => {
  const check = INSTALL.match(/^\[\[ \$GAMES_DIR =~ (.*) && \$GAMES_DIR != \*\.\.\* \]\] \|\|$/m);
  assert.ok(check, 'GAMES_DIR is checked');
  const re = new RegExp(check[1]);
  for (const ok of ['/srv/media/games', '/mnt/nas_1/Games-2']) assert.match(ok, re);
  for (const bad of ['srv/games', '/srv/my games', '/srv/g|x', '/srv/g;x', '/srv/"x"', '/srv/$x']) assert.doesNotMatch(bad, re);
});

test('install.sh: the saves service, on its socket for nginx and the TV only, as a user of its own', () => {
  const part = INSTALL.match(/^# ---------- Game saves ----------\n([\s\S]*?)^# ---------- Firewall/m)[1];
  const on = part.match(/^if \$with_games; then\n([\s\S]*?)^else\n([\s\S]*?)^fi$/m);
  assert.ok(on, 'with games, and without');
  assert.match(on[1], /install -D -m 755 -- "\$SRC\/saves\.py" \/usr\/lib\/wapa-box\/saves/);
  // The group and user, made once (the TV's setup may make the group first); nginx's user and
  // wapa-tv join it when they're there.
  assert.match(on[1], /getent group wapa-saves >\/dev\/null \|\| groupadd --system wapa-saves/);
  assert.match(on[1], /if ! id -u wapa-saves >\/dev\/null 2>&1; then\n\s+useradd --system --gid wapa-saves --no-create-home --home-dir \/var\/lib\/wapa-box\/saves --shell \/usr\/bin\/nologin wapa-saves/);
  assert.match(on[1], /for who in "\$\{ngx_user:-http\}" wapa-tv; do\n\s+if ! id -u "\$who" >\/dev\/null 2>&1 \|\| id -nG "\$who" \| tr ' ' '\\n' \| grep -qx wapa-saves; then continue; fi\n\s+if usermod -aG wapa-saves "\$who"; then/);
  assert.match(on[1], /if \[\[ \$who != wapa-tv \]\]; then ngx_joined=true; fi/, 'nginx restarts to get the group');
  const socket = on[1].match(/cat > \/etc\/systemd\/system\/wapa-box-saves\.socket <<'EOF'\n([\s\S]*?)^EOF$/m)[1];
  for (const line of ['ListenStream=/run/wapa-box-saves.sock', 'SocketUser=root', 'SocketGroup=wapa-saves', 'SocketMode=0660', 'Accept=yes']) {
    assert.match(socket, new RegExp(`^${line.replace(/[.]/g, '\\.')}$`, 'm'), line);
  }
  const service = on[1].match(/cat > \/etc\/systemd\/system\/wapa-box-saves@\.service <<'EOF'\n([\s\S]*?)^EOF$/m)[1];
  for (const line of ['ExecStart=/usr/bin/python3 -I /usr/lib/wapa-box/saves', 'StandardInput=socket', 'StandardOutput=socket', 'User=wapa-saves',
    'Group=wapa-saves', 'Environment=WAPA_SAVES_DIR=/var/lib/wapa-box/saves', 'StateDirectory=wapa-box/saves', 'StateDirectoryMode=0700', 'UMask=0077',
    'NoNewPrivileges=true', 'ProtectSystem=strict', 'PrivateNetwork=true', 'RestrictAddressFamilies=AF_UNIX']) {
    assert.ok(service.split('\n').includes(line), line);
  }
  // nginx's socket path is the one the service listens on.
  assert.match(read('nginx.conf'), /proxy_pass http:\/\/unix:\/run\/wapa-box-saves\.sock:;/);
  // Without games, and on uninstall: stopped and gone, but the saves stay.
  assert.match(on[2], /systemctl disable --now wapa-box-saves\.socket/);
  assert.match(on[2], /rm -f -- \/etc\/systemd\/system\/wapa-box-saves\.socket \/etc\/systemd\/system\/wapa-box-saves@\.service \/usr\/lib\/wapa-box\/saves/);
  assert.doesNotMatch(INSTALL, /rm -r[f]* -- \/var\/lib\/wapa-box\/saves/);
  assert.match(INSTALL, /systemctl disable --now [^\n]*wapa-box-saves\.socket/);
  assert.match(INSTALL, /^if \$with_games; then services\+=\(wapa-box-saves\.socket\); fi$/m);
});

// ---------- nginx ----------

const NGINX = ['/usr/sbin/nginx', '/usr/bin/nginx'].find(f => fs.existsSync(f));
test('nginx: the games folder for signed-in accounts only, nothing outside it, and the frame\'s own headers', { skip: !NGINX && 'nginx is not installed' }, async () => {
  // Jellyfin's /Users/Me, played by a stand-in: 200 for the token "good", 401 for anything else.
  const asked = [];
  const jf = http.createServer((req, res) => {
    asked.push(req.url);
    const token = /^MediaBrowser .*Token="(\w+)"/.exec(req.headers.authorization || '')?.[1];
    res.writeHead(req.url === '/Users/Me' && token === 'good' ? 200 : 401, { 'Content-Type': 'application/json' }).end('{}');
  });
  await new Promise(r => jf.listen(0, '127.0.0.1', r));
  jf.unref();   // a failed check before the end mustn't keep the test running
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-games-nginx-'));
  fs.chmodSync(dir, 0o755);
  const www = path.join(dir, 'www');
  const gamesDir = path.join(dir, 'games');
  const ejs = path.join(dir, 'emulatorjs');
  for (const d of [www, path.join(www, 'games'), path.join(gamesDir, 'nes'), path.join(gamesDir, 'snes'), path.join(gamesDir, 'nes', 'deeper'), path.join(ejs, 'data')]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o755 });
    fs.chmodSync(d, 0o755);
  }
  const put = (f, body) => { fs.writeFileSync(f, body); fs.chmodSync(f, 0o644); };
  put(path.join(www, 'index.html'), 'wapa-box');
  put(path.join(www, 'games', 'play.html'), 'player');
  put(path.join(www, 'games', 'play.js'), '// player');
  put(path.join(gamesDir, 'nes', 'Static Runner.nes'), 'NES-ROM');
  put(path.join(gamesDir, 'nes', 'Static Runner.png'), 'PNG');
  put(path.join(gamesDir, 'nes', '.hidden.nes'), 'HIDDEN');
  put(path.join(gamesDir, 'nes', 'deeper', 'x.nes'), 'DEEP');
  put(path.join(dir, 'secret.txt'), 'SECRET');
  put(path.join(ejs, 'data', 'loader.js'), '// loader');
  const port = await freePort();
  const site = read('nginx.conf').split('\n').filter(l => !/#@(SEERR|SEERRJOBS|TR) /.test(l)).join('\n')
    .replaceAll('#@GAMES ', '').replaceAll('#@WEB ', '').replace(/@RESOLVER@/g, '127.0.0.1')
    .replace(/@PORT@/g, String(port)).replace(/@ROOT@/g, www).replaceAll('@GAMES_DIR@', gamesDir)
    .replaceAll('/usr/share/wapa-box/emulatorjs/', `${ejs}/`)
    .replaceAll('http://127.0.0.1:8096/', `http://127.0.0.1:${jf.address().port}/`);
  assert.doesNotMatch(site.replace('# @HOME_NETS@', ''), /@[A-Z_]+@/, 'no placeholder left');
  fs.writeFileSync(path.join(dir, 'site.conf'), site);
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
  const get = (p, token) => new Promise((resolve, reject) => {
    const headers = token ? { Authorization: `MediaBrowser Client="wapa-box", Token="${token}"` } : {};
    const req = http.request({ host: '127.0.0.1', port, path: p, headers }, res => {
      let body = '';
      res.on('data', d => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
  try {
    for (let i = 0; i < 50; i++) {
      if (await get('/').then(() => true, () => false)) break;
      await new Promise(r => setTimeout(r, 100));
    }
    // Signed in: the folder's systems, a system's files, and a file.
    for (const [p, what] of [['/games/list/', 'the folder'], ['/games/list/nes/', 'a system'], ['/games/file/nes/Static%20Runner.nes', 'a game']]) {
      assert.equal((await get(p)).status, 401, `${what}: no sign-in`);
      assert.equal((await get(p, 'bad')).status, 401, `${what}: a sign-in Jellyfin refuses`);
    }
    let r = await get('/games/list/', 'good');
    assert.equal(r.status, 200);
    assert.match(r.headers['content-type'], /json/);
    assert.deepEqual(JSON.parse(r.body).map(e => `${e.type} ${e.name}`).sort(), ['directory nes', 'directory snes']);
    r = await get('/games/list/nes/', 'good');
    assert.deepEqual(JSON.parse(r.body).map(e => `${e.type} ${e.name}`).sort(), ['directory deeper', 'file Static Runner.nes', 'file Static Runner.png'],
      'no hidden files');
    r = await get('/games/file/nes/Static%20Runner.nes', 'good');
    assert.equal(r.status, 200);
    assert.equal(r.body, 'NES-ROM');
    assert.equal(asked.filter(u => u !== '/Users/Me').length, 0, 'only /Users/Me is asked');
    // Nothing else: hidden files, deeper folders, odd system names, and ways out of the folder.
    for (const p of ['/games/file/nes/.hidden.nes', '/games/file/nes/deeper/x.nes', '/games/list/nes/deeper/', '/games/list/NES/',
      '/games/file/nes/..%2f..%2fsecret.txt', '/games/file/nes/%2e%2e/secret.txt', '/games/file/..%2fsecret.txt/x', '/games/list/..%2f/',
      '/games/file/nes%2f..%2f../secret.txt', '/games/list/../../secret.txt', '/games/file/nes/missing.nes']) {
      // (A ".." that nginx resolves to outside /games/ gets the app's own page, like any address.)
      r = await get(p, 'good');
      assert.ok([400, 403, 404].includes(r.status) || r.body === 'wapa-box', `${p}: ${r.status} ${r.body.slice(0, 40)}`);
      assert.doesNotMatch(r.body, /SECRET|HIDDEN|DEEP|NES-ROM/, p);
    }
    // The frame: inside wapa-box only, and connecting to this server only. The app keeps its own.
    r = await get('/games/play.html');
    assert.equal(r.body, 'player');
    assert.equal(r.headers['x-frame-options'], 'SAMEORIGIN');
    assert.equal(r.headers['content-security-policy'], "frame-ancestors 'self'; connect-src 'self' blob: data:");
    assert.equal(r.headers['cross-origin-embedder-policy'], undefined, 'no isolation headers');
    r = await get('/games/play.js');
    assert.equal(r.body, '// player');
    r = await get('/');
    assert.equal(r.headers['x-frame-options'], 'DENY');
    assert.match(r.headers['content-security-policy'], /^frame-ancestors 'none'; script-src 'self' /);
    // EmulatorJS, from this server, with no sign-in (it's the same for everyone).
    r = await get('/emulatorjs/data/loader.js');
    assert.equal(r.status, 200);
    assert.equal(r.body, '// loader');
    assert.match(r.headers['content-type'], /^application\/javascript/);
  } finally {
    ngx.kill('SIGQUIT');
    await new Promise(r => ngx.once('exit', r));
    jf.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('nginx: saves for signed-in accounts only, named by access.sh and never by the browser, GET and PUT, 16 MB', { skip: !NGINX && 'nginx is not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-saves-nginx-'));
  fs.chmodSync(dir, 0o755);
  const www = path.join(dir, 'www');
  fs.mkdirSync(www, { mode: 0o755 });
  fs.chmodSync(www, 0o755);
  fs.writeFileSync(path.join(www, 'index.html'), 'wapa-box');
  fs.chmodSync(path.join(www, 'index.html'), 0o644);
  // Stand-ins on sockets of their own, as install.sh's are. access.sh's /check/account: alice
  // for the token "good", bob for "bob", a 204 that names no one for "noid", 401 for the rest.
  // saves.py's: what it was sent, and a pretend save.
  const ids = { good: ALICE, bob: BOB };
  const raw = req => {
    const h = {};
    for (let i = 0; i < req.rawHeaders.length; i += 2) (h[req.rawHeaders[i].toLowerCase()] ??= []).push(req.rawHeaders[i + 1]);
    return h;
  };
  const body = req => new Promise(resolve => {
    let n = 0;
    const parts = [];
    req.on('data', d => { n += d.length; if (parts.length < 2) parts.push(d); });
    req.on('end', () => resolve({ n, head: Buffer.concat(parts).subarray(0, 16).toString() }));
  });
  const toAccess = [], toSaves = [];
  const access = http.createServer(async (req, res) => {
    const b = await body(req);
    toAccess.push({ method: req.method, url: req.url, headers: raw(req), n: b.n });
    const token = /^MediaBrowser .*Token="(\w+)"/.exec(req.headers.authorization || '')?.[1];
    if (token === 'noid') return res.writeHead(204).end();
    if (!ids[token]) return res.writeHead(401).end();
    return res.writeHead(204, { 'X-Wapa-User-Id': ids[token], 'X-Wapa-User': token }).end();
  });
  const saves = http.createServer(async (req, res) => {
    const b = await body(req);
    toSaves.push({ method: req.method, url: req.url, headers: raw(req), n: b.n, head: b.head });
    if (req.method === 'PUT') return res.writeHead(204).end();
    return res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end('SAVE');
  });
  const accessSock = path.join(dir, 'access.sock'), savesSock = path.join(dir, 'saves.sock');
  await new Promise(r => access.listen(accessSock, r));
  await new Promise(r => saves.listen(savesSock, r));
  access.unref();
  saves.unref();
  const port = await freePort();
  const site = read('nginx.conf').split('\n').filter(l => !/#@(SEERR|SEERRJOBS|TR) /.test(l)).join('\n')
    .replaceAll('#@GAMES ', '').replaceAll('#@WEB ', '').replace(/@RESOLVER@/g, '127.0.0.1')
    .replace(/@PORT@/g, String(port)).replace(/@ROOT@/g, www).replaceAll('@GAMES_DIR@', path.join(dir, 'games'))
    .replaceAll('http://unix:/run/wapa-box-access.sock:', `http://unix:${accessSock}:`)
    .replaceAll('http://unix:/run/wapa-box-saves.sock:', `http://unix:${savesSock}:`);
  assert.doesNotMatch(site.replace('# @HOME_NETS@', ''), /@[A-Z_]+@/, 'no placeholder left');
  assert.ok(site.includes(`proxy_pass http://unix:${savesSock}:;`), 'saves.py\'s socket, with the address as the browser sent it');
  fs.writeFileSync(path.join(dir, 'site.conf'), site);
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
  const ask = (method, p, { token, headers = {}, data } = {}) => new Promise((resolve, reject) => {
    const h = { ...headers };
    if (token) h.Authorization = `MediaBrowser Client="wapa-box", Token="${token}"`;
    if (data) h['Content-Length'] = data.length;
    let answered = false;
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: h, agent: false }, res => {
      answered = true;
      let text = '';
      res.on('data', d => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, body: text }));
    });
    req.on('error', e => { if (!answered) reject(e); });   // nginx may close the connection as it refuses a big one
    req.end(data);
  });
  try {
    for (let i = 0; i < 50; i++) {
      if (await ask('GET', '/').then(() => true, () => false)) break;
      await new Promise(r => setTimeout(r, 100));
    }
    const SAVE = '/games/saves/nes/Static%20Runner.srm';
    // No sign-in, or one access.sh refuses: nothing reaches the saves.
    for (const [method, token] of [['GET', null], ['GET', 'bad'], ['PUT', null], ['PUT', 'bad']]) {
      const r = await ask(method, SAVE, { token, data: method === 'PUT' ? Buffer.from('x') : undefined });
      assert.equal(r.status, 401, `${method} ${token}`);
    }
    assert.equal((await ask('GET', '/games/saves/')).status, 401, 'the list too');
    assert.equal(toSaves.length, 0);
    // Signed in: the account is the one access.sh names, whatever the browser says.
    const lie = { 'X-Wapa-User-Id': BOB, Cookie: 'wapa=1', 'X-Emby-Authorization': 'MediaBrowser Token="good"', 'X-Emby-Token': 'good' };
    let r = await ask('GET', SAVE, { token: 'good', headers: lie });
    assert.deepEqual([r.status, r.body], [200, 'SAVE']);
    r = await ask('PUT', SAVE, { token: 'bob', headers: { 'X-Wapa-User-Id': ALICE }, data: Buffer.from('BOBS-SAVE') });
    assert.equal(r.status, 204);
    r = await ask('GET', '/games/saves/', { token: 'good' });
    assert.equal(r.status, 200);
    assert.deepEqual(toSaves.map(s => [s.method, s.url, s.headers['x-wapa-user-id']]), [
      ['GET', SAVE, [ALICE]], ['PUT', SAVE, [BOB]], ['GET', '/games/saves/', [ALICE]]], 'one id, access.sh\'s, and the address as sent');
    assert.equal(toSaves[1].head, 'BOBS-SAVE', 'the save itself goes on');
    for (const s of toSaves) {
      for (const h of ['authorization', 'cookie', 'x-emby-authorization', 'x-emby-token', 'x-wapa-user']) assert.equal(s.headers[h], undefined, `${h} doesn't go on`);
    }
    // A 204 that names no one: the browser's own id still never goes on.
    toSaves.length = 0;
    await ask('GET', SAVE, { token: 'noid', headers: { 'X-Wapa-User-Id': BOB } });
    assert.deepEqual(toSaves.map(s => s.headers['x-wapa-user-id']), [undefined]);
    // The address goes on as the browser sent it, for saves.py to check (%2F is no folder to nginx).
    toSaves.length = 0;
    for (const p of ['/games/saves/nes/a%2Fb.srm', '/games/saves/snes/Pok%C3%A9mon%20Red.state']) await ask('GET', p, { token: 'good' });
    assert.deepEqual(toSaves.map(s => s.url), ['/games/saves/nes/a%2Fb.srm', '/games/saves/snes/Pok%C3%A9mon%20Red.state']);
    // GET and PUT only.
    toSaves.length = 0;
    for (const method of ['POST', 'DELETE', 'PATCH']) {
      r = await ask(method, SAVE, { token: 'good', data: Buffer.from('x') });
      assert.equal(r.status, 403, method);
    }
    assert.equal(toSaves.length, 0);
    // Up to 16 MB a save: nginx checks it before access.sh is asked (and in /_account too).
    const MB16 = 16 * 1024 * 1024;
    r = await ask('PUT', SAVE, { token: 'good', data: Buffer.alloc(MB16, 1) });
    assert.equal(r.status, 204, '16 MB is allowed');
    assert.equal(toSaves.at(-1).n, MB16);
    const asked = toAccess.length;
    r = await ask('PUT', SAVE, { token: 'good', data: Buffer.alloc(MB16 + 1, 1) });
    assert.equal(r.status, 413, 'one byte more is not');
    assert.equal(toSaves.length, 1);
    assert.equal(toAccess.length, asked);
    // access.sh is asked with a GET, without the save.
    assert.ok(toAccess.length >= 8);
    for (const a of toAccess) assert.deepEqual([a.method, a.url, a.n, a.headers['content-length']], ['GET', '/check/account', 0, undefined]);
    assert.ok(toAccess.some(a => /Token="good"/.test(a.headers.authorization)), 'with the sign-in');
  } finally {
    ngx.kill('SIGQUIT');
    await new Promise(r => ngx.once('exit', r));
    access.close();
    saves.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
