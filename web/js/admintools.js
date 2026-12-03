// Server tools (#/tools): changes to the server itself, for Jellyfin admins with two-factor on,
// from home only. Packages (decision D4: Arch's official repositories only, never the AUR):
// search, installed, orphans, install, remove, and clearing old packages from the cache. Files
// (#/tools?files): the media and download folders, in files.js. Shares and Backups: nastools.js.
// Drives (#/tools?drives): new drives set up, or used as they are, in drivetools.js.
// Bluetooth (#/tools?bluetooth): controllers, remotes and more paired with the server, in bttools.js.
// Network (#/tools?network): the server's Wi-Fi, in wifitools.js.
// VPN (#/tools?vpn): the VPN for downloads, on and off, and its config, in vpntools.js.
// Minecraft (#/tools?minecraft, in minecraft.js): only when the server has it (install.sh
// --with-minecraft); otherwise no trace.
// The work happens in system-trigger.sh on the server, one action at a time, and every action
// goes in the server tools' log, which this page and the System page show. nginx and the sign-in
// service refuse everyone else (nginx.conf, /_admin_tools); the page only explains why.

const TOOLS_POLL_MS = 2000;
const TOOLS_IDLE_POLL_MS = 15000;
const TOOLS_SHOWN = 300;   // rows in a list at most; the filter finds the rest
// The same patterns system-trigger.sh checks (it checks again; these only spare a round trip).
const PKG_NAME_RE = /^[a-z0-9@_+][a-z0-9@._+-]{0,99}$/;
const PKG_TERM_RE = /^[A-Za-z0-9][A-Za-z0-9@._+-]{0,63}$/;
const pkgNameOk = name => typeof name === 'string' && PKG_NAME_RE.test(name);
// A search as typed: spaces around it go; inside, it must be one word of the allowed characters.
const pkgTerm = text => { const t = String(text ?? '').trim(); return PKG_TERM_RE.test(t) ? t : ''; };

const TOOLS_ACTIONS = {
  install: ['Installing', 'Install'], remove: ['Removing', 'Remove'],
  'remove-orphans': ['Removing orphans', 'Remove orphans'], clean: ['Cleaning the package cache', 'Clean cache'],
  search: ['Searching', 'Search'], backup: ['Backing up the settings', 'Back up now'],
  move: ['Moving', 'Move'], 'delete forever': ['Deleting for good', 'Delete'], 'empty trash': ['Emptying the trash', 'Empty trash'],
  'mc-backup': ['Backing up the Minecraft world', 'Back up'], 'mc-update': ['Updating the Minecraft server', 'Update'],
  'vpn-on': ['Turning the VPN for downloads on', 'Turn on'], 'vpn-off': ['Turning the VPN for downloads off', 'Turn off'],
  'vpn-remove': ['Removing the VPN for downloads', 'Remove'],
  'drive-setup': ['Setting up the drive', 'Set up'], 'drive-adopt': ['Setting up the drive', 'Use it'],
  'drive-remove': ['Stopping the drive', 'Stop using'], 'drive-free-old': ['Freeing the old copies on', 'Delete'],
  'bt-setup': ['Setting up Bluetooth', 'Set up'], 'bt-scan': ['Looking for Bluetooth devices', 'Look'],
  'bt-pair': ['Pairing', 'Pair'], 'bt-connect': ['Connecting', 'Connect'], 'bt-disconnect': ['Disconnecting', 'Disconnect'],
  'bt-forget': ['Forgetting', 'Forget'],
};

// Why the page can't be used, from the first answer's status and /auth/2fa ({enabled, admin}),
// or null when it can. link: show the way to Settings → Sign-in security.
function toolsGate(status, twofa) {
  if (status === 200) return null;
  if (status === 0) return { icon: 'nosignal', title: "The server isn't answering", text: 'Try again in a moment.' };
  if (status === 404) {
    return { icon: 'wrench', title: 'Server tools work from home only',
      text: "Open wapa-box on the home network to use them. If you are at home, this install is older: run sudo ./install.sh on the server to add them." };
  }
  if (twofa && twofa.admin === false) {
    return { icon: 'idcard', title: 'Server tools are for admins', text: 'Ask whoever runs this server to make your Jellyfin account an administrator.' };
  }
  if (twofa && twofa.admin && !twofa.enabled) {
    return { icon: 'idcard', title: 'Turn on two-factor first', link: true,
      text: 'Server tools change the server itself, so they need an admin account with two-factor sign-in. Turn it on in Settings, under Sign-in security, then come back.' };
  }
  return { icon: 'idcard', title: 'Server tools are for admins with two-factor on', link: true,
    text: 'Sign in with an admin account that has two-factor on.' };
}

// The status line for the running or last action.
function jobLine(j) {
  if (!j || j.state === 'none' || !j.action) return { tone: '', text: 'Nothing has been run from here yet.' };
  const [doing] = TOOLS_ACTIONS[j.action] || [j.action];
  // A drive job's target is the request's parts joined with ":" (disk:key:name:...): the name says it.
  const target = /^drive-(setup|adopt)$/.test(j.action) && String(j.target || '').includes(':') ? j.target.split(':')[2] : j.target;
  const what = target ? `${doing} ${target}` : doing;
  if (j.state === 'queued') return { tone: '', text: `${what}: starting…` };
  if (j.state === 'running') return { tone: '', text: `${what} (by ${j.by})…` };
  return { tone: j.state === 'failed' ? 'bad' : '', text: `${j.detail || j.state} · ${j.by}, ${typeof ago === 'function' ? ago(j.finished || j.started) : j.finished || j.started}` };
}
const jobBusy = j => j?.state === 'queued' || j?.state === 'running';

// The server tools' log (admin-tools.log), newest first, as list items.
function toolsLogHtml(entries, shown = 50) {
  if (!entries?.length) return '<p class="body-medium muted">Nothing has been done with the server tools yet.</p>';
  return `<ol class="sys-steps tools-log" aria-label="Server tools log">${entries.slice(0, shown).map(e => {
    const state = /^(failed|refused)/.test(e.result || '') ? 'failed' : e.result === 'started' ? 'running' : 'done';
    return `<li class="sys-step" data-state="${state}">
      <span class="sys-mark" aria-hidden="true">[${SYS_STEP_MARK[state]}]</span>
      <span class="sys-step-text"><b>${esc(e.action)}${e.target ? ` ${esc(e.target)}` : ''}</b><span>${esc(e.result)}</span><span class="muted">${esc(e.by)} · ${esc(ago(e.at))}</span></span>
    </li>`;
  }).join('')}</ol>`;
}

async function toolsTwofa() {
  const res = await fetch('/auth/2fa', { headers: { Authorization: authHeader(session?.token) }, cache: 'no-store' }).catch(() => null);
  return res?.ok ? res.json().catch(() => null) : null;
}

async function toolsPage(view, query = '') {
  const head = `
    <p class="kicker">// Maintenance · Server tools</p>
    <h1 class="headline-large">Server tools</h1>`;
  // The Minecraft tab is there only when the server says Minecraft is installed (asked alongside).
  const [first, mcFirst, away] = await Promise.all([sysRequest('/status/tools/job'),
    typeof mcSectionHtml === 'function' ? sysRequest('/status/tools/mc') : null, remoteState()]);
  // Away from home, a super admin who signed in again gets Packages; the other tools stay home-only.
  const atHome = !away || away.home;
  const mcOn = atHome && mcFirst?.status === 200 && mcFirst.data?.installed === true;
  if (first.status === 401 || first.status === 403) {
    const rg = remoteGate(away);
    if (rg) { remoteGateShow(view, head, rg, () => route()); return; }
  }
  const gate = toolsGate(first.status, first.status === 401 || first.status === 403 ? await toolsTwofa() : null);
  if (gate) {
    view.innerHTML = `<div class="enter">${head}${emptyState(gate.icon, gate.title, gate.text)}
      ${gate.link ? '<p class="body-medium section-note"><a href="#/settings">Settings → Sign-in security</a></p>' : ''}</div>`;
    return;
  }

  view.innerHTML = `
    <div class="enter">
      ${head}
      <p class="body-medium muted">${atHome ? 'For admins with two-factor on, from home.' : 'Away from home, only Packages works here; the other tools are for home.'} One action runs at a time, and each is written to the log below.</p>
      <div class="chips tools-tabs" role="group" aria-label="Server tools" id="tools-tabs"></div>
      <section class="sys-box" data-tools-tab="packages" aria-label="Packages" id="pkg-box">
        <div class="login-head" aria-hidden="true"><span>Packages</span><span>Official repositories</span></div>
        <p class="body-medium muted sys-note">
          Installs from Arch's official repositories (core, extra, multilib), never the AUR. Packages wapa-box
          needs can't be removed here. Installing doesn't update anything else; run all updates on the
          <a href="#/system">System page</a> now and then.
        </p>
        <form class="request-search" role="search" id="pkg-search">
          <span class="material-symbols-sharp" aria-hidden="true">search</span>
          <input name="q" type="search" maxlength="64" placeholder="Search packages" aria-label="Search packages" autocomplete="off" spellcheck="false">
          <button class="btn btn-filled btn-small state" type="submit">Search</button>
        </form>
        <div class="toolbar">
          <div class="chips" role="group" aria-label="Show">
            <button class="chip state" type="button" data-tab="search" aria-pressed="true">Search results</button>
            <button class="chip state" type="button" data-tab="installed" aria-pressed="false">Installed</button>
            <button class="chip state" type="button" data-tab="orphans" aria-pressed="false">Orphans</button>
          </div>
        </div>
        <div class="toolbar" id="pkg-tools"></div>
        <div class="dl-list" id="pkg-list" aria-live="polite"></div>
        <div class="actions">
          <button class="btn btn-tonal state" type="button" id="pkg-clean">
            <span class="material-symbols-sharp" aria-hidden="true">delete_sweep</span><span>Clean package cache</span>
          </button>
        </div>
        <p class="body-medium muted sys-note">Clean package cache keeps the two newest versions of each package (paccache -rk2), for going back.</p>
        <p class="body-medium sys-status" id="pkg-status" role="status"></p>
        <pre class="sys-log" id="pkg-log" tabindex="0" aria-label="Output" hidden></pre>
      </section>
      ${atHome ? '<section class="sys-box" data-tools-tab="files" aria-label="Files" id="files-box" hidden></section>' : ''}
      ${atHome && typeof nasSectionsHtml === 'function' ? nasSectionsHtml() : ''}
      ${atHome && typeof driveSectionHtml === 'function' ? driveSectionHtml() : ''}
      ${atHome && typeof btSectionHtml === 'function' ? btSectionHtml() : ''}
      ${atHome && typeof wifiSectionHtml === 'function' ? wifiSectionHtml() : ''}
      ${atHome && typeof vpnSectionHtml === 'function' ? vpnSectionHtml() : ''}
      ${mcOn ? mcSectionHtml() : ''}
      <section class="sys-box" aria-label="Server tools log">
        <div class="login-head" aria-hidden="true"><span>Log</span><span>admin-tools.log</span></div>
        <div id="tools-log"></div>
      </section>
    </div>`;

  remoteBarShow(view, away, 'tools', () => route());
  const page = view.querySelector('.enter');   // listeners go on it, so they leave with the page
  const list = $('#pkg-list');
  let tab = 'search';
  let results = null;      // search results, or null before a search
  let installed = null;    // { packages }
  let orphans = null;      // { orphans }
  let showAll = false;     // Installed: dependencies too
  let filter = '';
  let job = first.data;
  let lastId = job?.id;
  let stopped = false;
  let timer = null;
  let files = null;        // the Files box (files.js), made when first shown

  // A tab was shown (the tab bar is nastools.js's toolsTabs): Files starts when first shown.
  function showFiles(name) {
    history.replaceState(null, '', name === 'files' || name === 'vpn' || name === 'minecraft' ? `#/tools?${name}` : '#/tools');
    if (name === 'files' && !files && atHome) {
      files = filesBox($('#files-box'), { jobStarted(id, action, target) { started(id, action, target); } });
      files.showJob(job);
    }
  }

  const row = (p, { repo, desc, acts }) => `
    <div class="dl-row pkg-row" data-pkg="${esc(p.name)}">
      <div class="dl-head">
        ${repo ? `<span class="dl-state">${esc(repo)}</span>` : ''}
        <span class="dl-name">${esc(p.name)}</span>
        <span class="dl-pct">${esc(p.version || '')}</span>
      </div>
      <div class="dl-foot">
        <span class="dl-meta">${esc(desc || '')}</span>
        <span class="dl-acts">${acts}</span>
      </div>
      <dl class="facts pkg-info" hidden></dl>
    </div>`;
  const infoBtn = p => `<button class="btn btn-tonal btn-small state" type="button" data-info="${esc(p.name)}">Info</button>`;
  const busy = () => jobBusy(job);
  const actBtn = (kind, p, label) => `<button class="btn btn-${kind === 'install' ? 'filled' : 'tonal'} btn-small state" type="button"
    data-${kind}="${esc(p.name)}"${busy() ? ' disabled' : ''}>${label}</button>`;
  const removeBtn = p => p.protected
    ? '<button class="btn btn-tonal btn-small state" type="button" disabled title="wapa-box or the server needs it">Needed</button>'
    : actBtn('remove', p, 'Remove');

  function render() {
    page.querySelectorAll('[data-tab]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.tab === tab)));
    $('#pkg-tools').innerHTML = tab === 'installed' ? `
      <form class="request-search" role="search" id="pkg-filter">
        <span class="material-symbols-sharp" aria-hidden="true">filter_list</span>
        <input name="f" type="search" value="${esc(filter)}" maxlength="64" placeholder="Filter" aria-label="Filter installed packages" autocomplete="off" spellcheck="false">
      </form>
      <div class="chips"><button class="chip state" type="button" data-all aria-pressed="${showAll}">
        <span class="material-symbols-sharp chip-check" aria-hidden="true">check</span>Dependencies too</button></div>`
      : tab === 'orphans' && orphans?.orphans?.length ? `<div class="actions">${actBtn('orphans', { name: 'all' }, `Remove ${orphans.orphans.length} orphan${orphans.orphans.length === 1 ? '' : 's'}`)}</div>` : '';
    if (tab === 'search') {
      list.innerHTML = !results ? '<p class="body-medium muted">Search for a package by name or word, like htop or ffmpeg.</p>'
        : !results.length ? emptyState('search', 'Nothing found', 'Try another word. Only the official repositories are searched.')
        : results.slice(0, TOOLS_SHOWN).map(p => row(p, { repo: p.installed ? `${p.repo} · installed` : p.repo, desc: p.description,
          acts: infoBtn(p) + (!p.official ? '' : p.installed ? removeBtn({ ...p, protected: installed?.packages?.find(i => i.name === p.name)?.protected ?? false }) : actBtn('install', p, 'Install')) })).join('');
    } else if (tab === 'installed') {
      if (!installed) { list.innerHTML = '<p class="body-medium muted">Asking the server…</p>'; return; }
      const f = filter.toLowerCase();
      const shown = installed.packages.filter(p => (showAll || p.explicit) && (!f || p.name.includes(f)));
      list.innerHTML = (shown.length ? shown.slice(0, TOOLS_SHOWN).map(p => row(p, { repo: p.explicit ? '' : 'dependency', acts: infoBtn(p) + removeBtn(p) })).join('')
        : emptyState('search', 'Nothing matches', 'Try another filter.'))
        + (shown.length > TOOLS_SHOWN ? `<p class="body-medium muted">And ${shown.length - TOOLS_SHOWN} more; the filter finds them.</p>` : '');
    } else {
      if (!orphans) { list.innerHTML = '<p class="body-medium muted">Asking the server…</p>'; return; }
      list.innerHTML = orphans.orphans.length
        ? `<p class="body-medium muted">Installed as dependencies of something that has since gone, so nothing needs them now.</p>`
          + orphans.orphans.map(p => row(p, { acts: infoBtn(p) })).join('')
        : '<p class="body-medium muted">No orphans: every dependency is still needed.</p>';
    }
  }

  async function loadInstalled() {
    const r = await sysRequest('/status/tools/pkg/installed');
    if (stopped) return;
    installed = r.status === 200 ? r.data : { packages: [] };
    render();
  }
  async function loadOrphans() {
    const r = await sysRequest('/status/tools/pkg/orphans');
    if (stopped) return;
    orphans = r.status === 200 ? r.data : { orphans: [] };
    render();
  }
  async function search(text) {
    const term = pkgTerm(text);
    if (!term) { snackbar('Search with one word: letters, digits, and . _ + @ - only.'); return; }
    tab = 'search';
    list.innerHTML = '<p class="body-medium muted">Searching…</p>';
    const r = await sysRequest(`/status/tools/pkg/search/${encodeURIComponent(term)}`);
    if (stopped) return;
    results = r.status === 200 ? r.data.results : [];
    if (r.status !== 200) snackbar(r.data?.error || "The search didn't work.");
    render();
    refreshLog();
  }

  function showJob() {
    const l = jobLine(job);
    $('#pkg-status').textContent = l.text;
    $('#pkg-status').dataset.tone = l.tone;
    $('#pkg-clean').disabled = busy();
    files?.showJob(job);
    nas?.jobChanged(job);
    drives?.jobChanged(job);
    bt?.jobChanged(job);
    wifi?.jobChanged(job);
    mc?.jobChanged(job);
    vpn?.jobChanged(job);
    const log = $('#pkg-log');
    if (job?.log) {
      const atEnd = log.scrollTop + log.clientHeight >= log.scrollHeight - 8;
      log.innerHTML = job.log.replace(/\n$/, '').split('\n').map(sysLine).join('\n');
      log.hidden = false;
      if (atEnd) log.scrollTop = log.scrollHeight;
    }
  }

  async function refreshLog() {
    const r = await sysRequest('/status/tools/log');
    if (!stopped && r.status === 200) $('#tools-log').innerHTML = toolsLogHtml(r.data.entries);
  }

  async function poll() {
    if (stopped) return;
    const r = await sysRequest('/status/tools/job');
    if (stopped) return;
    if (r.status === 200) {
      const was = busy();
      job = r.data;
      showJob();
      // An action just ended: what's installed has changed.
      if ((was && !busy()) || (job.id && job.id !== lastId && !busy())) {
        lastId = job.id;
        installed = orphans = null;
        snackbar(job.detail || 'Done');
        files?.jobEnded(job);
        if (tab === 'installed') loadInstalled();
        if (tab === 'orphans') loadOrphans();
        if (results) results = null;
        render();
        refreshLog();
        loadInstalled();
      } else if (was !== busy()) render();
    }
    clearTimeout(timer);
    timer = setTimeout(poll, busy() ? TOOLS_POLL_MS : TOOLS_IDLE_POLL_MS);
  }

  // ask: { action, target, title, text, button } for the dialog first, or asked: true when the
  // caller has asked already.
  async function start(path, ask) {
    const yes = ask.asked || await sysConfirm(`
      <form method="dialog" class="request-panel sys-confirm">
        <div class="login-head" aria-hidden="true"><span>Server tools</span><span>Confirm</span></div>
        <h2 class="headline-small">${esc(ask.title)}</h2>
        <p class="body-medium">${esc(ask.text)}</p>
        <div class="actions">
          <button class="btn btn-filled state" type="submit" value="yes">${esc(ask.button)}</button>
          <button class="btn btn-tonal state" value="no">Cancel</button>
        </div>
      </form>`);
    if (!yes || stopped) return;
    const r = await sysRequest(path, 'POST');
    if (r.status !== 202) {
      snackbar(r.data?.error || "That didn't start.");
      logError('tools', r.data?.error || `${path}: HTTP ${r.status}`);
      refreshLog();
      return;
    }
    started(r.data.id, ask.action, ask.target);
  }
  // An action started (here, or in the Files box): follow it.
  function started(id, action, target) {
    job = { ...job, id, state: 'queued', action, target, by: session?.name, detail: '', log: '' };
    lastId = null;
    showJob();
    render();
    clearTimeout(timer);
    timer = setTimeout(poll, 600);
  }

  page.addEventListener('click', async e => {
    const b = e.target.closest('button');
    if (!b || b.disabled) return;
    if (b.dataset.tab) {
      tab = b.dataset.tab;
      render();
      if (tab === 'installed' && !installed) loadInstalled();
      if (tab === 'orphans' && !orphans) loadOrphans();
    } else if ('all' in b.dataset) {
      showAll = !showAll;
      render();
    } else if (b.dataset.info) {
      const box = b.closest('.pkg-row').querySelector('.pkg-info');
      if (!box.hidden) { box.hidden = true; return; }
      const r = await sysRequest(`/status/tools/pkg/info/${encodeURIComponent(b.dataset.info)}`);
      if (stopped) return;
      if (r.status !== 200) { snackbar(r.data?.error || "Couldn't get the package's details."); return; }
      const keep = ['Description', 'Version', 'Repository', 'URL', 'Depends On', 'Required By', 'Installed Size', 'Download Size', 'Install Date', 'Install Reason'];
      box.innerHTML = r.data.fields.filter(([k]) => keep.includes(k)).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')
        + (r.data.protected ? '<dt>Here</dt><dd>wapa-box or the server needs it, so it can\'t be removed here.</dd>' : '');
      box.hidden = false;
    } else if (b.dataset.install && pkgNameOk(b.dataset.install)) {
      const n = b.dataset.install;
      start(`/status/tools/pkg/install/${n}`, { action: 'install', target: n, button: 'Install', title: `Install ${n}?`,
        text: 'It installs from the official repositories, with whatever it needs. It runs on the server, so you can leave this page.' });
    } else if (b.dataset.remove && pkgNameOk(b.dataset.remove)) {
      const n = b.dataset.remove;
      start(`/status/tools/pkg/remove/${n}`, { action: 'remove', target: n, button: 'Remove', title: `Remove ${n}?`,
        text: 'It removes the package, its settings files, and the dependencies nothing else needs (pacman -Rns). pacman stops if something installed still needs it.' });
    } else if (b.dataset.orphans) {
      start('/status/tools/pkg/remove-orphans', { action: 'remove-orphans', button: 'Remove', title: 'Remove the orphans?',
        text: `${orphans.orphans.map(o => o.name).join(', ')}: nothing installed needs these now.` });
    } else if (b.id === 'pkg-clean') {
      start('/status/tools/pkg/clean', { action: 'clean', button: 'Clean', title: 'Clean the package cache?',
        text: 'Deletes downloaded packages except the two newest versions of each. The page says how much space it freed.' });
    }
  });
  $('#pkg-search').onsubmit = e => { e.preventDefault(); search(e.target.q.value); };
  page.addEventListener('input', e => {
    if (e.target.name !== 'f') return;
    filter = e.target.value.trim();
    const at = e.target.selectionStart;
    render();
    const f = $('#pkg-filter input');
    f.focus();
    f.setSelectionRange(at, at);
  });
  page.addEventListener('submit', e => { if (e.target.id === 'pkg-filter') e.preventDefault(); });

  // Shares and Backups (nastools.js), and the tabs over the sections (#/tools?files opens Files).
  const nas = typeof nasMount === 'function' && atHome ? nasMount(page, { start, busy, refreshLog }) : null;
  const vpn = typeof vpnMount === 'function' && atHome ? vpnMount(page, { start, busy, refreshLog }) : null;
  const drives = typeof driveMount === 'function' && atHome ? driveMount(page, { start, busy, refreshLog }) : null;
  const bt = typeof btMount === 'function' && atHome ? btMount(page, { start, busy, refreshLog }) : null;
  const wifi = typeof wifiMount === 'function' && atHome ? wifiMount(page, { busy, refreshLog }) : null;
  const mc = mcOn ? mcMount(page, { start, busy, refreshLog, status: mcFirst.data }) : null;
  if (query === 'files' || query === 'vpn' || query === 'drives' || query === 'bluetooth' || query === 'network' || (query === 'minecraft' && mc)) { try { sessionStorage.setItem('wapa-tools-tab', query); } catch {} }
  if (typeof toolsTabs === 'function') toolsTabs(page, tab => { nas?.show(tab); drives?.show(tab); bt?.show(tab); wifi?.show(tab); vpn?.show(tab); mc?.show(tab); showFiles(tab); });
  cleanup = () => { stopped = true; clearTimeout(timer); sysDialog?.close(); nas?.close(); drives?.close(); bt?.close(); wifi?.close(); vpn?.close(); mc?.close(); files?.stop(); };
  render();
  showJob();
  loadInstalled();
  await Promise.all([poll(), refreshLog()]);
}

if (typeof module !== 'undefined') {
  module.exports = { pkgNameOk, pkgTerm, toolsGate, jobLine, jobBusy, PKG_NAME_RE, PKG_TERM_RE };
}
