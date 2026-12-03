// Starts EmulatorJS in the Games page's frame (play.html?sys=<system>&file=<name>[&bios=<name>]).
// Everything comes from this server: EmulatorJS and its cores from /emulatorjs/ (install.sh), the
// game and BIOS from /games/file/, which wants the account's sign-in. EmulatorJS fetches those
// itself, so its requests there get the sign-in header added here. nginx's Content-Security-Policy
// for this page lets it connect to this server only: no core from EmulatorJS's CDN, no update
// check, no netplay server.
// Saves go to the server, for the signed-in account (saves.js, PLAN 2.10b), through EmulatorJS
// 4.2.3's own hooks (its data/loader.js, data/src/emulator.js and data/src/GameManager.js):
//   saveDatabaseLoaded   its save folder (/data/saves, kept in IndexedDB) is ready, before the
//                        game starts: it's made this account's (gameSavesOwn)
//   start                the game runs with this browser's save: the server's goes in instead when
//                        it's newer (getSaveFilePath, loadSaveFiles, then restart), or this
//                        browser's goes to the server
//   saveSaveFiles        the game's save, as EmulatorJS wrote it out (asked every 10 seconds here,
//                        and on the way out): sent when it changed
//   saveState, loadState the Save State and Load State buttons: to and from the server, instead
//                        of a download
// When the server's saves can't be reached, the game runs all the same and says its saves stay in
// this browser this time.

(() => {
  const problem = text => {
    const p = document.getElementById('problem');
    p.textContent = text;
    p.hidden = false;
  };
  const cfg = gameConfig(location.search);
  if (!cfg) return problem("This isn't a game wapa-box can play.");
  if (!session?.token) return problem('Sign in to wapa-box first.');

  // The sign-in header for this server's game files only, on EmulatorJS's own requests.
  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    open.call(this, method, url, ...rest);
    const u = new URL(url, location.href);
    if (u.origin === location.origin && u.pathname.startsWith('/games/file/')) {
      this.setRequestHeader('Authorization', authHeader(session.token));
    }
  };

  // Saves through the page around this frame when there is one: it stays when the game is left,
  // so a save sent on the way out still arrives.
  let send = window.fetch.bind(window);
  try { if (parent !== window && typeof parent.fetch === 'function') send = parent.fetch.bind(parent); } catch {}
  const emu = () => window.EJS_emulator;
  const note = text => { try { emu()?.displayMessage(text, 6000); } catch {} };
  const saves = gameSaveKeeper(cfg, send, note);
  let leaving = false;
  // EmulatorJS writes the game's save out, and hands it to saveSaveFiles (below).
  const flush = () => { try { if (emu()?.started) emu().gameManager.saveSaveFiles(); } catch {} };
  const leave = () => { leaving = true; flush(); };
  window.wapaGameLeave = leave;   // games.js calls it before it removes this frame
  addEventListener('pagehide', leave);
  // EmulatorJS writes the save out itself as the page unloads (its own listener, added after this one).
  addEventListener('beforeunload', () => { leaving = true; });

  async function startSaves() {
    const gm = emu()?.gameManager;
    if (!gm) return;
    let path = '', local = null;
    try {
      path = gm.getSaveFilePath() || '';
      if (path && gm.FS.analyzePath(path).exists) local = gm.FS.readFile(path);
    } catch {}
    const server = await saves.begin(local);
    if (server) {
      try {
        if (!path) throw new Error('no save file');
        // As EmulatorJS's own Load Save button does it; then a restart, so the game reads the save
        // from the start, as it would from a cartridge.
        let d = '';
        for (const part of path.split('/').slice(1, -1)) { d += `/${part}`; try { gm.FS.mkdir(d); } catch {} }
        try { gm.FS.unlink(path); } catch {}
        gm.FS.writeFile(path, server);
        gm.loadSaveFiles();
        gm.restart();
      } catch {
        saves.stop();
        note("The server's save couldn't be loaded: this time, saves stay in this browser.");
      }
    }
    setInterval(() => { if (!leaving && emu()?.started && !emu().paused) flush(); }, 10000);
  }

  Object.assign(window, {
    EJS_player: '#game',
    EJS_pathtodata: '/emulatorjs/data/',
    EJS_core: cfg.core,
    EJS_gameUrl: cfg.gameUrl,
    EJS_gameName: cfg.gameName,
    EJS_biosUrl: cfg.biosUrl,
    EJS_startOnLoaded: true,
    EJS_threads: false,
    EJS_color: '#e0141e',
    EJS_backgroundColor: '#070505',
    EJS_language: 'en-US',
    EJS_disableAutoLang: false,
    EJS_Buttons: { netplay: false },
    // 'ready' comes just after EmulatorJS is made, long before its save folder is ready.
    EJS_ready: () => {
      emu().on('saveDatabaseLoaded', FS => { try { gameSavesOwn(FS, '/data/saves', gameSaveAccount()); } catch {} });
      emu().on('saveSaveFiles', bytes => saves.store(bytes, leaving));
    },
    EJS_onGameStart: () => { startSaves(); },
    EJS_onSaveState: ({ state }) => {
      saves.saveState(state).then(where => note(where === 'server' ? 'State saved on the server'
        : "The server didn't answer: this state is kept until you leave the game"));
    },
    EJS_onLoadState: () => {
      saves.loadState().then(({ bytes, from }) => {
        if (!bytes) return note(from === 'none' ? 'No saved state yet' : "The server didn't answer, so there's no state to load");
        try { emu().gameManager.loadState(bytes); note('State loaded'); } catch { note("That state couldn't be loaded"); }
      });
    },
  });

  // In TV mode the remote's Back (Backspace) leaves the game, as on every other page: the keys
  // go to this frame, so the page around it never sees them.
  document.addEventListener('keydown', e => {
    let tv = false;
    try { tv = parent !== window && parent.document.documentElement.dataset.tv === 'on'; } catch {}
    if (tv && e.key === 'Backspace' && !e.target.closest?.('input, textarea')) {
      e.preventDefault();
      parent.history.back();
    }
  }, true);

  const s = document.createElement('script');
  s.src = '/emulatorjs/data/loader.js';
  s.onerror = () => problem("EmulatorJS isn't installed on this server: sudo ./install.sh --with-games");
  document.body.appendChild(s);
})();
