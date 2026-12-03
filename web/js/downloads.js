// Downloads: Transmission's queue through the /tr/ proxy. nginx checks each request's Jellyfin
// sign-in before passing it on, so only people who can sign in to wapa-box see or change it.
// Uses Transmission's original RPC protocol, which every version from 2.x to 4.x accepts.

const TR = '/tr/';
const TR_FIELDS = ['id', 'name', 'status', 'percentDone', 'rateDownload', 'rateUpload', 'eta', 'sizeWhenDone',
  'leftUntilDone', 'peersConnected', 'error', 'errorString', 'addedDate', 'metadataPercentComplete'];
const TR_POLL_MS = 2000;
// Session settings the page shows and the Limits dialog changes.
const TR_SESSION_FIELDS = ['version', 'download-dir', 'alt-speed-enabled', 'alt-speed-down', 'alt-speed-up',
  'alt-speed-time-enabled', 'alt-speed-time-begin', 'alt-speed-time-end', 'alt-speed-time-day', 'speed-limit-down-enabled', 'speed-limit-down', 'speed-limit-up-enabled', 'speed-limit-up',
  'seedRatioLimited', 'seedRatioLimit', 'peer-limit-global', 'peer-limit-per-torrent',
  'dht-enabled', 'pex-enabled', 'lpd-enabled', 'utp-enabled'];

let trSessionId = '';

class TrError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

// Watch-only accounts may ask two fixed questions, at addresses of their own; the server sends
// Transmission the same request whatever the browser says (nginx.conf).
const TR_VIEW = { 'torrent-get': '/tr/view/list', 'session-get': '/tr/view/session' };
let trView = false;

async function tr(method, args = {}) {
  if (trView && !TR_VIEW[method]) throw new TrError('Your account can watch downloads, but not change them.', 403);
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(trView ? TR_VIEW[method] : TR, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: authHeader(session?.token),
        'X-Transmission-Session-Id': trSessionId,
      },
      body: JSON.stringify({ method, arguments: args }),
    });
    // Transmission's guard against cross-site requests: the first call learns the session id.
    if (res.status === 409) { trSessionId = res.headers.get('X-Transmission-Session-Id') || ''; continue; }
    if (res.status === 401) throw new TrError('Sign in again to manage downloads.', 401);
    if (res.status === 403) throw new TrError("Your account isn't allowed to do that with downloads.", 403);
    if (res.status >= 500) {
      logError('transmission', `${method} returned ${res.status}`);
      throw new TrError("Transmission isn't answering. Check it with: systemctl status transmission-daemon", res.status);
    }
    if (!res.ok) throw new TrError(`Transmission returned ${res.status}`, res.status);
    const body = await res.json();
    if (body.result !== 'success') {
      logError('transmission', `${method}: ${body.result}`);
      throw new TrError(body.result || 'Transmission refused that.', 200);
    }
    return body.arguments || {};
  }
  throw new TrError("Transmission didn't accept the session.", 409);
}

let trState = null;   // Promise<{ ready, session, view } | { ready: false, denied, error }>

// ready: false when nginx doesn't proxy Transmission, it isn't running, or this account may not
// use it. view: the account may watch but not change anything.
function trStatus(refresh = false) {
  if (!trState || refresh) {
    trState = me(refresh).then(who => {
      if (who.downloads === 'none') return { ready: false, denied: true, error: "Your account doesn't include downloads." };
      trView = who.downloads === 'view';
      return tr('session-get', { fields: TR_SESSION_FIELDS })
        .then(s => ({ ready: true, session: s, view: trView }))
        .catch(err => ({ ready: false, denied: err.status === 403, error: err.message }));
    });
  }
  return trState;
}

// ---------- Wording ----------

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];
function bytes(n) {
  if (!(n > 0)) return '0 B';
  const k = Math.min(BYTE_UNITS.length - 1, Math.floor(Math.log(n) / Math.log(1000)));
  const v = n / 1000 ** k;
  return `${k === 0 || v >= 10 ? Math.round(v) : v.toFixed(1)} ${BYTE_UNITS[k]}`;
}
const rate = n => (n > 0 ? `${bytes(n)}/s` : '');

// Transmission gives -1 (unknown) or -2 (never) when it can't tell.
function timeLeft(s) {
  if (!(s >= 0)) return '';
  if (s < 60) return 'under a minute left';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min left`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ${m % 60} min left`;
  return `${Math.round(h / 24)} days left`;
}

// Quiet hours: Transmission's alt-speed schedule. Times are minutes after midnight, and days a
// bit mask from Sunday (1) to Saturday (64).
const QUIET_DAYS = [['Sun', 1], ['Mon', 2], ['Tue', 4], ['Wed', 8], ['Thu', 16], ['Fri', 32], ['Sat', 64]];
const clockText = m => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
function clockMinutes(text) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text || '');
  return m && +m[1] < 24 && +m[2] < 60 ? +m[1] * 60 + +m[2] : null;
}
function daysText(mask) {
  if (mask === 127) return 'every day';
  if (mask === 62) return 'weekdays';
  if (mask === 65) return 'weekends';
  return QUIET_DAYS.filter(([, bit]) => mask & bit).map(([d]) => d).join(', ') || 'no days';
}
const quietHoursText = s => (s['alt-speed-time-enabled']
  ? `quiet hours ${clockText(s['alt-speed-time-begin'])}–${clockText(s['alt-speed-time-end'])}, ${daysText(s['alt-speed-time-day'])}`
  : '');

// What a download is doing, in plain words. key drives the styling and the filters.
function torrentState(t) {
  if (t.error === 3) return { key: 'error', label: 'Problem' };
  switch (t.status) {
    case 0: return t.percentDone >= 1 ? { key: 'done', label: 'Done' } : { key: 'paused', label: 'Paused' };
    case 1: case 2: return { key: 'check', label: 'Checking' };
    case 3: return { key: 'queued', label: 'Waiting' };
    case 4: return t.metadataPercentComplete < 1 ? { key: 'meta', label: 'Getting info' } : { key: 'down', label: 'Downloading' };
    case 5: case 6: return { key: 'seed', label: 'Done · sharing' };
    default: return { key: 'paused', label: 'Stopped' };
  }
}
const isDone = t => t.percentDone >= 1;
const isRunning = t => t.status !== 0;

const DL_FILTERS = {
  all: ['All', () => true],
  active: ['Downloading', t => !isDone(t) && isRunning(t)],
  done: ['Done', isDone],
  paused: ['Paused', t => !isDone(t) && !isRunning(t)],
};

// Unfinished first, newest first within each group.
const byQueue = (a, b) => (isDone(a) - isDone(b)) || (b.addedDate - a.addedDate);

// One line of detail under the progress bar.
function torrentMeta(t) {
  const done = t.sizeWhenDone - t.leftUntilDone;
  if (t.status === 4 && t.metadataPercentComplete < 1) return 'Asking peers for the file list';
  return [
    isDone(t) ? bytes(t.sizeWhenDone) : `${bytes(done)} of ${bytes(t.sizeWhenDone)}`,
    t.status === 4 && rate(t.rateDownload),
    t.status === 4 && timeLeft(t.eta),
    isRunning(t) && t.peersConnected ? `${t.peersConnected} ${t.peersConnected === 1 ? 'peer' : 'peers'}` : '',
    t.error ? t.errorString : '',
  ].filter(Boolean).join(' · ');
}

// ---------- Page ----------

async function downloadsPage(view, query) {
  const st = await trStatus(true);
  const show = new URLSearchParams(query).get('show');
  const filter = DL_FILTERS[show] ? show : 'all';
  const head = `
    <p class="kicker">// Reception${st.ready ? ` · Transmission ${esc(String(st.session.version || '').split(' ')[0])}` : ''}</p>
    <h1 class="headline-large">Downloads</h1>`;
  if (!st.ready) {
    view.innerHTML = `<div class="enter">${head}${st.denied
      ? emptyState('idcard', "Your account doesn't include downloads", 'Ask whoever runs this server to turn them on for you, on the Accounts page.')
      : emptyState('nosignal', "Can't reach Transmission", `${st.error} If downloads aren't set up yet, run ./setup.sh install on the server.`)}</div>`;
    return;
  }

  view.innerHTML = `
    <div class="enter${st.view ? ' dl-view' : ''}">
      ${head}
      ${st.view ? '<p class="body-medium muted dl-view-note">Your account can watch downloads, but not add or change them.</p>' : ''}
      <div class="dl-bar-top">
        <button class="btn btn-filled state" type="button" data-add><span class="material-symbols-sharp" aria-hidden="true">add</span>Add</button>
        <a class="btn btn-tonal state" href="#/nyaa" data-nyaa><span class="material-symbols-sharp" aria-hidden="true">travel_explore</span>Search Nyaa</a>
        <button class="btn btn-tonal state dl-quiet" type="button" data-quiet aria-pressed="false">
          <span class="material-symbols-sharp" aria-hidden="true">bedtime</span>Quiet mode
        </button>
        <button class="btn btn-tonal state" type="button" data-all="stop">Pause all</button>
        <button class="btn btn-tonal state" type="button" data-all="start">Resume all</button>
        <button class="btn btn-tonal state" type="button" data-limits>
          <span class="material-symbols-sharp" aria-hidden="true">speed</span>Limits
        </button>
      </div>
      <p class="body-medium muted dl-totals" id="dl-totals"></p>
      <p class="body-medium sys-status dl-vpn" id="dl-vpn" role="status" hidden></p>
      <div class="chips" role="group" aria-label="Show">
        ${Object.entries(DL_FILTERS).map(([k, [label]]) => `
          <a class="chip state" href="#/downloads${k === 'all' ? '' : `?show=${k}`}" aria-current="${k === filter}">${label}</a>`).join('')}
      </div>
      <div class="dl-list" id="dl-list" aria-live="polite"></div>
      <p class="body-medium muted dl-drop">You can also drop a .torrent file anywhere on this page.</p>
    </div>`;

  const list = $('#dl-list');
  const rows = new Map();   // torrent id -> row element
  let torrents = [];
  let quiet = !!st.session['alt-speed-enabled'];
  let ses = st.session;
  let quietLimit = ses['alt-speed-down'];
  let free = null;
  let tick = 0;
  let stopped = false;

  const quietBtn = view.querySelector('[data-quiet]');
  const showQuiet = () => {
    quietBtn.setAttribute('aria-pressed', String(quiet));
    quietBtn.title = `Limits downloads to ${quietLimit} KB/s so streaming stays smooth`;
  };
  showQuiet();

  function render() {
    const shown = torrents.filter(DL_FILTERS[filter][1]).sort(byQueue);
    const down = torrents.reduce((s, t) => s + (t.rateDownload || 0), 0);
    const up = torrents.reduce((s, t) => s + (t.rateUpload || 0), 0);
    $('#dl-totals').textContent = [
      `${torrents.length} ${torrents.length === 1 ? 'download' : 'downloads'}`,
      down && `↓ ${rate(down)}`, up && `↑ ${rate(up)}`,
      free != null && `${bytes(free)} free`,
      quiet && `quiet mode (${quietLimit} KB/s)`,
      !quiet && ses['speed-limit-down-enabled'] && `limit ${ses['speed-limit-down']} KB/s`,
      quietHoursText(ses),
    ].filter(Boolean).join(' · ');

    const keep = new Set(shown.map(t => t.id));
    for (const [id, el] of rows) if (!keep.has(id)) { el.remove(); rows.delete(id); }
    shown.forEach((t, n) => {
      let el = rows.get(t.id);
      if (!el) { el = newRow(t); rows.set(t.id, el); }
      updateRow(el, t);
      if (list.children[n] !== el) list.insertBefore(el, list.children[n] || null);
    });
    const empty = list.querySelector('.empty');
    if (!shown.length && !empty) {
      list.insertAdjacentHTML('beforeend', filter === 'all'
        ? emptyState('download', 'Nothing downloading', 'Add a magnet link or a .torrent file, search Nyaa for anime, or request a title from Search.')
        : emptyState('download', 'Nothing here', 'Nothing matches this filter right now.'));
    } else if (shown.length && empty) {
      empty.remove();
    }
  }

  function newRow(t) {
    const el = document.createElement('div');
    el.className = 'dl-row';
    el.dataset.id = t.id;
    el.innerHTML = `
      <div class="dl-head">
        <span class="dl-state"></span>
        <span class="dl-name"></span>
        <span class="dl-pct"></span>
      </div>
      <div class="dl-track"><div class="dl-fill"></div></div>
      <div class="dl-foot">
        <span class="dl-meta"></span>
        <span class="dl-acts">
          <button class="icon-btn state" type="button" data-act="toggle"><span class="material-symbols-sharp" aria-hidden="true"></span></button>
          <button class="icon-btn state" type="button" data-act="peers"><span class="material-symbols-sharp" aria-hidden="true">group_add</span></button>
          <button class="icon-btn state" type="button" data-act="top"><span class="material-symbols-sharp" aria-hidden="true">vertical_align_top</span></button>
          <button class="icon-btn state" type="button" data-act="remove" aria-label="Remove"><span class="material-symbols-sharp" aria-hidden="true">delete</span></button>
        </span>
      </div>`;
    return el;
  }

  function updateRow(el, t) {
    const s = torrentState(t);
    const pct = Math.floor((t.percentDone || 0) * 1000) / 10;
    el.dataset.state = s.key;
    el.querySelector('.dl-state').textContent = s.label;
    el.querySelector('.dl-name').textContent = t.name;
    el.querySelector('.dl-name').title = t.name;
    el.querySelector('.dl-pct').textContent = `${pct}%`;
    el.querySelector('.dl-fill').style.width = `${pct}%`;
    el.querySelector('.dl-meta').textContent = torrentMeta(t);
    const toggle = el.querySelector('[data-act="toggle"]');
    toggle.querySelector('span').textContent = isRunning(t) ? 'pause' : 'play_arrow';
    toggle.setAttribute('aria-label', `${isRunning(t) ? 'Pause' : 'Resume'} ${t.name}`);
    // Asking for peers helps a running download; moving to the front helps one that's waiting.
    const peers = el.querySelector('[data-act="peers"]');
    peers.hidden = !(t.status === 4 || t.status === 3) || isDone(t);
    peers.setAttribute('aria-label', `Ask for more peers for ${t.name}`);
    peers.title = 'Ask for more peers';
    const top = el.querySelector('[data-act="top"]');
    top.hidden = t.status !== 3;
    top.setAttribute('aria-label', `Download ${t.name} next`);
    top.title = 'Download this next';
  }

  // The VPN for downloads (vpntools.js): nothing at all while it's off. While it's on and the
  // tunnel is down, a line says why downloads are paused. Admins at home also see where it comes
  // out and which port is forwarded (the System page's rules: /status/vpn.json).
  async function checkVpn() {
    if (typeof vpnPausedText !== 'function') return;
    const pub = await sysRequest('/tr/view/vpn');
    const on = pub.status === 200 && pub.data?.on === true;
    let text = on ? vpnPausedText(pub.data) : '';
    const tone = text ? 'bad' : '';
    if (on && (await me().catch(() => null))?.admin) {
      const full = await sysRequest('/status/vpn.json');
      if (full.status === 200 && full.data) {
        const s = vpnState(full.data);
        text = text ? `${text} ${s.text || ''}`.trim()
          : `VPN: ${s.title.toLowerCase()}, through ${vpnCountry(full.data.country)}${full.data.port ? `, port ${full.data.port}` : ''}.`;
      }
    }
    const line = $('#dl-vpn');
    if (stopped || !line) return;
    line.textContent = text;
    line.dataset.tone = tone;
    line.hidden = !text;
  }

  async function refresh() {
    if (stopped || document.hidden) return;
    try {
      if (tick % 15 === 0) checkVpn();
      const r = await tr('torrent-get', { fields: TR_FIELDS });
      torrents = r.torrents || [];
      // Every 30 seconds: free space, and the session, since quiet hours switch quiet mode on and off.
      if (tick % 15 === 0 && tick > 0) {
        const fresh = await trStatus(true);
        if (fresh.ready) {
          ses = fresh.session;
          quiet = !!ses['alt-speed-enabled'];
          quietLimit = ses['alt-speed-down'];
          showQuiet();
        }
      }
      if (tick++ % 15 === 0 && st.session['download-dir'] && !st.view) {
        free = (await tr('free-space', { path: st.session['download-dir'] }).catch(() => null))?.['size-bytes'] ?? free;
      }
      if (!stopped) render();
    } catch (err) {
      if (!stopped) $('#dl-totals').textContent = err.message;
    }
  }

  // Runs an action, then refreshes straight away so the change shows without waiting for the poll.
  async function act(fn) {
    try { await fn(); } catch (err) { snackbar(err.message); }
    await refresh();
  }

  list.addEventListener('click', e => {
    const b = e.target.closest('[data-act]');
    const t = b && torrents.find(x => String(x.id) === b.closest('.dl-row').dataset.id);
    if (!t) return;
    if (b.dataset.act === 'toggle') act(() => tr(isRunning(t) ? 'torrent-stop' : 'torrent-start', { ids: [t.id] }));
    else if (b.dataset.act === 'peers') {
      act(async () => { await tr('torrent-reannounce', { ids: [t.id] }); snackbar(`Asked the trackers for more peers for ${t.name}.`); });
    } else if (b.dataset.act === 'top') {
      act(async () => { await tr('queue-move-top', { ids: [t.id] }); snackbar(`${t.name} downloads next.`); });
    }
    else openRemove(t, del => act(() => tr('torrent-remove', { ids: [t.id], 'delete-local-data': del })));
  });
  view.querySelectorAll('[data-all]').forEach(b => {
    b.onclick = () => act(() => tr(`torrent-${b.dataset.all}`));
  });
  quietBtn.onclick = () => act(async () => {
    await tr('session-set', { 'alt-speed-enabled': !quiet });
    quiet = !quiet;
    showQuiet();
    snackbar(quiet ? `Quiet mode on: downloads limited to ${quietLimit} KB/s.` : 'Quiet mode off.');
  });
  view.querySelector('[data-add]').onclick = () => openAdd(refresh);
  view.querySelector('[data-limits]').onclick = () => openLimits(ses, async () => {
    const fresh = await trStatus(true);
    if (!fresh.ready) return;
    ses = fresh.session;
    quiet = !!ses['alt-speed-enabled'];
    quietLimit = ses['alt-speed-down'];
    showQuiet();
    await refresh();
  });

  // A .torrent file dropped anywhere on the page.
  const onDrop = e => {
    if (st.view) return;
    const file = [...(e.dataTransfer?.files || [])].find(f => /\.torrent$/i.test(f.name));
    if (!file) return;
    e.preventDefault();
    addTorrents({ files: [file] }).then(refresh);
  };
  const onOver = e => { if ([...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault(); };
  view.addEventListener('drop', onDrop);
  view.addEventListener('dragover', onOver);

  await refresh();
  const timer = setInterval(refresh, TR_POLL_MS);
  cleanup = () => {
    stopped = true;
    clearInterval(timer);
    view.removeEventListener('drop', onDrop);
    view.removeEventListener('dragover', onOver);
  };
}

// ---------- Adding ----------

const fileBase64 = file => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(String(r.result).split(',')[1] || '');
  r.onerror = () => reject(new Error(`Couldn't read ${file.name}.`));
  r.readAsDataURL(file);
});

// Adds magnet links or .torrent addresses (one per line) and .torrent files; tells you what happened.
async function addTorrents({ links = [], files = [] }) {
  const added = [];
  const dupes = [];
  const failed = [];
  const jobs = [
    ...links.map(l => () => tr('torrent-add', { filename: l })),
    ...files.map(f => async () => tr('torrent-add', { metainfo: await fileBase64(f) })),
  ];
  for (const job of jobs) {
    try {
      const r = await job();
      if (r['torrent-added']) added.push(r['torrent-added'].name);
      else if (r['torrent-duplicate']) dupes.push(r['torrent-duplicate'].name);
    } catch (err) {
      failed.push(err.message);
    }
  }
  const parts = [];
  if (added.length) parts.push(added.length === 1 ? `Added ${added[0]}.` : `Added ${added.length} downloads.`);
  if (dupes.length) parts.push(dupes.length === 1 ? `${dupes[0]} is already in the list.` : `${dupes.length} were already in the list.`);
  if (failed.length) parts.push(`Couldn't add ${failed.length}: ${failed[0]}`);
  snackbar(parts.join(' ') || 'Nothing to add.');
  return { added, dupes, failed };
}

let dlDialog = null;
function dlDialogShow(html) {
  if (!dlDialog) {
    dlDialog = document.createElement('dialog');
    dlDialog.className = 'request-dialog';
    dlDialog.addEventListener('click', e => { if (e.target === dlDialog) dlDialog.close(); });
    document.body.append(dlDialog);
  }
  dlDialog.innerHTML = html;
  if (!dlDialog.open) dlDialog.showModal();
  return dlDialog.querySelector('form');
}

function openAdd(done) {
  const form = dlDialogShow(`
    <form method="dialog" class="request-panel">
      <div class="login-head" aria-hidden="true"><span>Reception</span><span>Transmission</span></div>
      <h2 class="headline-small">Add a download</h2>
      <label class="field">
        <span>Magnet links or .torrent addresses, one per line</span>
        <textarea name="links" rows="3" spellcheck="false" autocomplete="off" placeholder="magnet:?xt=urn:btih:…"></textarea>
      </label>
      <label class="field">
        <span>Or .torrent files</span>
        <input name="files" type="file" accept=".torrent,application/x-bittorrent" multiple>
      </label>
      <p class="error-text" role="alert"></p>
      <div class="actions">
        <button class="btn btn-filled state" type="submit" value="add">Add</button>
        <button class="btn btn-tonal state" value="close">Cancel</button>
      </div>
    </form>`);
  form.onsubmit = async e => {
    if (e.submitter?.value !== 'add') return;
    e.preventDefault();
    const links = form.links.value.split(/\s+/).map(s => s.trim()).filter(Boolean);
    const bad = links.find(l => !/^(magnet:\?|https?:\/\/)/i.test(l));
    const err = form.querySelector('.error-text');
    if (bad) { err.textContent = `That doesn't look like a magnet link or a web address: ${bad.slice(0, 60)}`; return; }
    const files = [...form.files.files];
    if (!links.length && !files.length) { err.textContent = 'Paste a magnet link or pick a .torrent file.'; return; }
    e.submitter.disabled = true;
    const r = await addTorrents({ links, files });
    if (r.failed.length && !r.added.length) {
      err.textContent = r.failed[0];
      e.submitter.disabled = false;
      return;
    }
    dlDialog.close();
    done?.();
  };
}

// Speed limits, quiet mode speeds, seeding, and how Transmission finds peers.
function openLimits(s, saved) {
  const num = (name, value, label, unit) => `
    <label class="field"><span>${label}</span>
      <input name="${name}" type="number" min="0" step="1" inputmode="numeric" value="${esc(String(value ?? ''))}" aria-describedby="${name}-u">
      <span class="support" id="${name}-u">${unit}</span>
    </label>`;
  const box = (name, on, label, help) => `
    <label class="season">
      <input type="checkbox" name="${name}" ${on ? 'checked' : ''}>
      <span>${label}</span>
      <span class="support">${help}</span>
    </label>`;
  const form = dlDialogShow(`
    <form method="dialog" class="request-panel dl-limits">
      <div class="login-head" aria-hidden="true"><span>Reception</span><span>Limits</span></div>
      <h2 class="headline-small">Speed and peers</h2>
      <fieldset class="seasons">
        <legend>Speed</legend>
        ${box('downOn', s['speed-limit-down-enabled'], 'Limit downloads', 'All downloads together, always')}
        ${box('upOn', s['speed-limit-up-enabled'], 'Limit uploads', 'Sharing with other people')}
        <div class="dl-limits-grid">
          ${num('down', s['speed-limit-down'], 'Download limit', 'KB/s')}
          ${num('up', s['speed-limit-up'], 'Upload limit', 'KB/s')}
          ${num('altDown', s['alt-speed-down'], 'Quiet mode downloads', 'KB/s')}
          ${num('altUp', s['alt-speed-up'], 'Quiet mode uploads', 'KB/s')}
        </div>
        ${box('ratioOn', s.seedRatioLimited, 'Stop sharing finished downloads', 'Once each has uploaded the amount below, times its own size')}
        <div class="dl-limits-grid">${num('ratio', s.seedRatioLimit, 'Share until', 'times its size')}</div>
      </fieldset>
      <fieldset class="seasons">
        <legend>Quiet hours</legend>
        ${box('schedOn', s['alt-speed-time-enabled'], 'Quiet hours', 'Quiet mode turns itself on and off at these times, on the server, with nobody watching')}
        <div class="dl-limits-grid">
          <label class="field"><span>From</span><input name="schedBegin" type="time" value="${clockText(s['alt-speed-time-begin'] ?? 1140)}"></label>
          <label class="field"><span>Until</span><input name="schedEnd" type="time" value="${clockText(s['alt-speed-time-end'] ?? 1380)}"></label>
        </div>
        <div class="dl-days" role="group" aria-label="Days">
          ${QUIET_DAYS.map(([d, bit]) => `
            <label class="chip state dl-day"><input type="checkbox" name="day" value="${bit}" ${(s['alt-speed-time-day'] ?? 127) & bit ? 'checked' : ''}>${d}</label>`).join('')}
        </div>
      </fieldset>
      <fieldset class="seasons">
        <legend>Peers</legend>
        <div class="dl-limits-grid">
          ${num('perTorrent', s['peer-limit-per-torrent'], 'Most peers per download', 'peers')}
          ${num('global', s['peer-limit-global'], 'Most peers overall', 'peers')}
        </div>
        ${box('dht', s['dht-enabled'], 'Find peers without a tracker', 'DHT: peers find each other directly')}
        ${box('pex', s['pex-enabled'], 'Swap peer lists', 'PEX: peers you meet pass on others they know')}
        ${box('lpd', s['lpd-enabled'], 'Find peers on your home network', 'Local peer discovery')}
        ${box('utp', s['utp-enabled'], 'Go easy on the connection', 'µTP backs off when other things need the network')}
      </fieldset>
      <p class="error-text" role="alert"></p>
      <div class="actions">
        <button class="btn btn-filled state" type="submit" value="save">Save</button>
        <button class="btn btn-tonal state" type="submit" value="unlimit">Remove all limits</button>
        <button class="btn btn-tonal state" value="close">Cancel</button>
      </div>
    </form>`);
  form.onsubmit = async e => {
    const how = e.submitter?.value;
    if (how !== 'save' && how !== 'unlimit') return;
    e.preventDefault();
    const err = form.querySelector('.error-text');
    let args;
    if (how === 'unlimit') {
      // Quiet mode and its schedule count as limits too.
      args = { 'speed-limit-down-enabled': false, 'speed-limit-up-enabled': false, 'alt-speed-enabled': false, 'alt-speed-time-enabled': false };
    } else {
      const n = name => Math.max(0, Math.round(Number(form[name].value) || 0));
      const ratio = Number(form.ratio.value);
      if (form.ratioOn.checked && !(ratio > 0)) { err.textContent = 'Share until needs a number above 0, such as 2.'; return; }
      if (form.global.value && n('global') < n('perTorrent')) { err.textContent = 'Most peers overall should be at least the most per download.'; return; }
      const begin = clockMinutes(form.schedBegin.value);
      const end = clockMinutes(form.schedEnd.value);
      const days = [...form.querySelectorAll('[name="day"]:checked')].reduce((m, c) => m | +c.value, 0);
      if (form.schedOn.checked && (begin == null || end == null)) { err.textContent = 'Quiet hours need a start and an end time.'; return; }
      if (form.schedOn.checked && begin === end) { err.textContent = 'Quiet hours need different start and end times.'; return; }
      if (form.schedOn.checked && !days) { err.textContent = 'Pick at least one day for quiet hours.'; return; }
      args = {
        'speed-limit-down-enabled': form.downOn.checked, 'speed-limit-down': n('down'),
        'speed-limit-up-enabled': form.upOn.checked, 'speed-limit-up': n('up'),
        'alt-speed-down': n('altDown'), 'alt-speed-up': n('altUp'),
        seedRatioLimited: form.ratioOn.checked, seedRatioLimit: ratio > 0 ? ratio : s.seedRatioLimit,
        'peer-limit-per-torrent': n('perTorrent'), 'peer-limit-global': n('global'),
        'dht-enabled': form.dht.checked, 'pex-enabled': form.pex.checked, 'lpd-enabled': form.lpd.checked, 'utp-enabled': form.utp.checked,
        'alt-speed-time-enabled': form.schedOn.checked,
        ...(begin != null && { 'alt-speed-time-begin': begin }),
        ...(end != null && { 'alt-speed-time-end': end }),
        ...(days && { 'alt-speed-time-day': days }),
      };
    }
    e.submitter.disabled = true;
    try {
      await tr('session-set', args);
      dlDialog.close();
      snackbar(how === 'unlimit' ? 'All speed limits removed, quiet mode included.' : 'Limits saved.');
      await saved();
    } catch (x) {
      err.textContent = x.message;
      e.submitter.disabled = false;
    }
  };
}

// Removing asks what happens to the files, as two buttons, so neither is picked by not looking.
// The first (and Enter) is the one that loses nothing worth keeping: a finished download keeps
// its files, a part-done one gives its space back (left behind, they'd fill the disk unseen).
function openRemove(t, confirm) {
  const done = isDone(t);
  const button = (value, text, filled) => `<button class="btn ${filled ? 'btn-filled' : 'btn-tonal'} state" type="submit" value="${value}">${text}</button>`;
  const del = button('delete', 'Remove and delete files', !done);
  const keep = button('keep', 'Remove, keep files', done);
  const form = dlDialogShow(`
    <form method="dialog" class="request-panel">
      <div class="login-head" aria-hidden="true"><span>Reception</span><span>Remove</span></div>
      <h2 class="headline-small">Remove this download?</h2>
      <p class="body-medium dl-remove-name">${esc(t.name)}</p>
      <p class="body-medium muted">${done
        ? 'Deleting the files takes it out of Downloads in the library too. Kept files stay where they are.'
        : 'Deleting the files frees the space it has used so far. Kept files stay, part-done, in the downloads folder.'}</p>
      <div class="actions">
        ${done ? keep + del : del + keep}
        <button class="btn btn-tonal state" value="close">Cancel</button>
      </div>
      <p class="body-medium muted">If Sonarr or Radarr sent this, it may download it again: decline the request on the Requests page too.</p>
    </form>`);
  form.onsubmit = e => {
    const how = e.submitter?.value;
    if (how !== 'delete' && how !== 'keep') return;
    e.preventDefault();
    dlDialog.close();
    confirm(how === 'delete');
  };
}

// ---------- Elsewhere in the app ----------

// Home page: a strip that shows what's downloading, when anything is.
async function homeDownloads(view) {
  const st = await trStatus();
  if (!st.ready) return;
  const r = await tr('torrent-get', { fields: ['status', 'percentDone', 'rateDownload', 'sizeWhenDone', 'leftUntilDone'] }).catch(() => null);
  const active = (r?.torrents || []).filter(t => !isDone(t) && isRunning(t));
  if (!active.length || document.body.dataset.page !== 'home') return;
  const size = active.reduce((s, t) => s + t.sizeWhenDone, 0);
  const left = active.reduce((s, t) => s + t.leftUntilDone, 0);
  const speed = active.reduce((s, t) => s + t.rateDownload, 0);
  const pct = size ? Math.floor((1 - left / size) * 100) : 0;
  // Under the page's head (ARCHIVE and its tabs; views.js archiveHead).
  view.querySelector('.enter > .archive-head, .enter > h1')?.insertAdjacentHTML('afterend', `
    <a class="dl-strip state" href="#/downloads">
      ${px('download')}
      <span><b>${active.length} downloading</b> · ${pct}%${speed ? ` · ${rate(speed)}` : ''}</span>
      <span class="material-symbols-sharp" aria-hidden="true">chevron_right</span>
    </a>`);
}

// Settings → Downloads.
async function renderTrSettings(el) {
  const st = await trStatus(true);
  if (!st.ready) {
    el.innerHTML = `<p class="body-medium muted">${st.denied
      ? "Your account doesn't include downloads."
      : `Transmission isn't connected on this server. Add it with <code>./setup.sh install</code>, or
         <code>sudo ./install.sh --with-transmission</code>.`}</p>`;
    return;
  }
  const s = st.session;
  el.innerHTML = `
    <dl class="facts">
      <dt>Transmission</dt><dd>${esc(String(s.version || '').split(' ')[0])}</dd>
      ${st.view ? '<dt>Your account</dt><dd>watch only</dd>' : `<dt>Saves to</dt><dd>${esc(s['download-dir'] || '')}</dd>`}
      <dt>Quiet mode</dt><dd>${s['alt-speed-enabled'] ? 'on' : 'off'} · ${esc(String(s['alt-speed-down']))} KB/s</dd>
    </dl>
    <p class="body-medium muted">Quiet mode slows downloads so films don't stutter while something downloads. Change its speed in Transmission's settings (alt-speed-down).</p>
    <div class="actions"><a class="btn btn-tonal state" href="#/downloads">Open downloads</a></div>`;
}
