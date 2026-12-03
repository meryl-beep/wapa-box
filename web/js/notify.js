// Notifications: downloads that finished, requests that arrived in the library, and updates for
// the server's software, changes to Jellyfin's lockdown, downloads the importer couldn't place, and disk warnings (admins). The bell in the top bar keeps the list. Pop-ups are small,
// sit in a corner for a few seconds, never take focus, and wait in the bell while a video plays.
// Settings → Notifications switches each kind off, or mutes everything.

const NOTIFY_DEFAULTS = { downloads: true, requests: true, updates: true, popups: true, quietWhileWatching: true, system: false, muted: false };
const NOTIFY_KINDS = [
  { key: 'downloads', name: 'Downloads finished', help: 'When something on the Downloads page is ready, yours or from a request' },
  { key: 'requests', name: 'Requests arrived', help: 'When a title you requested is in the library' },
  { key: 'updates', name: 'Updates', help: "When the server's software has updates, or Jellyfin's lockdown, an import, or a disk needs attention (shown to Jellyfin admins)" },
];
const NOTIFY_BEHAVIOUR = [
  { key: 'popups', name: 'Pop-ups', help: 'A small note in the corner for a few seconds. Off: only the bell counts up' },
  { key: 'quietWhileWatching', name: 'Quiet while watching', help: 'No pop-ups while a video plays; they wait in the bell' },
  { key: 'system', name: 'Device notifications', help: "Also use your device's notifications when wapa-box is in the background (needs HTTPS)" },
  { key: 'muted', name: 'Mute everything', help: 'No pop-ups and no count on the bell; the list still fills quietly' },
];
const NOTIFY_ICONS = { downloads: 'download', requests: 'list', updates: 'antenna' };
const DOWNLOAD_CHECK_MS = 60e3;
const REQUEST_CHECK_MS = 5 * 60e3;
const UPDATE_CHECK_MS = 6 * 3600e3;

const notifyPrefs = () => ({ ...NOTIFY_DEFAULTS, ...store.get('notifyPrefs') });
const setNotifyPref = (key, value) => store.set('notifyPrefs', { ...notifyPrefs(), [key]: value });

// Kept per user, so a reload or another person on the same browser doesn't see old news as new.
const notifyKey = k => `notify:${session?.userId}:${k}`;
const notifyList = () => store.get(notifyKey('list')) || [];
function notifySave(list) {
  store.set(notifyKey('list'), list.slice(0, 40));
  renderBell();
}

const watching = () => document.body.dataset.page === 'play' && document.querySelector('video') && !document.querySelector('video').paused;
let heldWhileWatching = 0;

function notify({ kind, id, title, text = '', href = '' }) {
  const p = notifyPrefs();
  if (!p[kind] || !session) return;
  const list = notifyList();
  if (list.some(n => n.id === id)) return;
  list.unshift({ id, kind, title, text, href, at: Date.now(), read: false });
  notifySave(list);
  if (p.muted) return;
  if (p.quietWhileWatching && watching()) heldWhileWatching++;
  else if (p.popups) toast({ kind, title, text, href });
  if (p.system && document.hidden && 'Notification' in window && Notification.permission === 'granted') {
    try { new Notification(title, { body: text, tag: id }); } catch {}   // some phones only allow these from a service worker
  }
}

// ---------- Pop-ups ----------

function toast({ kind, title, text, href }) {
  const box = $('#toasts');
  if (!box) return;
  const el = document.createElement(href ? 'a' : 'div');
  el.className = 'toast';
  if (href) el.href = href;
  el.innerHTML = `${px(NOTIFY_ICONS[kind] || 'antenna')}
    <span class="toast-text"><b>${esc(title)}</b>${text ? `<span>${esc(text)}</span>` : ''}</span>`;
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'toast-close';
  close.setAttribute('aria-label', 'Dismiss');
  close.innerHTML = '<span class="material-symbols-sharp" aria-hidden="true">close</span>';
  close.onclick = e => { e.preventDefault(); e.stopPropagation(); el.remove(); };
  el.append(close);
  box.append(el);
  while (box.children.length > 3) box.firstElementChild.remove();
  // Gone after 7 seconds, but not while the pointer or keyboard is on it.
  let left = 7000;
  let started = Date.now();
  let timer = setTimeout(() => el.remove(), left);
  const pause = () => { clearTimeout(timer); left -= Date.now() - started; };
  const resume = () => { started = Date.now(); timer = setTimeout(() => el.remove(), Math.max(left, 1500)); };
  el.addEventListener('pointerenter', pause);
  el.addEventListener('pointerleave', resume);
  el.addEventListener('focusin', pause);
  el.addEventListener('focusout', resume);
}

// After the player, one quiet note says what waited.
window.addEventListener('hashchange', () => {
  // (By the address: this runs before the router has switched pages.)
  if (!heldWhileWatching || location.hash.startsWith('#/play/')) return;
  const n = heldWhileWatching;
  heldWhileWatching = 0;
  const p = notifyPrefs();
  if (!p.muted && p.popups) toast({ kind: 'updates', title: `${n} new notification${n === 1 ? '' : 's'}`, text: 'They came in while you were watching. Open the bell to see them.' });
});

// ---------- Bell ----------

function renderBell() {
  const bell = $('#bell');
  if (!bell) return;
  bell.hidden = !session;
  const unread = notifyList().filter(n => !n.read).length;
  const count = bell.querySelector('.bell-count');
  const show = unread > 0 && !notifyPrefs().muted;
  count.hidden = !show;
  count.textContent = unread > 9 ? '9+' : String(unread);
  bell.setAttribute('aria-label', show ? `Notifications, ${unread} new` : 'Notifications');
  if (!$('#bell-panel').hidden) renderBellPanel();
}

function renderBellPanel() {
  const list = notifyList();
  $('#bell-panel').innerHTML = `
    <div class="bell-head"><span>Notifications</span><span lang="de" aria-hidden="true">Meldungen</span></div>
    ${list.length ? `<ul class="bell-list">${list.map(n => `
      <li class="${n.read ? '' : 'unread'}">
        ${n.href ? `<a href="${esc(n.href)}">` : '<div>'}
          ${px(NOTIFY_ICONS[n.kind] || 'antenna')}
          <span class="bell-text"><b>${esc(n.title)}</b>${n.text ? `<span>${esc(n.text)}</span>` : ''}<small>${ago(n.at)}</small></span>
        ${n.href ? '</a>' : '</div>'}
      </li>`).join('')}</ul>`
      : '<p class="bell-empty">Nothing yet. Finished downloads and arrived requests show up here.</p>'}
    <div class="bell-foot">
      <button class="btn btn-tonal btn-small state" type="button" data-bell-clear ${list.length ? '' : 'disabled'}>Clear</button>
      <a class="btn btn-tonal btn-small state" href="#/settings">Settings</a>
    </div>`;
  $('#bell-panel [data-bell-clear]').onclick = () => { notifySave([]); };
}

function bindBell() {
  const bell = $('#bell');
  const panel = $('#bell-panel');
  const close = () => { panel.hidden = true; bell.setAttribute('aria-expanded', 'false'); };
  bell.onclick = e => {
    e.stopPropagation();
    if (!panel.hidden) return close();
    renderBellPanel();
    panel.hidden = false;
    $('#toasts').replaceChildren();   // the list has them all
    bell.setAttribute('aria-expanded', 'true');
    // Opening the list counts as reading it.
    const list = notifyList();
    if (list.some(n => !n.read)) {
      store.set(notifyKey('list'), list.map(n => ({ ...n, read: true })));
      renderBell();
    }
  };
  // By the click's path, not panel.contains(): Clear redraws the panel, so by the time the click
  // reaches here its button is no longer in the page, and the panel would close on it.
  document.addEventListener('click', e => { if (!panel.hidden && !e.composedPath().includes(panel)) close(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !panel.hidden) { close(); bell.focus(); } });
  window.addEventListener('hashchange', close);
}

// ---------- Checks ----------

// First run for a user: remembers what's already there without announcing it.
async function checkDownloads() {
  if (!notifyPrefs().downloads) return;
  const st = await trStatus();
  if (!st.ready) return;
  const r = await tr('torrent-get', { fields: ['id', 'name', 'percentDone', 'hashString'] }).catch(() => null);
  if (!r || !session) return;
  const seen = store.get(notifyKey('downloadsDone'));
  const done = (r.torrents || []).filter(t => t.percentDone >= 1);
  const key = t => t.hashString || String(t.id);
  if (seen) {
    for (const t of done) {
      if (!seen.includes(key(t))) notify({ kind: 'downloads', id: `dl:${key(t)}`, title: 'Download finished', text: t.name, href: '#/downloads?show=done' });
    }
  }
  store.set(notifyKey('downloadsDone'), done.map(key).slice(-500));
}

async function checkRequests() {
  if (!notifyPrefs().requests) return;
  const st = await seerrStatus();
  if (!st.ready || !st.user) return;
  const data = await seerr(`/request?${qs({ take: 30, skip: 0, sort: 'modified', filter: 'available' })}`).catch(() => null);
  if (!data || !session) return;
  const mine = (data.results || []).filter(r => r.requestedBy?.id === st.user.id && requestArrived(r));
  const seen = store.get(notifyKey('requestsDone'));
  if (seen) {
    for (const r of mine.filter(x => !seen.includes(x.id))) {
      const m = await mediaDetails(r.type, r.media?.tmdbId);
      const title = m ? tmdbTitle(m) : 'A title you requested';
      notify({ kind: 'requests', id: `req:${r.id}`, title: 'Request arrived', text: `${title} is in the library`, href: `#/search/${encodeURIComponent(m ? tmdbTitle(m) : '')}` });
    }
  }
  store.set(notifyKey('requestsDone'), [...new Set([...(seen || []), ...mine.map(r => r.id)])].slice(-500));
}

// The server's update check (install.sh's wapa-box-updates.timer) writes /status/updates.json;
// nginx only serves it to Jellyfin admins.
let updatesState = null;
async function fetchUpdates() {
  const res = await fetch('/status/updates.json', { headers: { Authorization: authHeader(session?.token) }, cache: 'no-store' }).catch(() => null);
  updatesState = res?.ok && (res.headers.get('content-type') || '').includes('json') ? await res.json().catch(() => null) : null;
  return updatesState;
}

// What has an update, in short phrases.
function updateItems(u) {
  if (!u) return [];
  const items = [];
  if (u.wapa?.behind > 0) items.push(`wapa-box: ${u.wapa.behind} new change${u.wapa.behind === 1 ? '' : 's'}`);
  for (const p of u.packages || []) items.push(`${p.name} ${p.to}`);
  if (u.otherPackages > 0) items.push(`${u.otherPackages} other system update${u.otherPackages === 1 ? '' : 's'}`);
  if (u.shoko?.latest && u.shoko.latest !== u.shoko.installed) items.push(`Shoko Server ${u.shoko.latest}`);
  if (u.seerr?.latest && u.seerr.latest !== u.seerr.installed) items.push(`Jellyseerr ${u.seerr.latest}`);
  return items;
}

async function checkUpdates() {
  if (!notifyPrefs().updates) return;
  const u = await fetchUpdates();
  checkLockdown(u);
  const items = updateItems(u);
  if (!items.length) return;
  // One notification per set of updates: the same list doesn't come back after it's cleared.
  const id = `upd:${items.join('|')}`;
  if (store.get(notifyKey('updatesSeen')) === id) return;
  store.set(notifyKey('updatesSeen'), id);
  if (document.body.dataset.page === 'system') return;   // already looking at them
  // Kept to a line, so the pop-up stays small; Settings → About has the whole list.
  const text = items.length <= 2 ? items.join(' · ') : `${items[0]}, and ${items.length - 1} more`;
  notify({ kind: 'updates', id, title: 'Updates available', text: `${text}. Run them from the System page.`, href: '#/system' });
}

// Jellyfin's lockdown, from the same daily check: each problem has the time it was first seen
// ("since"), so it's told once, and again only if it comes back after being fixed.
function lockdownProblems(u) {
  return (u?.lockdown?.checks || []).filter(c => c.state === 'bad');
}
function checkLockdown(u) {
  const seen = store.get(notifyKey('lockSeen')) || [];
  const fresh = lockdownProblems(u).filter(c => c.since && !seen.includes(`lock:${c.id}:${c.since}`));
  if (!fresh.length) return;
  const ids = fresh.map(c => `lock:${c.id}:${c.since}`);
  store.set(notifyKey('lockSeen'), [...seen, ...ids].slice(-50));
  if (document.body.dataset.page === 'system') return;   // already looking at it
  notify({
    kind: 'updates', id: ids.join('|'), href: '#/system', title: 'Jellyfin lockdown needs attention',
    text: fresh.length === 1 ? `${fresh[0].name}: ${fresh[0].text}` : `${fresh.map(c => c.name).join(', ')}. The System page says how to fix them.`,
  });
}

// What the automatic wapa-box update did (autoupdate.sh writes /status/autoupdate.json; nginx only
// serves it to Jellyfin admins). It names each thing worth telling with an id, and one that
// stays, such as tests that can't be read, keeps its id, so it's told once.
const AUTO_NOTICE_DAYS = 7;
async function checkAutoUpdate() {
  if (!notifyPrefs().updates) return;
  const res = await fetch('/status/autoupdate.json', { headers: { Authorization: authHeader(session?.token) }, cache: 'no-store' }).catch(() => null);
  const a = res?.ok && (res.headers.get('content-type') || '').includes('json') ? await res.json().catch(() => null) : null;
  const n = a?.notice;
  if (!n?.id || !session) return;
  const seen = store.get(notifyKey('autoSeen')) || [];
  if (seen.includes(n.id)) return;
  store.set(notifyKey('autoSeen'), [...seen, n.id].slice(-50));
  if (Date.now() - Date.parse(n.at) > AUTO_NOTICE_DAYS * 86400e3) return;   // old news
  notify({ kind: 'updates', id: n.id, title: n.title, text: n.text, href: '#/system' });
}

// What the importer did (autoimport.sh writes /status/autoimport.json; nginx only serves it to
// Jellyfin admins). Only downloads it couldn't place are news: not recognised, or failed. Each is
// told once, by the torrent's hash, like a lockdown problem.
async function checkImports() {
  if (!notifyPrefs().updates) return;
  const r = await sysRequest('/status/autoimport.json');
  if (r.status === 200 && session) tellImports(r.data);
}
function tellImports(report) {
  const seen = store.get(notifyKey('importSeen')) || [];
  const fresh = importProblems(report, seen);
  if (!fresh.length) return;
  store.set(notifyKey('importSeen'), [...seen, ...fresh.map(i => i.hash)].slice(-200));
  if (document.body.dataset.page === 'system') return;   // already looking at them
  const one = fresh.length === 1 ? fresh[0] : null;
  notify({
    kind: 'updates', id: `imp:${fresh.map(i => i.hash).join('|')}`, href: '#/system',
    title: one ? (one.outcome === 'failed' ? 'Import failed' : 'Download not recognised') : `${fresh.length} downloads weren't imported`,
    text: one ? `${one.name}: ${importLine(one).text}` : `${fresh.map(i => i.name).slice(0, 2).join(', ')}${fresh.length > 2 ? `, and ${fresh.length - 2} more` : ''}. The System page says why.`,
  });
}

// Free space and disk health (diskhealth.sh writes /status/disks.json; nginx only serves it to
// Jellyfin admins at home). Each warning is told once, by its id and when it was first seen.
async function checkDisks() {
  if (!notifyPrefs().updates) return;
  const r = await sysRequest('/status/disks.json');
  if (r.status === 200 && session) tellDisks(r.data);
}
function tellDisks(report) {
  const seen = store.get(notifyKey('diskSeen')) || [];
  const fresh = diskProblems(report, seen);
  if (!fresh.length) return;
  const ids = fresh.map(w => `${w.id}@${w.since}`);
  store.set(notifyKey('diskSeen'), [...seen, ...ids].slice(-100));
  if (document.body.dataset.page === 'system') return;   // already looking at them
  notify({
    kind: 'updates', id: `disk:${ids.join('|')}`, href: fresh.every(w => w.kind === 'drive' || w.kind === 'takeover') ? '#/tools?drives' : '#/system',
    title: fresh.length === 1 ? ({ space: 'Disk space low', drive: 'New drive', takeover: 'A drive took over' }[fresh[0].kind] || 'Disk needs attention') : `${fresh.length} disk warnings`,
    text: fresh.length === 1 ? fresh[0].text : `${fresh[0].text} And ${fresh.length - 1} more on the System page.`,
  });
}

let notifyTimers = null;   // { user, ids }
function startNotifications() {
  if (!session || notifyTimers?.user === session.userId) return;
  stopNotifications();
  const every = (ms, fn) => setInterval(() => { if (!document.hidden) fn().catch(() => {}); }, ms);
  notifyTimers = {
    user: session.userId,
    ids: [every(DOWNLOAD_CHECK_MS, checkDownloads), every(REQUEST_CHECK_MS, checkRequests), every(UPDATE_CHECK_MS, checkUpdates),
      every(DOWNLOAD_CHECK_MS, checkSystemRun), every(REQUEST_CHECK_MS, checkAutoUpdate), every(REQUEST_CHECK_MS, checkImports), every(REQUEST_CHECK_MS, checkDisks)],
  };
  // A first look shortly after sign-in, out of the way of the page loading.
  notifyTimers.ids.push(setTimeout(() => {
    checkDownloads().catch(() => {});
    checkRequests().catch(() => {});
    checkUpdates().catch(() => {});
    checkAutoUpdate().catch(() => {});
    checkImports().catch(() => {});
    checkDisks().catch(() => {});
  }, 2500));
  renderBell();
}
function stopNotifications() {
  notifyTimers?.ids.forEach(id => { clearInterval(id); clearTimeout(id); });
  notifyTimers = null;
  $('#bell-panel').hidden = true;
  renderBell();
}

// ---------- Settings ----------

function renderNotifySettings(el) {
  const p = notifyPrefs();
  el.innerHTML = `<div class="list">${[...NOTIFY_KINDS, ...NOTIFY_BEHAVIOUR].map(f => toggleRow('notify', f)).join('')}</div>`;
  const sync = () => el.querySelectorAll('[data-notify]').forEach(b => b.setAttribute('aria-pressed', String(!!notifyPrefs()[b.dataset.notify])));
  el.querySelectorAll('[data-notify]').forEach(b => {
    b.onclick = async () => {
      const key = b.dataset.notify;
      const on = !notifyPrefs()[key];
      if (key === 'system' && on) {
        if (!('Notification' in window) || !window.isSecureContext) {
          snackbar('Device notifications need wapa-box on HTTPS (or opened on the server itself).');
          return;
        }
        if (await Notification.requestPermission() !== 'granted') {
          snackbar('Notifications are blocked for this site in the browser settings.');
          return;
        }
      }
      setNotifyPref(key, on);
      sync();
      renderBell();
    };
  });
  sync();
  return p;
}

// Settings → About: what the server's update check found, and how to update.
async function renderUpdates(el) {
  const u = await fetchUpdates();
  if (!u) {
    el.innerHTML = '';
    return;
  }
  const items = updateItems(u);
  el.innerHTML = `
    <dl class="facts">
      <dt>Updates</dt><dd>${items.length ? esc(items.join(' · ')) : 'Everything is up to date'}</dd>
      <dt>Checked</dt><dd>${u.checked ? esc(new Date(u.checked).toLocaleString()) : 'not yet'}</dd>
    </dl>
    <p class="body-medium muted">The System page shows the server's health and runs every update; so does <code>./setup.sh</code> in the wapa-box folder on the server.</p>
    <a class="btn btn-tonal state" href="#/system"><span class="material-symbols-sharp" aria-hidden="true">dns</span>System</a>
    ${u.errors?.length ? `<p class="body-medium muted">The check couldn't reach: ${esc(u.errors.join(', '))}.</p>` : ''}`;
}
