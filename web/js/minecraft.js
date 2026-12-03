// Server tools, Minecraft tab (#/tools?minecraft, admintools.js): the Minecraft server install.sh
// --with-minecraft sets up. The tab is there only when the server says Minecraft is installed
// (GET /status/tools/mc answers {installed: true}); without it the page shows nothing of Minecraft.
// Like the rest of the page: for admins with two-factor on, from home only, every action in the
// server tools' log. The work is in minecraft.sh on the server, through system-trigger.sh; these
// patterns are the same ones it checks (it checks again).

const MC_NAME_RE = /^[A-Za-z0-9_]{1,16}$/;
const MC_BACKUP_RE = /^minecraft-world-[0-9]{8}-[0-9]{6}\.tar\.zst$/;
const MC_POLL_MS = 10000;
const MC_LOG_POLL_MS = 5000;
const mcNameOk = n => typeof n === 'string' && MC_NAME_RE.test(n);
const mcBackupNameOk = n => typeof n === 'string' && MC_BACKUP_RE.test(n);

// What's wrong with a console command, or '' (one line, at most 256 characters; a leading / is fine).
function mcCmdProblem(cmd) {
  const c = String(cmd ?? '').trim().replace(/^\//, '');
  if (!c) return 'Type a command, like list or say hello.';
  if (c.length > 256) return 'A command is at most 256 characters.';
  if (/[\x00-\x1f\x7f]/.test(c)) return 'A command is one line.';
  return '';
}
// What's wrong with the message of the day, or ''.
function mcMotdProblem(m) {
  if (typeof m !== 'string' || m.length > 120) return 'The message of the day is at most 120 characters.';
  if (/[\x00-\x1f\x7f\p{Zl}\p{Zp}]/u.test(m)) return 'The message of the day is one line.';
  return '';
}

// The server's state in a few words, from GET /status/tools/mc.
function mcStateLine(st) {
  if (!st) return { tone: '', text: 'Asking the server…' };
  if (st.state === 'active' && st.online) return { tone: '', text: 'Running' };
  if (st.state === 'active' || st.state === 'activating') return { tone: '', text: 'Starting… (players can join in a minute)' };
  if (st.state === 'deactivating') return { tone: '', text: 'Stopping… (saving the world)' };
  if (st.state === 'failed') return { tone: 'bad', text: 'Stopped after a failure. Its log: journalctl -u wapa-box-minecraft' };
  return { tone: '', text: st.eula ? 'Stopped' : "Not started: Mojang's EULA isn't accepted yet" };
}
// Ticks per second (Paper: the last 1, 5, and 15 minutes; 20 is full speed), or the time per tick.
function mcPerfLine(st) {
  if (Array.isArray(st?.tps) && st.tps.length) return `${st.tps.map(n => Number(n).toFixed(1)).join(' · ')} ticks a second (20 is full speed)`;
  if (typeof st?.mspt === 'number') return `${st.mspt.toFixed(1)} ms a tick (under 50 keeps full speed)`;
  return '';
}
const mcSoftware = st => `${st.software === 'vanilla' ? "Minecraft's own server" : 'Paper'} ${st.version || ''}${st.build ? ` · build ${st.build}` : ''}`;
// The settings form's values, as the JSON the server takes: only what changed.
function mcChanges(before, now) {
  const out = {};
  for (const k of ['motd', 'difficulty', 'gamemode', 'maxPlayers', 'viewDistance', 'whitelist', 'pvp']) {
    if (now[k] !== undefined && now[k] !== null && now[k] !== before?.[k]) out[k] = now[k];
  }
  return out;
}

function mcSectionHtml() {
  return `
      <section class="sys-box" data-tools-tab="minecraft" aria-label="Minecraft" hidden>
        <div class="login-head" aria-hidden="true"><span>Minecraft</span><span id="mc-kicker">Java edition</span></div>
        <div id="mc-body" aria-live="polite"><p class="body-medium muted">Asking the server…</p></div>
      </section>`;
}

// ctx: { start(path, ask) for a long action (admintools.js), busy(), refreshLog(), status (the first answer) }.
// Returns { show(tab), jobChanged(job), close() }, like nasMount.
function mcMount(page, ctx) {
  let st = ctx.status || null;   // GET /status/tools/mc
  let tab = 'console';           // the tab's own chips: console, players, settings, backups
  let props = null;              // GET /status/tools/mc/props
  let players = null;            // GET /status/tools/mc/players
  let backups = null;            // GET /status/tools/mc/backups
  let update = null;             // GET /status/tools/mc/update-check
  let logLines = null;
  let job = null;                // the running or last server tools action, when it's a Minecraft one
  let answer = '';
  let shown = false;
  let closed = false;
  let timer = null;
  let logTimer = null;
  let lastKey = null;
  const box = () => page.querySelector('#mc-body');
  const running = () => st?.state === 'active' && st?.online;

  async function post(path, body, type) {
    const headers = { Authorization: authHeader(session?.token) };
    if (body !== undefined) headers['Content-Type'] = type || 'text/plain; charset=utf-8';
    const res = await fetch(path, { method: 'POST', headers, body, cache: 'no-store' }).catch(() => null);
    if (!res) return { status: 0, data: null };
    const data = (res.headers.get('content-type') || '').includes('json') ? await res.json().catch(() => null) : null;
    return { status: res.status, data };
  }
  async function act(path, body, type) {
    const r = await post(path, body, type);
    const ok = r.status >= 200 && r.status < 300;
    if (ok) snackbar(r.data?.detail || 'Done');
    else { snackbar(r.data?.error || "That didn't work."); logError('tools', r.data?.error || `${path}: HTTP ${r.status}`); }
    ctx.refreshLog();
    return ok ? (r.data || {}) : null;
  }
  const askYes = (title, text, button) => sysConfirm(`
      <form method="dialog" class="request-panel sys-confirm">
        <div class="login-head" aria-hidden="true"><span>Minecraft</span><span>Confirm</span></div>
        <h2 class="headline-small">${esc(title)}</h2>
        <p class="body-medium">${esc(text)}</p>
        <div class="actions">
          <button class="btn btn-filled state" type="submit" value="yes">${esc(button)}</button>
          <button class="btn btn-tonal state" value="no">Cancel</button>
        </div>
      </form>`);

  // ---------- Loading ----------

  async function loadStatus() {
    const r = await sysRequest('/status/tools/mc');
    if (closed) return;
    if (r.status === 200 && r.data?.installed) st = r.data;
    renderTop();
    if (tab === 'players' || tab === 'settings') renderPanel();
  }
  async function load(what) {
    const r = await sysRequest(`/status/tools/mc/${what}`);
    if (closed) return;
    const data = r.status === 200 ? r.data : { error: r.data?.error || "The server didn't answer." };
    if (what === 'props') props = data;
    if (what === 'players') players = data;
    if (what === 'backups') backups = data;
    if (what === 'log') logLines = r.status === 200 ? r.data.lines : null;
    renderPanel();
  }
  function poll() {
    clearTimeout(timer);
    if (closed || !shown) return;
    timer = setTimeout(async () => { await loadStatus(); poll(); }, MC_POLL_MS);
  }
  function pollLog() {
    clearTimeout(logTimer);
    if (closed || !shown || tab !== 'console') return;
    logTimer = setTimeout(async () => { await load('log'); pollLog(); }, MC_LOG_POLL_MS);
  }

  // ---------- Rendering ----------

  function render() {
    const b = box();
    if (!b) return;
    b.innerHTML = `
      <div id="mc-top"></div>
      <div class="toolbar">
        <div class="chips" role="group" aria-label="Minecraft">
          ${[['console', 'Console'], ['players', 'Players'], ['settings', 'Settings'], ['backups', 'Backups']].map(([id, label]) =>
            `<button class="chip state" type="button" data-mc-tab="${id}" aria-pressed="${tab === id}">${label}</button>`).join('')}
        </div>
      </div>
      <div id="mc-panel"></div>`;
    renderTop();
    renderPanel();
  }
  function renderTop() {
    const top = page.querySelector('#mc-top');
    if (!top || !st) return;
    const kicker = page.querySelector('#mc-kicker');
    if (kicker) kicker.textContent = mcSoftware(st);
    const line = mcStateLine(st);
    const perf = mcPerfLine(st);
    const host = st.addresses?.[0] || location.hostname || 'this server';
    const busy = ctx.busy();
    const on = st.state === 'active' || st.state === 'activating';
    top.innerHTML = `
      <p class="body-medium sys-status" id="mc-state" role="status" data-tone="${line.tone}">${esc(line.text)}</p>
      ${st.eula ? '' : `<p class="body-medium sys-note"><b>Mojang's EULA isn't accepted</b>, so the server doesn't start. Read it at
        <a href="https://aka.ms/MinecraftEULA" target="_blank" rel="noopener noreferrer">aka.ms/MinecraftEULA</a>; if you agree, run
        <code>sudo ./install.sh --accept-minecraft-eula</code> on the server.</p>`}
      <dl class="facts" id="mc-facts">
        <dt>Server</dt><dd>${esc(mcSoftware(st))}</dd>
        <dt>Players</dt><dd>${running() ? `${esc(st.count)} of ${esc(st.max ?? '?')}${st.players?.length ? `: ${esc(st.players.join(', '))}` : ''}` : '—'}</dd>
        ${perf ? `<dt>Speed</dt><dd>${esc(perf)}</dd>` : ''}
        <dt>Memory</dt><dd>${on && st.memory?.used ? `${esc(nasBytes(st.memory.used))} in use · ` : ''}${esc(st.memory?.setting || '')} for the game</dd>
        <dt>Join at</dt><dd>${esc(host)}${location.hostname && location.hostname !== host ? ` (or ${esc(location.hostname)})` : ''}, port ${esc(st.port || 25565)}</dd>
        <dt>Friends outside</dt><dd>${st.outside ? 'on: the port is open to everyone' : 'off: the home network only'}${st.firewall === 'on' ? '' : " (wapa-box's firewall is off)"}</dd>
        <dt>World</dt><dd>${esc(st.dir || '')}</dd>
      </dl>
      <div class="actions">
        <button class="btn btn-filled btn-small state" type="button" data-mc-svc="start"${on || busy || !st.eula ? ' disabled' : ''}>
          <span class="material-symbols-sharp" aria-hidden="true">play_arrow</span><span>Start</span></button>
        <button class="btn btn-tonal btn-small state" type="button" data-mc-svc="stop"${!on || busy ? ' disabled' : ''}>
          <span class="material-symbols-sharp" aria-hidden="true">stop</span><span>Stop</span></button>
        <button class="btn btn-tonal btn-small state" type="button" data-mc-svc="restart"${!on || busy || !st.eula ? ' disabled' : ''}>
          <span class="material-symbols-sharp" aria-hidden="true">restart_alt</span><span>Restart</span></button>
      </div>`;
  }
  const notRunning = what => `<p class="body-medium muted sys-note">Start the server to ${what}.</p>`;
  function renderPanel() {
    const p = page.querySelector('#mc-panel');
    if (!p) return;
    page.querySelectorAll('[data-mc-tab]').forEach(c => c.setAttribute('aria-pressed', String(c.dataset.mcTab === tab)));
    if (tab === 'console') p.innerHTML = consoleHtml();
    if (tab === 'players') p.innerHTML = playersHtml();
    if (tab === 'settings') p.innerHTML = settingsHtml();
    if (tab === 'backups') p.innerHTML = backupsHtml();
    const log = p.querySelector('#mc-log');
    if (log) log.scrollTop = log.scrollHeight;
  }
  function consoleHtml() {
    return `
      <pre class="sys-log mc-console" id="mc-log" tabindex="0" aria-label="The server's log">${logLines === null ? 'Asking the server…'
        : logLines.length ? logLines.map(l => esc(l)).join('\n') : 'Nothing in the log yet.'}</pre>
      <form class="mc-form" id="mc-cmd" autocomplete="off">
        <label class="field"><span>Command</span><input name="cmd" maxlength="257" spellcheck="false" autocapitalize="none" placeholder="say Dinner's ready"${running() ? '' : ' disabled'}></label>
        <button class="btn btn-filled state" type="submit"${running() ? '' : ' disabled'}>Send</button>
      </form>
      ${answer ? `<pre class="sys-log mc-answer" id="mc-answer" aria-label="The server's answer">${esc(answer)}</pre>` : ''}
      ${running() ? '<p class="body-medium muted sys-note">Commands go to the server as an operator would type them (whitelist, op, say, time set day…). Each is written to the server tools\' log.</p>' : notRunning('send it commands')}`;
  }
  function playersHtml() {
    if (!players) return '<p class="body-medium muted">Asking the server…</p>';
    if (players.error) return `<p class="body-medium sys-status" data-tone="bad">${esc(players.error)}</p>`;
    const dis = running() && !ctx.busy() ? '' : ' disabled';
    const row = (name, meta, acts) => `
      <div class="dl-row mc-player" data-player="${esc(name)}">
        <div class="dl-head"><span class="dl-name">${esc(name)}</span></div>
        <div class="dl-foot"><span class="dl-meta">${esc(meta)}</span><span class="dl-acts">${acts}</span></div>
      </div>`;
    const btn = (what, label) => `<button class="btn btn-tonal btn-small state" type="button" data-mc-player="${what}"${dis}>${label}</button>`;
    const isOp = n => players.ops.some(o => o.name.toLowerCase() === n.toLowerCase());
    return `
      ${running() ? '' : notRunning('change who may play')}
      <h3 class="title-medium">Online now</h3>
      <div class="dl-list" id="mc-online">${players.online.length ? players.online.map(n => row(n, isOp(n) ? 'operator' : 'playing',
        btn('kick', 'Kick') + (isOp(n) ? '' : btn('op', 'Make operator')))).join('') : '<p class="body-medium muted">Nobody is playing.</p>'}</div>
      <h3 class="title-medium">Whitelist</h3>
      <p class="body-medium muted sys-note">With the whitelist on, only these players can join. Use their Minecraft (Java) names.</p>
      <div class="dl-list" id="mc-whitelist">${players.whitelist.length ? players.whitelist.map(n => row(n, isOp(n) ? 'operator' : '',
        btn('whitelist-remove', 'Remove'))).join('') : '<p class="body-medium muted">Nobody yet.</p>'}</div>
      <form class="mc-form" id="mc-wl-add" autocomplete="off">
        <label class="field"><span>Player name</span><input name="name" maxlength="16" spellcheck="false" autocapitalize="none" pattern="[A-Za-z0-9_]{1,16}"${dis}></label>
        <button class="btn btn-filled state" type="submit"${dis}>Add to the whitelist</button>
      </form>
      <h3 class="title-medium">Operators</h3>
      <div class="dl-list" id="mc-ops">${players.ops.length ? players.ops.map(o => row(o.name, `level ${o.level}`, btn('deop', 'Remove operator'))).join('')
        : '<p class="body-medium muted">No operators. Operators can run every command in the game.</p>'}</div>`;
  }
  function settingsHtml() {
    if (!props) return '<p class="body-medium muted">Asking the server…</p>';
    if (props.error) return `<p class="body-medium sys-status" data-tone="bad">${esc(props.error)}</p>`;
    const opt = (list, v) => list.map(([k, label]) => `<option value="${k}"${k === v ? ' selected' : ''}>${label}</option>`).join('');
    const pvp = typeof st?.pvp === 'boolean' ? st.pvp : null;
    return `
      <form id="mc-props" autocomplete="off">
        <div class="setting-grid">
          <label class="field-row"><span>Message of the day</span><input class="pick" name="motd" maxlength="120" value="${esc(props.motd)}"></label>
          <label class="field-row"><span>Difficulty</span><select class="pick" name="difficulty">${opt([['peaceful', 'Peaceful'], ['easy', 'Easy'], ['normal', 'Normal'], ['hard', 'Hard']], props.difficulty)}</select></label>
          <label class="field-row"><span>Game mode for new players</span><select class="pick" name="gamemode">${opt([['survival', 'Survival'], ['creative', 'Creative'], ['adventure', 'Adventure'], ['spectator', 'Spectator']], props.gamemode)}</select></label>
          <label class="field-row"><span>Max players</span><input class="pick" name="maxPlayers" type="number" min="1" max="1000" value="${esc(props.maxPlayers)}"></label>
          <label class="field-row"><span>View distance (chunks)</span><input class="pick" name="viewDistance" type="number" min="3" max="32" value="${esc(props.viewDistance)}"></label>
        </div>
        <div class="chips" role="group" aria-label="Rules">
          <button class="chip state" type="button" data-mc-flag="whitelist" aria-pressed="${!!props.whitelist}">
            <span class="material-symbols-sharp chip-check" aria-hidden="true">check</span>Whitelist</button>
          <button class="chip state" type="button" data-mc-flag="pvp" aria-pressed="${!!pvp}"${pvp === null ? ' disabled title="Start the server to change it"' : ''}>
            <span class="material-symbols-sharp chip-check" aria-hidden="true">check</span>PvP</button>
        </div>
        <p class="body-medium muted sys-note">Difficulty, game mode, the whitelist, and PvP change at once while the server runs; the message of the
          day, max players, and view distance at its next restart. PvP is kept in the world, so the server has to be running to change it.</p>
        <div class="actions"><button class="btn btn-filled state" type="submit">Save</button></div>
      </form>
      <h3 class="title-medium">Friends outside</h3>
      <p class="body-medium muted sys-note">Off, only the home network can join. On, wapa-box's firewall lets anyone reach port ${esc(st?.port || 25565)}; you
        also forward that port on your router to this server yourself (wapa-box never changes the router). The whitelist keeps strangers out.</p>
      <div class="chips"><button class="chip state" type="button" id="mc-outside" aria-pressed="${!!st?.outside}">
        <span class="material-symbols-sharp chip-check" aria-hidden="true">check</span>Friends outside can join</button></div>`;
  }
  function backupsHtml() {
    const dis = ctx.busy() ? ' disabled' : '';
    const list = !backups ? '<p class="body-medium muted">Asking the server…</p>'
      : backups.error ? `<p class="body-medium sys-status" data-tone="bad">${esc(backups.error)}</p>`
      : `<dl class="facts"><dt>Folder</dt><dd>${esc(backups.dir)}</dd><dt>Kept</dt><dd>the newest ${esc(backups.keep)}</dd></dl>
        <div class="dl-list" id="mc-backups">${backups.backups.length ? backups.backups.map(b => `
          <div class="dl-row mc-backup" data-mc-backup="${esc(b.name)}">
            <div class="dl-head"><span class="dl-name">${esc(b.name)}</span><span class="dl-pct">${esc(nasBytes(b.size))}</span></div>
            <div class="dl-foot"><span class="dl-meta">${esc(typeof ago === 'function' ? ago(b.date) : b.date)}</span><span class="dl-acts">
              <button class="btn btn-tonal btn-small state" type="button" data-mc-backup-delete${dis}>Delete</button></span></div>
          </div>`).join('') : '<p class="body-medium muted">No world backups yet.</p>'}</div>`;
    const up = st?.software !== 'paper' ? '<p class="body-medium muted sys-note">Minecraft\'s own server has one build per version; a newer Minecraft comes with install.sh (MC_VERSION).</p>'
      : !update ? `<div class="actions"><button class="btn btn-tonal btn-small state" type="button" id="mc-update-check">Look for a newer Paper build</button></div>`
      : update.error ? `<p class="body-medium sys-status" data-tone="bad">${esc(update.error)}</p>`
      : update.newer ? `<p class="body-medium sys-status" id="mc-update-line">Paper ${esc(update.version)} build ${esc(update.newest)} is out (this is ${esc(update.build)}).</p>
          <div class="actions"><button class="btn btn-filled btn-small state" type="button" id="mc-update"${dis}>Update to build ${esc(update.newest)}</button></div>`
      : `<p class="body-medium sys-status" id="mc-update-line">Build ${esc(update.build)} is the newest Paper ${esc(update.version)}.</p>`;
    const j = job && typeof jobLine === 'function' ? jobLine(job) : null;
    return `
      <p class="body-medium muted sys-note">A world backup is one archive of the server's folder: the world, its settings, the whitelist, and plugins.
        Saving pauses while it's made, so players can keep playing. Only root can read it on the server. To restore one, see the wapa-box wiki, "Minecraft server".</p>
      ${j ? `<p class="body-medium sys-status" id="mc-job" role="status" data-tone="${j.tone}">${esc(j.text)}</p>` : ''}
      <div class="actions"><button class="btn btn-filled btn-small state" type="button" id="mc-backup-now"${dis}>
        <span class="material-symbols-sharp" aria-hidden="true">backup</span><span>Back up the world now</span></button></div>
      ${list}
      <h3 class="title-medium">Updates</h3>
      ${up}`;
  }

  // ---------- Clicks and forms ----------

  page.addEventListener('click', async e => {
    const b = e.target.closest('button');
    if (!b || b.disabled || !b.closest('#mc-body')) return;
    if (b.dataset.mcTab) {
      tab = b.dataset.mcTab;
      renderPanel();
      if (tab === 'console') { load('log'); pollLog(); }
      if (tab === 'players') load('players');
      if (tab === 'settings') load('props');
      if (tab === 'backups') load('backups');
    } else if (b.dataset.mcSvc) {
      const what = b.dataset.mcSvc;
      if (what !== 'start' && st?.count > 0 && !await askYes(what === 'stop' ? 'Stop the server?' : 'Restart the server?',
        `${st.count} player${st.count === 1 ? ' is' : 's are'} playing. The world is saved first, then they're disconnected.`, what === 'stop' ? 'Stop' : 'Restart')) return;
      b.disabled = true;
      await act(`/status/tools/mc/${what}`);
      setTimeout(loadStatus, 1500);
    } else if (b.dataset.mcPlayer) {
      const name = b.closest('[data-player]')?.dataset.player;
      const what = b.dataset.mcPlayer;
      if (!mcNameOk(name)) return;
      if (what === 'op' && !await askYes(`Make ${name} an operator?`, 'Operators can run every command in the game, including stopping the server.', 'Make operator')) return;
      b.disabled = true;
      await act(`/status/tools/mc/${what}/${name}`);
      load('players');
    } else if (b.dataset.mcFlag) {
      b.setAttribute('aria-pressed', String(b.getAttribute('aria-pressed') !== 'true'));
    } else if (b.id === 'mc-outside') {
      const on = !st?.outside;
      if (on && !await askYes('Let friends outside join?', `wapa-box's firewall will let anyone on the internet reach port ${st?.port || 25565}. To reach it, forward TCP port ${st?.port || 25565} on your router to ${st?.addresses?.[0] || 'this server'} yourself; wapa-box never changes the router. Keep the whitelist on.`, 'Let them in')) return;
      b.disabled = true;
      if (await act(`/status/tools/mc/outside/${on ? 'on' : 'off'}`)) { if (st) st.outside = on; }
      renderTop();
      renderPanel();
    } else if (b.id === 'mc-backup-now') {
      ctx.start('/status/tools/mc/backup', { action: 'mc-backup', button: 'Back up', title: 'Back up the world now?',
        text: 'It makes one archive of the Minecraft folder. Saving pauses while it runs; players can keep playing. It runs on the server, so you can leave this page.' });
    } else if ('mcBackupDelete' in b.dataset) {
      const name = b.closest('[data-mc-backup]')?.dataset.mcBackup;
      if (!mcBackupNameOk(name) || !await askYes('Delete this world backup?', `${name} is deleted from the server for good.`, 'Delete')) return;
      await act(`/status/tools/mc/backup-delete/${name}`);
      load('backups');
    } else if (b.id === 'mc-update-check') {
      b.disabled = true;
      const r = await sysRequest('/status/tools/mc/update-check');
      if (closed) return;
      update = r.status === 200 ? r.data : { error: r.data?.error || "PaperMC's site didn't answer. Try again later." };
      renderPanel();
    } else if (b.id === 'mc-update') {
      ctx.start('/status/tools/mc/update', { action: 'mc-update', button: 'Update', title: `Update Paper to build ${update.newest}?`,
        text: 'A world backup is made first. Then the new build is downloaded and checked, and the server restarts with it: players are disconnected for a minute.' });
    }
  });
  page.addEventListener('submit', async e => {
    const f = e.target;
    if (f.id === 'mc-cmd') {
      e.preventDefault();
      const problem = mcCmdProblem(f.cmd.value);
      if (problem) { snackbar(problem); return; }
      const cmd = f.cmd.value.trim().replace(/^\//, '');
      const r = await post('/status/tools/mc/cmd', cmd);
      if (closed) return;
      if (r.status === 200) { answer = `> ${cmd}\n${r.data?.detail || ''}`; f.cmd.value = ''; }
      else { answer = ''; snackbar(r.data?.error || "That didn't work."); }
      ctx.refreshLog();
      renderPanel();
      load('log');
      page.querySelector('#mc-cmd input')?.focus();
    } else if (f.id === 'mc-wl-add') {
      e.preventDefault();
      const name = f.name.value.trim();
      if (!mcNameOk(name)) { snackbar('Player names are 1 to 16 letters, digits, and _.'); return; }
      await act(`/status/tools/mc/whitelist-add/${name}`);
      load('players');
    } else if (f.id === 'mc-props') {
      e.preventDefault();
      const motdProblem = mcMotdProblem(f.motd.value);
      if (motdProblem) { snackbar(motdProblem); return; }
      const flag = k => { const c = f.querySelector(`[data-mc-flag="${k}"]`); return c && !c.disabled ? c.getAttribute('aria-pressed') === 'true' : null; };
      const now = { motd: f.motd.value, difficulty: f.difficulty.value, gamemode: f.gamemode.value,
        maxPlayers: Number(f.maxPlayers.value), viewDistance: Number(f.viewDistance.value), whitelist: flag('whitelist'), pvp: flag('pvp') };
      if (!Number.isInteger(now.maxPlayers) || now.maxPlayers < 1 || now.maxPlayers > 1000) { snackbar('Max players is a whole number from 1 to 1000.'); return; }
      if (!Number.isInteger(now.viewDistance) || now.viewDistance < 3 || now.viewDistance > 32) { snackbar('View distance is a whole number from 3 to 32.'); return; }
      const changes = mcChanges({ ...props, pvp: typeof st?.pvp === 'boolean' ? st.pvp : null }, now);
      if (!Object.keys(changes).length) { snackbar('Nothing changed.'); return; }
      if (await act('/status/tools/mc/props', JSON.stringify(changes), 'application/json')) {
        if ('pvp' in changes && st) st.pvp = changes.pvp;
        load('props');
      }
    }
  });

  render();
  return {
    show(id) {
      shown = id === 'minecraft';
      if (!shown) { clearTimeout(timer); clearTimeout(logTimer); return; }
      loadStatus();
      poll();
      if (tab === 'console') { load('log'); pollLog(); }
    },
    // Called on each look at the running or last action: a world backup or update that ended
    // changes the list, and the server.
    jobChanged(j) {
      const key = `${j?.id}|${j?.state}`;
      if (key === lastKey) return;
      const first = lastKey === null;
      lastKey = key;
      const ours = /^mc-/.test(j?.action || '');
      job = ours ? j : null;
      if (!first && ours && !jobBusy(j)) {
        backups = null;
        update = null;
        if (shown) { loadStatus(); if (tab === 'backups') load('backups'); }
      } else if (shown) {
        renderTop();
        if (tab === 'backups' || tab === 'players') renderPanel();
      }
    },
    close() { closed = true; clearTimeout(timer); clearTimeout(logTimer); },
  };
}

if (typeof module !== 'undefined') {
  module.exports = { mcNameOk, mcBackupNameOk, mcCmdProblem, mcMotdProblem, mcStateLine, mcPerfLine, mcChanges, MC_NAME_RE, MC_BACKUP_RE };
}
