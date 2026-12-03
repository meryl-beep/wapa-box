// Saves on the server (PLAN 2.10b), for the Games page's frame (play.html): the game's own save
// (.srm) and the emulator's save state (.state), kept per account by saves.py behind nginx's
// /games/saves/. The browser sends only its sign-in; nginx says whose saves they are. Nothing here
// knows EmulatorJS (play.js connects the two), so the preview's stand-in frame uses it as it is.
// When the server's saves can't be reached the game still runs: its saves then stay in this
// browser (in EmulatorJS's own storage), and go to the server the next time it answers.

const gameSaveUrl = (dir, file) => `/games/saves/${encodeURIComponent(dir)}/${encodeURIComponent(file)}`;
// The account, as saves.py and access.sh write it (32 hex digits), for this browser's records.
const gameSaveAccount = () => String(session?.userId || '').replace(/-/g, '').toLowerCase();

// A short fingerprint of a save, to tell whether it changed (plain HTTP has no crypto.subtle).
function gameSaveHash(bytes) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < bytes.length; i++) {
    h1 = Math.imul(h1 ^ bytes[i], 2654435761);
    h2 = Math.imul(h2 ^ bytes[i], 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${bytes.length}:${(h2 >>> 0).toString(36)}${(h1 >>> 0).toString(36)}`;
}

// What to do with the game's save as it starts, from the server's copy and this browser's (null
// when there's none), and the fingerprint of the last copy both had (synced; null if never):
//   'load'    the server's goes into the game: it's newer, or this browser has none
//   'upload'  this browser's goes to the server: the server has none, or still has the copy from
//             before this browser's last changes (they couldn't be sent then)
//   'keep'    nothing to do: they're the same, or there's no save at all
function gameSaveChoice(server, local, synced) {
  if (!server) return local ? 'upload' : 'keep';
  if (!local) return 'load';
  const s = gameSaveHash(server);
  if (s === gameSaveHash(local)) return 'keep';
  return s === synced ? 'upload' : 'load';
}

// EmulatorJS keeps each game's save in this browser too (its folder /data/saves, in IndexedDB),
// whoever plays. Before a game starts, that folder is made this account's: another account's
// saves are put aside in a hidden folder of their own (.wapa-<id>), and this account's come back
// from theirs. Saves from before they were kept per account go to whoever plays first.
// FS: Emscripten's file system, as EmulatorJS hands it over.
function gameSavesOwn(FS, dir, account) {
  const ID = /^[0-9a-f]{32}$/;
  if (!ID.test(account)) return;
  const mark = `${dir}/.wapa-account`;
  let owner = '';
  try { owner = String(FS.readFile(mark, { encoding: 'utf8' })).trim(); } catch {}
  if (owner === account) return;
  const names = d => { try { return FS.readdir(d).filter(n => n !== '.' && n !== '..'); } catch { return []; } };
  if (ID.test(owner)) {
    const away = `${dir}/.wapa-${owner}`;
    try { FS.mkdir(away); } catch {}
    for (const n of names(dir)) if (!n.startsWith('.')) { try { FS.rename(`${dir}/${n}`, `${away}/${n}`); } catch {} }
  }
  const mine = `${dir}/.wapa-${account}`;
  for (const n of names(mine)) { try { FS.rename(`${mine}/${n}`, `${dir}/${n}`); } catch {} }
  try { FS.rmdir(mine); } catch {}
  FS.writeFile(mark, account);
}

// One game's saves for the signed-in account, while it's played. send: fetch (the page around the
// frame's, so a save sent on the way out still arrives); note(text): tells the player.
function gameSaveKeeper(cfg, send, note) {
  const srmUrl = gameSaveUrl(cfg.sys, `${cfg.saveName}.srm`);
  const stateUrl = gameSaveUrl(cfg.sys, `${cfg.saveName}.state`);
  const auth = () => ({ Authorization: authHeader(session?.token) });
  // GET: the bytes, or null when there's none yet. PUT: stores them. Both throw when the server
  // can't be asked (no answer, the sign-in ended, or no saves service there).
  const get = async url => {
    const res = await send(url, { headers: auth(), cache: 'no-store' });
    if (res.status === 404) return null;
    if (res.status !== 200 || !/^application\/octet-stream/.test(res.headers.get('Content-Type') || '')) throw new Error(`saves: ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  };
  const put = async (url, bytes, keepalive) => {
    const res = await send(url, { method: 'PUT', headers: { ...auth(), 'Content-Type': 'application/octet-stream' }, body: bytes, cache: 'no-store', keepalive });
    if (res.status !== 204) throw new Error(`saves: ${res.status}`);
  };
  // This browser's record of the last copy the server and this browser both had, per account and game.
  const key = `${gameSaveAccount()}/${cfg.sys}/${cfg.saveName}`;
  const synced = () => (store.get('gameSaves') || {})[key] || null;
  const mark = h => { const all = store.get('gameSaves') || {}; all[key] = h; store.set('gameSaves', all); };

  const first = get(srmUrl);   // asked right away, while the emulator loads
  first.catch(() => {});
  let online = false;          // the server answered as the game started: changes go there
  let sent = null;             // the fingerprint of the last save sent (or loaded)
  let busy = false, queued = null, left = false, warned = false, heldState = null;

  // The game's save now: sent when it changed. leaving: the page is going away, so it goes at
  // once (with keepalive when it's small enough for that, 64 KB, so it outlives the page), and
  // nothing older waiting its turn goes after it.
  function storeSave(bytes, leaving = false) {
    if (leaving) { left = true; queued = null; } else if (left) return;
    if (!online || !bytes?.length) return;
    const h = gameSaveHash(bytes);
    if (h === sent) return;
    if (busy && !leaving) { queued = bytes; return; }
    sent = h;
    busy = true;
    put(srmUrl, bytes, leaving && bytes.length <= 60000).then(() => { mark(h); warned = false; }, () => {
      if (sent === h) sent = null;   // tried again with the next look
      if (!warned) { warned = true; note("Couldn't store the save on the server: it's in this browser for now."); }
    }).finally(() => {
      busy = false;
      if (queued) { const q = queued; queued = null; storeSave(q); }
    });
  }

  return {
    // The game started with local (this browser's save, or null). Resolves to the server's save
    // to load into the game, or null to keep what it has.
    async begin(local) {
      let server;
      try { server = await first; } catch {
        note("The server's saves didn't answer: this time, saves stay in this browser.");
        return null;
      }
      online = true;
      const choice = gameSaveChoice(server, local, synced());
      if (choice === 'load') { sent = gameSaveHash(server); mark(sent); return server; }
      if (choice === 'upload') storeSave(local);
      else if (local) { sent = gameSaveHash(local); mark(sent); }
      return null;
    },
    store: storeSave,
    // Nothing more goes to the server this time (the server's save couldn't be put into the game,
    // so the game's own would overwrite a newer one).
    stop() { online = false; },
    // The emulator's save state. While the server can't be reached, it's kept in this page until
    // the game is left. Resolves to where it went: 'server' or 'here'.
    async saveState(bytes) {
      try { await put(stateUrl, bytes, false); heldState = null; return 'server'; } catch { heldState = bytes; return 'here'; }
    },
    // Resolves to { bytes, from }: from 'here' (one the server didn't take, so the newest),
    // 'server', 'none' (no state yet), or 'offline' (the server didn't answer).
    async loadState() {
      if (heldState) return { bytes: heldState, from: 'here' };
      try {
        const bytes = await get(stateUrl);
        return { bytes, from: bytes ? 'server' : 'none' };
      } catch { return { bytes: null, from: 'offline' }; }
    },
  };
}
