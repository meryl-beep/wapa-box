// Games (PLAN 2.10a): old console games in the browser, with EmulatorJS (GPL-3; libretro cores
// built for WebAssembly). install.sh --with-games puts a pinned EmulatorJS and a few cores on the
// server; admins put the games in GAMES_DIR (/srv/media/games), one folder per system, with box
// art beside each game as a picture of the same name (Zelda.sfc, Zelda.png). nginx lists them
// for signed-in accounts as JSON (autoindex), from /games/list/ and /games/list/<system>/, and
// sends the files from /games/file/<system>/<name>. wapa-box never ships games or BIOS files.
// The game itself runs in a frame (games/play.html), so the emulator's own keys, gamepads and
// full screen stay inside it, and leaving the page stops it. Its saves are kept on the server
// for each account (games/saves.js, saves.py: PLAN 2.10b).
// Play on TV (PLAN 2.10d): at home, with the TV screen's launcher (tv-launch.py, PLAN 2.10c) behind
// nginx's /tv/, a game can play on the TV itself, in RetroArch. The Games pages offer it for the
// files the TV takes, say what's running there with a Stop button, and the first page has a row of
// the games this account played last (from its saves).
//   #/games                  the systems that have games, and Recently played
//   #/games/<system>         that system's games
//   #/games/<system>?play=<file>   playing one
// Adding games (admins who may use the server tools: two-factor, at home): drop the files on a
// Games page, or Add games. Each goes into its system's folder through the file manager's upload
// (files.js filesUpload, files.py's Games folder), which nginx lets only those admins use.

// dir is the folder in GAMES_DIR; core the EmulatorJS core install.sh fetches for it; ext the
// files that count as games there (zip and 7z: EmulatorJS unpacks them); tv the files the TV's
// emulator takes, where that's fewer (tv-launch.py's SYSTEMS; tests/tvlaunch_test.py checks).
const GAME_SYSTEMS = [
  { dir: 'nes', name: 'NES', de: 'Famicom', core: 'fceumm', ext: ['nes', 'fds', 'unf', 'unif'] },
  { dir: 'snes', name: 'Super Nintendo', de: 'Super Famicom', core: 'snes9x', ext: ['sfc', 'smc', 'fig', 'swc', 'bs'] },
  { dir: 'gb', name: 'Game Boy', de: 'Spielknabe', core: 'gambatte', ext: ['gb'] },
  { dir: 'gbc', name: 'Game Boy Color', de: 'Farbe', core: 'gambatte', ext: ['gbc', 'gb'] },
  { dir: 'gba', name: 'Game Boy Advance', de: 'Fortschritt', core: 'mgba', ext: ['gba'] },
  { dir: 'megadrive', name: 'Mega Drive / Genesis', de: 'Mega Drive', core: 'genesis_plus_gx', ext: ['md', 'gen', 'smd', 'bin', '68k', 'sgd'] },
  { dir: 'n64', name: 'Nintendo 64', de: 'N64', core: 'mupen64plus_next', ext: ['n64', 'z64', 'v64'] },
  // A game on several files (.cue with .bin tracks) goes in one .zip; .chd and .pbp are one file.
  // On the TV, Beetle PSX reads .chd and .pbp only.
  { dir: 'psx', name: 'PlayStation', de: 'PS1', core: 'pcsx_rearmed', ext: ['chd', 'pbp', 'iso', 'img'], tv: ['chd', 'pbp'], bios: true },
];
const GAME_ARCHIVES = ['zip', '7z'];
const GAME_ART = ['png', 'jpg', 'jpeg', 'webp', 'gif'];
// PlayStation BIOS files, in the order they're picked: SCPH-5501 (USA) is what most guides name.
// Optional with pcsx_rearmed, which has its own stand-in, but some games need the real one.
const PSX_BIOS = ['scph5501.bin', 'scph5500.bin', 'scph5502.bin', 'scph1001.bin', 'scph7001.bin', 'scph101.bin'];
const gameSystem = dir => GAME_SYSTEMS.find(s => s.dir === dir);

const extOf = name => (/\.([^.]+)$/.exec(name)?.[1] || '').toLowerCase();
const stemOf = name => name.replace(/\.[^.]+$/, '');
// "Super_Mario_World_(USA).sfc" → "Super Mario World (USA)".
const gameTitle = name => stemOf(name).replace(/_/g, ' ').replace(/\s+/g, ' ').trim();

// nginx's autoindex JSON for a system's folder → { games: [{ file, title, art, size }], bios }.
// Pictures go with the game of the same name; BIOS files and anything else are left out.
function parseGameList(sys, entries) {
  const files = (Array.isArray(entries) ? entries : []).filter(e => e && e.type === 'file' && typeof e.name === 'string'
    && !e.name.startsWith('.') && !e.name.includes('/'));
  const art = {};
  for (const e of files) if (GAME_ART.includes(extOf(e.name))) art[stemOf(e.name).toLowerCase()] ??= e.name;
  const ok = [...sys.ext, ...GAME_ARCHIVES];
  const bios = sys.bios ? PSX_BIOS.map(b => files.find(e => e.name.toLowerCase() === b)).find(Boolean)?.name : null;
  const games = files
    .filter(e => ok.includes(extOf(e.name)) && !(sys.bios && PSX_BIOS.includes(e.name.toLowerCase())))
    .map(e => ({ file: e.name, title: gameTitle(e.name), art: art[stemOf(e.name).toLowerCase()] || null, size: e.size || 0 }))
    .sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base', numeric: true }));
  return { games, bios: bios || null };
}

// The root listing → the systems wapa-box knows that have a folder, in GAME_SYSTEMS's order.
const parseSystems = entries => GAME_SYSTEMS.filter(s => (Array.isArray(entries) ? entries : [])
  .some(e => e && e.type === 'directory' && e.name === s.dir));

const gameFileUrl = (dir, name) => `/games/file/${encodeURIComponent(dir)}/${encodeURIComponent(name)}`;
// What the player frame is told: the system, the file, and the BIOS when there is one.
const gamePlayUrl = (dir, name, bios) =>
  `${globalThis.WAPA_GAMES_PLAYER || 'games/play.html'}?${qs({ sys: dir, file: name, bios: bios || '' })}`;

// The player frame's settings for EmulatorJS (games/play.js), from its address. null when the
// address isn't a game wapa-box knows how to play. sys and saveName say where the game's saves
// are kept on the server (games/saves.js): /games/saves/<sys>/<saveName>.srm (and .state).
function gameConfig(search) {
  const o = new URLSearchParams(search);
  const sys = gameSystem(o.get('sys') || '');
  const file = o.get('file') || '';
  if (!sys || !file || file.includes('/') || file.startsWith('.') || ![...sys.ext, ...GAME_ARCHIVES].includes(extOf(file))) return null;
  const bios = o.get('bios') || '';
  return {
    core: sys.core,
    gameUrl: gameFileUrl(sys.dir, file),
    gameName: gameTitle(file),
    biosUrl: sys.bios && PSX_BIOS.includes(bios.toLowerCase()) ? gameFileUrl(sys.dir, bios) : '',
    sys: sys.dir,
    saveName: stemOf(file),
  };
}

// Server answers: JSON, or null when games aren't set up (nginx then answers with the app's own
// page) or the folder isn't there.
async function gamesGet(path) {
  const res = await fetch(path, { headers: { Authorization: authHeader(session?.token) }, signal: activeSignal });
  if (res.status === 401 && session) { logout(); throw new Error('Your session ended. Please sign in again.'); }
  if (!res.ok || !/json/.test(res.headers.get('Content-Type') || '')) return null;
  try { return await res.json(); } catch { return null; }
}

// Whether Games shows in the menu: asked once per page load.
let gamesState = null;
const gamesStatus = () => (gamesState ??= gamesGet('/games/list/').then(list => ({ ready: !!list, systems: parseSystems(list) }),
  () => { gamesState = null; return { ready: false, systems: [] }; }));

// Box art comes through fetch (it needs the sign-in header), a few at a time. Each picture is in
// its game's system folder (data-art-dir), or in dir.
function loadGameArt(root, dir) {
  const urls = [];
  const queue = [...root.querySelectorAll('[data-art]')];
  const next = async () => {
    const el = queue.shift();
    if (!el || !el.isConnected) return;
    try {
      const res = await fetch(gameFileUrl(el.dataset.artDir || dir, el.dataset.art), { headers: { Authorization: authHeader(session?.token) }, signal: activeSignal });
      if (res.ok) {
        const url = URL.createObjectURL(await res.blob());
        urls.push(url);
        el.style.backgroundImage = `url("${url}")`;
        el.classList.add('has-art');
      }
    } catch {}
    return next();
  };
  for (let i = 0; i < 4; i++) next();
  return () => urls.forEach(u => URL.revokeObjectURL(u));
}

// ---------- Play on TV (PLAN 2.10d) ----------
// The TV screen's launcher (tv-launch.py) behind nginx's /tv/, home only, for any signed-in
// account (the browser's own sign-in goes along). GET /tv/state answers 200 only where Play on TV
// can be used: set up, at home, and the TV screen running. Anything else (404, 502, no answer)
// hides every Play on TV control. POST /tv/play {system, file} starts a game (204), or answers 409
// while another runs unless "replace" is true; POST /tv/stop ends it. Refusals carry {"error"} in
// plain words, shown as they are.

const TV_POLL_MS = 5000;
// Whether the TV takes a game's file: the files the browser plays, or the system's tv list.
const tvTakes = (sys, file) => !!sys && (sys.tv || [...sys.ext, ...GAME_ARCHIVES]).includes(extOf(file));
// The signed-in account as nginx names it to the launcher (32 hex digits), for "started by you".
const gamesAccount = () => String(session?.userId || '').replace(/-/g, '').toLowerCase();

let tvReady = false;     // /tv/state answered 200 on the Games page open now
let tvGameOn = false;    // ...and said a game runs on the TV (remote.js: in TV mode, the pad is RetroArch's then)
let tvWatcher = null;    // the open Games page's look at the TV (gamesTvWatch)
let tvSending = false;   // a Play on TV request is on its way

// A request to the launcher: { status, data }, data being its JSON or null; status 0: no answer.
async function tvRequest(path, method = 'GET', body) {
  try {
    const res = await fetch(path, {
      method,
      headers: { Authorization: authHeader(session?.token), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });
    const data = /json/.test(res.headers.get('Content-Type') || '') ? await res.json().catch(() => null) : null;
    return { status: res.status, data };
  } catch {
    return { status: 0, data: null };
  }
}

// What went wrong: the launcher's own words when it gave some.
function tvProblem(r) {
  if (typeof r.data?.error === 'string' && r.data.error) return r.data.error;
  if (!r.status) return "The TV didn't answer.";
  if (r.status === 404) return 'Play on TV works at home only, with the TV screen and games both on.';
  if (r.status === 502) return "The TV screen isn't running right now.";
  return `The TV didn't take it (HTTP ${r.status}).`;
}

// "14:05", or "Mon 14:05" when it wasn't today.
function tvTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`;
}

// A question in the app's own dialog (system.js's sysConfirm); true for yes. no: '' for a message
// with OK only. The first button has the focus, so OK on a remote or A on a pad answers yes.
function gamesAsk({ head, title, text = '', yes = 'OK', no = 'Cancel' }) {
  return sysConfirm(`
    <form method="dialog" class="request-panel sys-confirm game-ask">
      <div class="login-head" aria-hidden="true"><span>Play on TV</span><span>${esc(head)}</span></div>
      <h2 class="headline-small">${esc(title)}</h2>
      ${text ? `<p class="body-medium">${esc(text)}</p>` : ''}
      <div class="actions">
        <button class="btn btn-filled state" type="submit" value="yes">${esc(yes)}</button>
        ${no ? `<button class="btn btn-tonal state" value="no">${esc(no)}</button>` : ''}
      </div>
    </form>`);
}

// Another game runs on the TV: whether to replace it. who: "<user> is playing <file> on the TV."
const tvAskReplace = who => gamesAsk({
  head: 'Replace',
  title: `${who.replace(/\s*Stop it first\.?$/, '')} Replace it?`,
  text: 'That game quits first, the way its own quit does, so what it saved itself is kept.',
  yes: 'Replace',
});

// Plays a game on the TV. A game already running there is replaced only once the person says so
// (the launcher's 409). Resolves true when the TV took it.
async function tvPlay(dir, file, replace = false) {
  if (tvSending) return false;
  tvSending = true;
  const title = gameTitle(file);
  snackbar(`Starting ${title} on the TV…`);
  try {
    let r = await tvRequest('/tv/play', 'POST', replace ? { system: dir, file, replace: true } : { system: dir, file });
    if (r.status === 409) {
      let who = r.data?.error || '';
      if (!/ on the TV\./.test(who)) {
        const st = (await tvRequest('/tv/state')).data;
        who = st?.running ? `${st.user} is playing ${st.file} on the TV.` : 'Another game is playing on the TV.';
      }
      if (!await tvAskReplace(who)) return false;
      r = await tvRequest('/tv/play', 'POST', { system: dir, file, replace: true });
    }
    if (r.status === 204) {
      if (tvOn()) tvGameOn = true;   // RetroArch covers this screen now, and has the pad
      snackbar(`${title} is playing on the TV.`);
      return true;
    }
    await gamesAsk({ head: 'Problem', title: `Couldn't play ${title} on the TV`, text: tvProblem(r), no: '' });
    return false;
  } finally {
    tvSending = false;
    tvWatcher?.look();
  }
}

// From a game's own page (playing in the browser): the game moves to the TV. The browser's game is
// left first, so its last save goes to the server as it closes (games/play.js), and the TV starts
// from it. Asks first when another game runs on the TV, before leaving anything.
async function gamesMoveToTv(dir, file) {
  if (tvSending) return;
  const st = await tvRequest('/tv/state');
  let replace = false;
  if (st.data?.running) {
    if (!await tvAskReplace(`${st.data.user} is playing ${st.data.file} on the TV.`)) return;
    replace = true;
  }
  if (routeCount > 1) history.back();
  else location.hash = `#/games/${dir}`;
  // The browser game's last save is on its way to the server: a moment for it to arrive.
  await new Promise(res => setTimeout(res, 1000));
  await tvPlay(dir, file, replace);
}

// A Games page's look at the TV: /tv/state now, then every 5 seconds while the page is shown, and at
// once when this window gets the focus back (as when a game on the TV quits and the browser is
// uncovered). The Play on TV controls ([data-tv-ctl]) show only while it answers 200; the strip
// (#tv-now, read out politely by screen readers) says what's running, with Stop.
function gamesTvWatch(root) {
  const live = root.querySelector('#tv-now');
  let timer = 0, seq = 0, shown = '', stopped = false, refocus = false;

  async function look() {
    const n = ++seq;
    clearTimeout(timer);
    const r = await tvRequest('/tv/state');
    if (stopped || n !== seq) return;   // left, or a newer look is on its way
    const st = r.status === 200 && typeof r.data?.running === 'boolean' ? r.data : null;
    tvReady = !!st;
    tvGameOn = !!st?.running;
    root.querySelectorAll('[data-tv-ctl]').forEach(el => { el.hidden = !st; });
    nowPlaying(st?.running ? st : null);
    // Where Play on TV is not there (away from home, not set up), it is asked less often.
    if (!document.hidden) timer = setTimeout(look, st ? TV_POLL_MS : TV_POLL_MS * 6);
  }

  // The strip, drawn again only when the game changes (so Stop keeps the focus, and a screen
  // reader hears it start and end once).
  function nowPlaying(game) {
    const key = game ? `${game.system}/${game.file}/${game.started}` : '';
    if (!live || key === shown) return;
    const was = shown;
    shown = key;
    const lost = refocus || live.contains(document.activeElement);
    refocus = false;
    if (!game) {
      live.innerHTML = was ? '<p class="sr">The game on the TV has ended.</p>' : '';
      // The remote's place was Stop: it goes to the page's first game, or its Back button.
      if (lost) (root.querySelector('.card') || root.querySelector('[data-back]'))?.focus({ preventScroll: true });
      return;
    }
    const sys = gameSystem(game.system);
    const title = gameTitle(game.file);
    const mine = game.user_id === gamesAccount();
    const at = tvTime(game.started);
    live.innerHTML = `
      <div class="tv-now">
        ${px('tv', 'px-lg')}
        <div class="tv-now-text">
          <p class="tv-now-label">On the TV<span class="de" lang="de" aria-hidden="true"> · Fernseher</span></p>
          <p class="tv-now-title">${esc(title)}</p>
          <p class="tv-now-meta">${esc(sys?.name || game.system)} · started by ${esc(mine ? 'you' : game.user)}${at ? ` at ${esc(at)}` : ''}</p>
        </div>
        <button class="btn btn-tonal state tv-stop" type="button" aria-label="Stop ${esc(title)} on the TV">
          <span class="material-symbols-sharp" aria-hidden="true">stop</span>Stop</button>
      </div>`;
    const stop = live.querySelector('.tv-stop');
    stop.onclick = async () => {
      const yes = await gamesAsk({
        head: 'Stop',
        title: `Stop ${title} on the TV?`,
        text: `${mine ? 'You' : game.user} started it${at ? ` at ${at}` : ''}. It quits the way RetroArch's own quit does, so what the game saved itself is kept.`,
        yes: 'Stop',
      });
      if (!yes || !stop.isConnected) return;
      refocus = true;
      stop.disabled = true;
      stop.lastChild.textContent = 'Stopping…';
      const r = await tvRequest('/tv/stop', 'POST');
      if (r.status !== 204) {
        refocus = false;
        await gamesAsk({ head: 'Problem', title: "Couldn't stop the game", text: tvProblem(r), no: '' });
        if (stop.isConnected) { stop.disabled = false; stop.lastChild.textContent = 'Stop'; stop.focus(); }
      }
      look();
    };
  }

  const onShow = () => { if (document.hidden) clearTimeout(timer); else look(); };
  document.addEventListener('visibilitychange', onShow);
  window.addEventListener('focus', look);
  const watch = {
    look,
    stop() {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onShow);
      window.removeEventListener('focus', look);
      tvReady = false;
      tvGameOn = false;
      if (tvWatcher === watch) tvWatcher = null;
    },
  };
  tvWatcher = watch;
  look();
  return watch;
}

// Play on TV on a Games page: the watch, and the clicks on its controls ([data-tv-play] in a
// game's tile). With the TV gone since, a card in TV mode plays in the browser, as its link says.
function gamesTv(root) {
  root.addEventListener('click', e => {
    const el = e.target.closest('[data-tv-play]');
    const tile = el?.closest('[data-file]');
    if (!tile || !tvReady) return;
    e.preventDefault();
    tvPlay(tile.dataset.sys, tile.dataset.file);
  });
  return gamesTvWatch(root);
}

// A game's card, and its Play on TV choice when the TV takes the file (hidden until /tv/state
// answers). Phones and computers: the card plays in the browser, and Play on TV is the button
// under it. TV mode: the card plays on the TV (a TV tag on it says so), and Play in browser is
// the button under it.
function gameTile(sys, g, support = extOf(g.file).toUpperCase()) {
  const href = `#/games/${sys.dir}?${qs({ play: g.file })}`;
  const tv = tvTakes(sys, g.file);
  const onTv = tv && tvOn();
  const alt = !tv ? ''
    : onTv ? `<a class="btn btn-small btn-tonal state game-alt" href="${href}" data-tv-ctl hidden aria-label="Play ${esc(g.title)} in the browser">Play in browser</a>`
    : `<button class="btn btn-small btn-tonal state game-alt" type="button" data-tv-play data-tv-ctl hidden aria-label="Play ${esc(g.title)} on the TV">
        <span class="material-symbols-sharp" aria-hidden="true">tv</span>Play on TV</button>`;
  return `
    <div class="game-tile" data-sys="${esc(sys.dir)}" data-file="${esc(g.file)}">
      <a class="card state card-poster card-game" href="${href}"${onTv ? ' data-tv-play' : ''}>
        <div class="media game-art"${g.art ? ` data-art="${esc(g.art)}" data-art-dir="${esc(sys.dir)}"` : ''}>${px('cartridge', 'px-xl')}
          ${onTv ? '<span class="tag-new tag-tv" data-tv-ctl hidden>TV<span class="sr"> (plays on the TV)</span></span>' : ''}</div>
        <div class="card-text"><div class="title">${esc(g.title)}</div><div class="support">${esc(support)}</div></div>
      </a>${alt}
    </div>`;
}

// ---------- Recently played ----------

// The newest save of each game (in-game saves and save states; .bak copies left out), newest first,
// matched to the games still in the folders. saves: saves.py's list [{ system, file, when }];
// lists: { <dir>: parseGameList's answer } for the systems in it. → [{ sys, game, when }], max of them.
function recentGames(saves, lists, max = 8) {
  const newest = new Map();
  for (const s of Array.isArray(saves) ? saves : []) {
    const m = typeof s?.file === 'string' && typeof s.system === 'string' && /^(.+)\.(srm|state)$/.exec(s.file);
    if (!m) continue;
    const key = `${s.system}/${m[1]}`;
    const when = Number(s.when) || 0;
    if (!newest.has(key) || newest.get(key).when < when) newest.set(key, { dir: s.system, stem: m[1], when });
  }
  const out = [];
  for (const r of [...newest.values()].sort((a, b) => b.when - a.when)) {
    const sys = gameSystem(r.dir);
    const game = sys && lists?.[r.dir]?.games?.find(g => stemOf(g.file) === r.stem);
    if (game) out.push({ sys, game, when: r.when });
    if (out.length >= max) break;
  }
  return out;
}

// The row on the first Games page, once the saves and those systems' lists answer. It stays
// hidden when there are no saves, or the saves service doesn't answer.
function gamesRecent(el, systems) {
  let stopArt = () => {};
  let stopped = false;
  (async () => {
    const saves = await gamesGet('/games/saves/').catch(() => null);
    if (stopped || !Array.isArray(saves) || !saves.length) return;
    const dirs = [...new Set(saves.map(s => s?.system))].filter(d => systems.some(s => s.dir === d));
    const lists = {};
    await Promise.all(dirs.map(d => gamesGet(`/games/list/${d}/`)
      .then(list => { if (list) lists[d] = parseGameList(gameSystem(d), list); }, () => {})));
    const recent = recentGames(saves, lists);
    if (stopped || !recent.length || !el.isConnected) return;
    el.innerHTML = `${heading('Recently played', 'cartridge', 'Zuletzt gespielt')}
      <div class="carousel game-row">${recent.map(r =>
        gameTile(r.sys, r.game, `${r.sys.name} · ${ago(new Date(r.when * 1000))}`)).join('')}</div>`;
    el.querySelectorAll('[data-tv-ctl]').forEach(c => { c.hidden = !tvReady; });
    el.hidden = false;
    stopArt = loadGameArt(el);
  })();
  return () => { stopped = true; stopArt(); };
}

// ---------- Adding games ----------

// Which system's folder a file goes in. here: the system page it was dropped on, or null for the
// first Games page. Returns { dir }, { ask: [dirs] } (a .zip or .7z: any system), or { why }.
function romTarget(name, here) {
  const ext = extOf(name);
  if (!ext || name.startsWith('.') || /[\/\\]/.test(name)) return { why: "isn't a game file" };
  if (PSX_BIOS.includes(name.toLowerCase())) return { dir: 'psx' };
  if (here) {
    const sys = gameSystem(here);
    if (!sys) return { why: "isn't a game file" };
    return [...sys.ext, ...GAME_ARCHIVES, ...GAME_ART].includes(ext) ? { dir: here } : { why: `isn't a ${sys.name} game` };
  }
  if (GAME_ART.includes(ext)) return { why: "is a picture: drop box art on its system's page" };
  if (GAME_ARCHIVES.includes(ext)) return { ask: GAME_SYSTEMS.map(s => s.dir) };
  // .gb plays on both Game Boys: it goes with the first.
  const takes = GAME_SYSTEMS.filter(s => s.ext.includes(ext)).map(s => s.dir);
  if (!takes.length) return { why: "isn't a game wapa-box plays" };
  return { dir: takes[0] };
}

// The Add games button, and dropping files anywhere on the page. Shown only when the file manager
// answers (an admin with two-factor, at home) and has the Games folder. done(): show the new list.
function gamesAdd(root, here, done) {
  let stopped = false;
  let busy = false;
  (async () => {
    const r = await filesRequest('roots', {});
    const games = r.status === 200 ? (r.data?.roots || []).find(x => x.kind === 'games') : null;
    if (stopped || !games || !root.isConnected) return;
    const bar = document.createElement('div');
    bar.className = 'actions games-add';
    bar.innerHTML = `
      <button class="btn btn-tonal btn-small state" type="button" id="games-add">
        <span class="material-symbols-sharp" aria-hidden="true">upload</span><span>Add games</span></button>
      <input type="file" id="games-pick" multiple hidden>
      <p class="body-medium muted games-add-status" id="games-add-status" role="status">Or drop game files on this page.</p>`;
    root.querySelector('h1')?.after(bar);
    const status = (text, tone = '') => { const el = bar.querySelector('#games-add-status'); el.textContent = text; el.dataset.tone = tone; };
    const pick = bar.querySelector('#games-pick');
    bar.querySelector('#games-add').onclick = () => { if (!busy) pick.click(); };
    pick.onchange = () => { const list = [...pick.files]; pick.value = ''; add(list); };
    const over = on => root.classList.toggle('games-drop-on', on);
    root.addEventListener('dragover', e => { if (busy || !e.dataTransfer?.types?.includes('Files')) return; e.preventDefault(); over(true); });
    root.addEventListener('dragleave', e => { if (!root.contains(e.relatedTarget)) over(false); });
    root.addEventListener('drop', e => {
      over(false);
      if (!e.dataTransfer?.files?.length) return;
      e.preventDefault();
      if (!busy) add([...e.dataTransfer.files]);
    });

    // A .zip or .7z could be any system's: asked once for all of them.
    async function askSystem(names) {
      const yes = await sysConfirm(`
        <form method="dialog" class="request-panel sys-confirm">
          <div class="login-head" aria-hidden="true"><span>Games</span><span>Which system</span></div>
          <h2 class="headline-small">Which system ${names.length === 1 ? 'is this game' : 'are these games'} for?</h2>
          <p class="body-medium">${names.map(esc).join(', ')}</p>
          <label class="field"><span>System</span><select name="sys" class="select">${GAME_SYSTEMS.map(s =>
            `<option value="${s.dir}">${esc(s.name)}</option>`).join('')}</select></label>
          <div class="actions">
            <button class="btn btn-filled state" type="submit" value="yes">Add</button>
            <button class="btn btn-tonal state" value="no">Cancel</button>
          </div>
        </form>`);
      return yes ? sysDialog.querySelector('[name="sys"]')?.value || null : null;
    }

    async function add(files) {
      const plan = [];
      const skipped = [];
      for (const f of files) {
        const t = romTarget(f.name, here);
        const why = t.why || fileNameWhy(f.name);
        if (why) skipped.push(`${f.name} ${t.why ? why : `: ${why}`}`);
        else plan.push({ file: f, dir: t.dir || null });
      }
      const open = plan.filter(x => !x.dir);
      if (open.length) {
        const dir = await askSystem(open.map(x => x.file.name));
        if (!dir) return;
        open.forEach(x => { x.dir = dir; });
      }
      if (skipped.length) snackbar(`Left out: ${skipped.join('; ')}.`);
      if (!plan.length) return;
      busy = true;
      bar.querySelector('#games-add').disabled = true;
      let n = 0;
      const total = plan.reduce((t, x) => t + x.file.size, 0);
      let before = 0;
      for (const x of plan) {
        const problem = await filesUpload({ root: games.id, path: x.dir, name: x.file.name, size: x.file.size }, x.file, {
          progress: f => status(`Adding ${x.file.name}: ${total ? Math.floor(((before + f * x.file.size) / total) * 100) : 100}% of ${plan.length} file${plan.length === 1 ? '' : 's'}`),
          stopped: () => stopped,
        });
        before += x.file.size;
        if (stopped) return;
        if (problem) snackbar(`${x.file.name}: ${problem}`);
        else n++;
      }
      busy = false;
      bar.querySelector('#games-add').disabled = false;
      // The page is drawn again with the new games, so the outcome goes in a snackbar.
      if (n) { snackbar(`Added ${n} game file${n === 1 ? '' : 's'}.`); gamesState = null; done(); }
      else status('Nothing was added.', 'bad');
    }
  })();
  return () => { stopped = true; };
}

// ---------- The pages ----------

async function gamesPage(view, dir, query) {
  const head = (title, kicker) => `
    ${dir ? backButton : ''}
    <p class="kicker">// ${esc(kicker)}</p>
    <h1 class="headline-large">${esc(title)}</h1>`;
  // What's playing on the TV (gamesTvWatch fills it while Play on TV can be used from here).
  const strip = '<div class="tv-now-live" id="tv-now" aria-live="polite"></div>';
  const st = await gamesStatus();
  if (!st.ready) {
    view.innerHTML = `<div class="enter">${head('Games', 'Recreation · Spiele')}${emptyState('nosignal', 'Games are off',
      'Whoever runs this server can turn them on: sudo ./install.sh --with-games')}</div>`;
    return;
  }

  if (!dir) {
    view.innerHTML = `
      <div class="enter">
        ${head('Games', 'Recreation · Spiele')}
        ${strip}
        <section class="section games-recent" id="games-recent" hidden></section>
        ${st.systems.length ? `<div class="grid game-systems">${st.systems.map(s => `
          <a class="card state card-system" href="#/games/${s.dir}">
            <div class="media game-art">${px('gamepad', 'px-xl')}</div>
            <div class="card-text"><div class="title">${esc(s.name)}</div><div class="support" lang="de">${esc(s.de)}</div></div>
          </a>`).join('')}</div>`
        : emptyState('gamepad', 'No games yet', 'Put games in the server\'s games folder, one folder per system (nes, snes, gb, gbc, gba, megadrive, n64, psx). Admins can drop them on this page at home.')}
      </div>`;
    const root = view.querySelector('.enter');
    const tv = gamesTv(root);
    const stopRecent = gamesRecent(root.querySelector('#games-recent'), st.systems);
    const stopAdd = gamesAdd(root, null, () => route());
    cleanup = () => { tv.stop(); stopRecent(); stopAdd(); };
    return;
  }

  const sys = gameSystem(dir);
  const list = sys ? await gamesGet(`/games/list/${dir}/`) : null;
  if (!sys || !list) {
    view.innerHTML = `<div class="enter">${head('Games', 'Recreation · Spiele')}${emptyState('nosignal', 'No such system', `wapa-box plays ${GAME_SYSTEMS.map(s => s.name).join(', ')}.`)}</div>`;
    return;
  }
  const { games, bios } = parseGameList(sys, list);
  const play = new URLSearchParams(query).get('play');
  const game = play && games.find(g => g.file === play);

  if (game) {
    view.innerHTML = `
      <div class="enter game-play">
        ${head(game.title, `Recreation · ${sys.name}`)}
        <div class="game-frame">
          <iframe id="game-frame" title="${esc(game.title)}" src="${esc(gamePlayUrl(dir, game.file, bios))}"
            allow="fullscreen; gamepad; autoplay"></iframe>
        </div>
        ${tvTakes(sys, game.file) ? `<div class="actions game-acts">
          <button class="btn btn-tonal state" type="button" id="game-tv" data-tv-ctl hidden>
            <span class="material-symbols-sharp" aria-hidden="true">tv</span>Play on TV instead</button></div>` : ''}
        ${strip}
        <p class="body-medium muted section-note">Keyboard: arrows, Z X A S, Enter (Start), V (Select). A gamepad works once you press a button.
          Saves and save states are kept on the server, for your account. The emulator's menu is at the bottom of the game.</p>
      </div>`;
    const root = view.querySelector('.enter');
    const frame = view.querySelector('#game-frame');
    frame.addEventListener('load', () => frame.focus());
    root.querySelector('#game-tv')?.addEventListener('click', () => gamesMoveToTv(dir, game.file));
    const tv = gamesTvWatch(root);
    // The frame sends the game's last save on its way out (games/play.js), before it goes.
    cleanup = () => { try { frame.contentWindow?.wapaGameLeave?.(); } catch {} frame.src = 'about:blank'; frame.remove(); tv.stop(); };
    return;
  }

  view.innerHTML = `
    <div class="enter">
      ${head(sys.name, `Recreation · ${sys.de}`)}
      ${strip}
      ${games.length ? `<div class="grid game-grid">${games.map(g => gameTile(sys, g)).join('')}</div>`
      : emptyState('cartridge', 'No games here yet', `Put ${sys.name} games in the server's games folder, in ${dir}/.`)}
      ${sys.bios && !bios && games.length ? '<p class="body-medium muted section-note">No PlayStation BIOS found (scph5501.bin): most games run without it, a few need it.</p>' : ''}
      ${sys.tv && games.some(g => !tvTakes(sys, g.file)) ? `<p class="body-medium muted section-note" data-tv-ctl hidden>On the TV, ${esc(sys.name)} games need to be ${sys.tv.map(e => `.${e}`).join(' or ')} files; the others play in the browser only.</p>` : ''}
    </div>`;
  const root = view.querySelector('.enter');
  const tv = gamesTv(root);
  const stopArt = loadGameArt(root, dir);
  const stopAdd = gamesAdd(root, dir, () => route());
  cleanup = () => { tv.stop(); stopArt(); stopAdd(); };
}
