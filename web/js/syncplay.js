// Watch together: Jellyfin's SyncPlay. A group shares one video. Play, pause and seek go to
// Jellyfin as requests, and Jellyfin answers everyone with a command to run at a set moment on its
// own clock, so each browser measures how far its clock is from Jellyfin's (/GetUtcTime, as
// Jellyfin's own apps do). Anyone who is still loading holds the group until they're ready.
// Group news and commands come over Jellyfin's socket (/jf/socket, its own nginx location).
// First version: one video at a time (a shared queue can come later), and leaving the player
// leaves the group, so nobody waits for someone who has gone.

// ---------- Time and commands (no page needed; tests/syncplay.test.js) ----------

// Jellyfin writes times with up to 7 decimal places, which Date.parse doesn't promise to read.
function parseUtc(s) {
  if (!s) return NaN;
  const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(\.\d+)?(Z|[+-]\d\d:?\d\d)?$/i.exec(String(s).trim());
  if (!m) return Date.parse(s);
  const frac = m[2] ? m[2].slice(0, 4).padEnd(4, '0') : '';
  return Date.parse(`${m[1]}${frac}${m[3] || 'Z'}`);
}

// One round trip to /GetUtcTime: t0 sent and t3 answered (our clock), t1 received and t2 sent
// (Jellyfin's). offset is Jellyfin's clock minus ours; delay is the time spent on the network.
function timeSample(t0, t1, t2, t3) {
  return { offset: ((t1 - t0) + (t2 - t3)) / 2, delay: Math.max(0, (t3 - t0) - (t2 - t1)) };
}
// The sample with the shortest round trip is the one to trust.
const bestSample = samples => samples.filter(s => Number.isFinite(s?.offset))
  .reduce((a, b) => (!a || b.delay < a.delay ? b : a), null);

const serverIso = (offset, now = Date.now()) => new Date(now + offset).toISOString();
const sameId = (a, b) => !!a && !!b && String(a).replace(/-/g, '').toLowerCase() === String(b).replace(/-/g, '').toLowerCase();
const plainId = id => String(id || '').replace(/-/g, '').toLowerCase();
const queueItem = q => q?.Playlist?.[q.PlayingItemIndex ?? 0] || null;

// What to do for a SyncPlay command (Jellyfin's SendCommand), given offset (Jellyfin's clock
// minus ours) and now (ours): { action: play|pause|seek|stop, position (seconds, or null to stay
// put), wait (ms until it should happen) }. A play that's already late starts further on, by
// as much as it's late, so everyone lands on the same frame.
function planCommand(cmd, offset, now) {
  if (!cmd) return null;
  const at = parseUtc(cmd.When) - offset;
  const wait = Number.isFinite(at) ? at - now : 0;
  const pos = cmd.PositionTicks == null ? null : cmd.PositionTicks / TICKS;
  switch (cmd.Command) {
    case 'Unpause':
      if (wait > 0) return { action: 'play', position: pos, wait };
      return { action: 'play', position: pos == null ? null : pos - wait / 1000, wait: 0 };
    case 'Pause': return { action: 'pause', position: pos, wait: Math.max(0, wait) };
    case 'Seek': return { action: 'seek', position: pos, wait: 0 };
    case 'Stop': return { action: 'stop', position: pos, wait: 0 };
    default: return null;
  }
}

// Where the group's video is now, from the moment it started playing ({ position, at }: seconds
// at our local time 'at').
const expectedPosition = (anchor, now) => anchor.position + Math.max(0, now - anchor.at) / 1000;
// More than this far from the group (seconds) while playing: jump to where it is.
const DRIFT_LIMIT = 1;
const driftFix = (expected, actual) => (Math.abs(expected - actual) > DRIFT_LIMIT ? expected : null);

// Where to start a group's video (a PlayQueue update), in seconds: its start position, plus the
// time since, if it's playing.
function queueStart(q, offset, now) {
  const base = (q?.StartPositionTicks || 0) / TICKS;
  if (!q?.IsPlaying) return base;
  const since = now + offset - parseUtc(q.LastUpdate);
  return base + (Number.isFinite(since) ? Math.max(0, since) / 1000 : 0);
}

// Queue changes that mean "this is the video now" (the others only reorder or set modes).
const QUEUE_MOVES = new Set(['NewPlaylist', 'SetCurrentItem', 'NextItem', 'PreviousItem', 'RemoveItems']);

const SYNC_STATE_TEXT = { Idle: 'Nothing playing yet', Waiting: 'Waiting for everyone', Paused: 'Paused', Playing: 'Playing' };

// ---------- The group, and Jellyfin's socket ----------

const syncState = {
  ws: null,
  ready: null,           // resolves when the socket is open
  keepAlive: null,
  retry: 0,
  retryTimer: null,
  offset: 0,             // Jellyfin's clock minus ours, ms
  rtt: 0,
  clock: null,           // re-measures the clock while in a group
  group: null,           // GroupInfoDto: GroupId, GroupName, State, Participants
  queue: null,           // the last PlayQueue update
  playlistItemId: null,
  pendingQueue: null,    // { itemId, start }: the video for the group just asked for
  rejoinId: null,        // leaving and joining again (after a reload): the leave is expected
  goingTo: null,         // the group's video, while the page changes to it
  player: null,          // the open player's hooks (syncBindPlayer)
  listeners: new Set(),
};
const SYNC_KEY = 'syncplayGroup';
const syncReq = body => ({ method: 'POST', body, track: false });
const syncChanged = () => syncState.listeners.forEach(f => { try { f(); } catch (err) { console.warn(err); } });
const syncNotice = msg => { syncState.player?.osd(msg); snackbar(msg); };
const syncSession = {
  get: () => { try { return sessionStorage.getItem(SYNC_KEY); } catch { return null; } },
  set: v => { try { if (v) sessionStorage.setItem(SYNC_KEY, v); else sessionStorage.removeItem(SYNC_KEY); } catch {} },
};

// A failed SyncPlay request: 403 means the account isn't allowed (or isn't in the group any more).
function syncFail(err) {
  if (err?.name === 'AbortError') return;
  syncNotice(/403/.test(err?.message) ? "Jellyfin refused: your account can't do that in watch-together." : `Watch together: ${err?.message || err}`);
}

// The socket carries the group's news and commands. It stays open across pages.
function syncConnect() {
  const s = syncState;
  if (s.ws && s.ws.readyState <= 1) return s.ready;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}${API}/socket?${qs({ ApiKey: session.token, deviceId: DEVICE_ID })}`);
  s.ws = ws;
  s.ready = new Promise((resolve, reject) => {
    ws.onopen = () => { s.retry = 0; resolve(); };
    ws.onerror = () => reject(new Error("Couldn't open Jellyfin's live connection (/jf/socket)."));
  });
  s.ready.catch(() => {});
  ws.onmessage = e => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    syncMessage(m);
  };
  ws.onclose = () => {
    clearInterval(s.keepAlive);
    if (s.ws !== ws) return;
    s.ws = null;
    // Still in a group: connect again (a little later each time) and rejoin it.
    const id = s.group?.GroupId;
    if (id && session) {
      clearTimeout(s.retryTimer);
      s.retryTimer = setTimeout(() => syncConnect().then(() => syncRejoin(id)).catch(() => {}), Math.min(30e3, 2e3 * ++s.retry));
    }
  };
  return s.ready;
}

const syncSend = m => { if (syncState.ws?.readyState === 1) syncState.ws.send(JSON.stringify(m)); };

function syncMessage(m) {
  switch (m?.MessageType) {
    case 'ForceKeepAlive': {
      // Jellyfin drops a socket that's quiet for this many seconds; answer at half that.
      clearInterval(syncState.keepAlive);
      const every = Math.max(5, (+m.Data || 60) / 2) * 1000;
      syncState.keepAlive = setInterval(() => syncSend({ MessageType: 'KeepAlive' }), every);
      syncSend({ MessageType: 'KeepAlive' });
      break;
    }
    case 'SyncPlayGroupUpdate': syncGroupUpdate(m.Data); break;
    case 'SyncPlayCommand': syncCommand(m.Data); break;
    default:
  }
}

function syncGroupUpdate(u) {
  const s = syncState;
  if (!u) return;
  const d = u.Data;
  switch (u.Type) {
    case 'GroupJoined':
      s.group = { ...d, Participants: [...(d?.Participants || [])] };
      s.rejoinId = null;
      syncSession.set(d?.GroupId);
      syncClockStart();
      if (s.pendingQueue) {
        const { itemId, start } = s.pendingQueue;
        s.pendingQueue = null;
        syncPlayForGroup(itemId, start);
      }
      syncNotice(`Watching together: ${d?.GroupName || 'group'}`);
      break;
    case 'UserJoined':
      if (s.group) s.group.Participants.push(String(d));
      syncNotice(`${d} joined`);
      break;
    case 'UserLeft':
      if (s.group) {
        const n = s.group.Participants.indexOf(String(d));
        if (n >= 0) s.group.Participants.splice(n, 1);
      }
      syncNotice(`${d} left`);
      break;
    case 'GroupLeft':
      if (s.rejoinId && sameId(u.GroupId, s.rejoinId)) return;
      if (s.group) syncNotice(`You left ${s.group.GroupName}`);
      syncClear();
      break;
    case 'NotInGroup':
      if (s.rejoinId) return;
      syncClear();
      break;
    case 'GroupDoesNotExist':
      syncClear();
      syncNotice("That group doesn't exist any more.");
      break;
    case 'LibraryAccessDenied':
      syncNotice("The group's video is in a library your account can't open.");
      break;
    case 'StateUpdate':
      if (s.group) s.group.State = d?.State || s.group.State;
      break;
    case 'PlayQueue':
      s.queue = d;
      syncQueue(d);
      break;
    default:
  }
  syncChanged();
}

// A new video for the group (or a new start for this one).
function syncQueue(q) {
  const s = syncState;
  const it = queueItem(q);
  if (!it) return;
  s.playlistItemId = it.PlaylistItemId;
  if (q.Reason && !QUEUE_MOVES.has(q.Reason)) return;
  const start = queueStart(q, s.offset, Date.now());
  if (s.player && sameId(s.player.itemId, it.ItemId)) {
    s.player.queue(start);
  } else {
    s.goingTo = { itemId: plainId(it.ItemId), start };
    location.hash = `#/play/${plainId(it.ItemId)}`;
  }
}

function syncCommand(c) {
  const s = syncState;
  if (!c || !s.group || !sameId(c.GroupId, s.group.GroupId)) return;
  s.player?.command(c);
}

function syncClear() {
  const s = syncState;
  const had = !!s.group;
  s.group = null;
  s.queue = null;
  s.playlistItemId = null;
  s.pendingQueue = null;
  s.goingTo = null;
  syncSession.set(null);
  clearInterval(s.clock);
  s.clock = null;
  if (had) s.player?.left();
}

// ---------- Clock ----------

// Five round trips to Jellyfin's clock; the quickest one says how far apart the clocks are.
// Jellyfin also hears the round trip (Ping), so it can give slower connections more notice.
async function syncClock() {
  const samples = [];
  for (let n = 0; n < 5; n++) {
    const t0 = Date.now();
    const r = await api('/GetUtcTime', { track: false });
    const t3 = Date.now();
    samples.push(timeSample(t0, parseUtc(r?.RequestReceptionTime), parseUtc(r?.ResponseTransmissionTime), t3));
  }
  const best = bestSample(samples);
  if (!best) return;
  syncState.offset = best.offset;
  syncState.rtt = best.delay;
  if (syncState.group) api('/SyncPlay/Ping', syncReq({ Ping: Math.round(best.delay) })).catch(() => {});
}

function syncClockStart() {
  clearInterval(syncState.clock);
  syncClock().catch(() => {});
  syncState.clock = setInterval(() => syncClock().catch(() => {}), 60e3);
}

// ---------- What the pages call ----------

// The account's SyncPlay permission: CreateAndJoinGroups, JoinGroups, or None.
async function syncAccess() {
  const me = await api('/Users/Me', { track: false });
  return me?.Policy?.SyncPlayAccess || 'CreateAndJoinGroups';
}

const syncGroups = () => api('/SyncPlay/List', { track: false });

async function syncPrepare() {
  await syncConnect();
  await syncClock();
}

// Starts a group; once Jellyfin says we're in it, the video goes to the group (if there is one).
async function syncCreate(name, itemId, start) {
  await syncPrepare();
  syncState.pendingQueue = itemId ? { itemId, start } : null;
  try {
    await api('/SyncPlay/New', syncReq({ GroupName: name }));
  } catch (err) {
    syncState.pendingQueue = null;
    throw err;
  }
}

async function syncJoin(groupId) {
  await syncPrepare();
  if (syncState.group && !sameId(syncState.group.GroupId, groupId)) await syncLeave();
  await api('/SyncPlay/Join', syncReq({ GroupId: groupId }));
}

async function syncLeave() {
  if (!syncState.group) return;
  const name = syncState.group.GroupName;
  try {
    await api('/SyncPlay/Leave', syncReq());
  } finally {
    // The socket says so too, but leaving shouldn't depend on it.
    if (syncState.group) {
      syncClear();
      syncChanged();
      snackbar(`You left ${name}`);
    }
  }
}

// Puts one video in front of the whole group, starting at 'start' seconds.
function syncPlayForGroup(itemId, start = 0) {
  return api('/SyncPlay/SetNewQueue', syncReq({
    PlayingQueue: [itemId], PlayingItemPosition: 0, StartPositionTicks: Math.max(0, Math.round(start * TICKS)),
  })).catch(syncFail);
}

// After a reload: leave the group this tab was in, then join it again for a fresh start.
async function syncRejoin(id) {
  syncState.rejoinId = id;
  await api('/SyncPlay/Leave', syncReq()).catch(() => {});
  await api('/SyncPlay/Join', syncReq({ GroupId: id })).catch(err => { syncState.rejoinId = null; syncClear(); syncChanged(); syncFail(err); });
}

async function syncResume() {
  const id = syncSession.get();
  if (!id || !session || syncState.group) return;
  try {
    await syncPrepare();
    await syncRejoin(id);
  } catch {
    syncSession.set(null);
  }
}

// Signing out: leave the group and close the socket.
function syncReset() {
  const s = syncState;
  if (s.group && session) api('/SyncPlay/Leave', syncReq()).catch(() => {});
  syncClear();
  clearTimeout(s.retryTimer);
  clearInterval(s.keepAlive);
  const ws = s.ws;
  s.ws = null;
  try { ws?.close(); } catch {}
}

// The group's video is this item: where the player should start (seconds), else null.
function syncStartFor(itemId) {
  const s = syncState;
  if (!s.group) return null;
  if (s.goingTo && sameId(s.goingTo.itemId, itemId)) return s.goingTo.start;
  const it = queueItem(s.queue);
  return it && sameId(it.ItemId, itemId) ? queueStart(s.queue, s.offset, Date.now()) : null;
}

// ---------- The dialog: start a group or join one ----------

let syncDlg = null;

// itemId: the video a new group starts with (and the "Play this for everyone" choice); start
// and resumeAt are seconds; title names the video.
async function syncDialog({ itemId = null, start = 0, resumeAt = 0, title = '' } = {}) {
  if (!syncDlg) {
    syncDlg = document.createElement('dialog');
    syncDlg.className = 'request-dialog sync-dialog';
    syncDlg.addEventListener('click', e => { if (e.target === syncDlg) syncDlg.close(); });
    document.body.append(syncDlg);
  }
  const dlg = syncDlg;
  dlg.innerHTML = `
    <form method="dialog" class="request-panel">
      <div class="login-head" aria-hidden="true"><span>Watch together</span><span>SyncPlay</span></div>
      <div id="syncBody"><p class="body-medium muted">Checking…</p></div>
      <div class="actions"><button class="btn btn-tonal state" value="close">Close</button></div>
    </form>`;
  if (!dlg.open) dlg.showModal();
  const body = dlg.querySelector('#syncBody');
  let access = 'None';
  let groups = [];
  let busyMsg = '';
  let error = '';

  const close = () => { if (dlg.open) dlg.close(); };
  const onHash = () => close();
  window.addEventListener('hashchange', onHash, { once: true });
  const render = () => {
    if (!dlg.open) return;
    const g = syncState.group;
    if (access === 'None') {
      body.innerHTML = `<p class="body-medium" data-sync-denied>Your account isn't allowed to watch together.
        An admin can turn it on: Jellyfin's SyncPlay setting for your account.</p>`;
      return;
    }
    if (g) {
      const theirs = queueItem(syncState.queue);
      body.innerHTML = `
        <p class="body-medium">You're in <b>${esc(g.GroupName)}</b> with ${esc(g.Participants.join(', ') || 'nobody yet')}.</p>
        <p class="body-medium muted">${esc(SYNC_STATE_TEXT[g.State] || g.State || '')}</p>
        <div class="actions">
          ${itemId && !sameId(theirs?.ItemId, itemId) ? `<button class="btn btn-filled state" type="button" data-sync-here>Play ${esc(title || 'this')} for everyone</button>` : ''}
          <button class="btn btn-tonal state" type="button" data-sync-leave>Leave the group</button>
        </div>`;
      return;
    }
    const canCreate = access === 'CreateAndJoinGroups';
    body.innerHTML = `
      ${error ? `<p class="error-text" role="alert">${esc(error)}</p>` : ''}
      ${busyMsg ? `<p class="body-medium" aria-live="polite">${esc(busyMsg)}</p>` : ''}
      <div class="list sync-groups">${groups.length ? groups.map(x => `
        <div class="list-item">
          <div class="list-text">
            <div class="title">${esc(x.GroupName)}</div>
            <div class="meta">${esc([(x.Participants || []).join(', '), SYNC_STATE_TEXT[x.State] || x.State].filter(Boolean).join(' · '))}</div>
          </div>
          <button class="btn btn-small btn-filled state" type="button" data-sync-join="${esc(x.GroupId)}" ${busyMsg ? 'disabled' : ''}>Join</button>
        </div>`).join('') : '<p class="body-medium muted">No groups on this server right now.</p>'}
      </div>
      ${canCreate && itemId ? `
        <label class="field">
          <span>New group's name</span>
          <input id="syncName" maxlength="200" value="${esc(`${session.name}'s group`)}">
        </label>
        ${resumeAt > 1 ? `
          <label class="field">
            <span>Start from</span>
            <select class="pick" id="syncFrom">
              <option value="${resumeAt}">Where you left off (${esc(clock(resumeAt))})</option>
              <option value="0">The beginning</option>
            </select>
          </label>` : ''}
        <div class="actions">
          <button class="btn btn-filled state" type="button" data-sync-new ${busyMsg ? 'disabled' : ''}>Start a group${title ? ` with ${esc(title)}` : ''}</button>
          <button class="btn btn-tonal state" type="button" data-sync-refresh>Refresh</button>
        </div>` : `
        ${canCreate ? '' : '<p class="body-medium muted" data-sync-joinonly>Your account can join groups but not start them.</p>'}
        <div class="actions"><button class="btn btn-tonal state" type="button" data-sync-refresh>Refresh</button></div>`}`;
  };

  const waitJoined = () => new Promise((resolve, reject) => {
    if (syncState.group) return resolve();
    const done = () => { if (syncState.group) { clearTimeout(t); syncState.listeners.delete(done); resolve(); } };
    const t = setTimeout(() => { syncState.listeners.delete(done); reject(new Error("Jellyfin didn't answer over its live connection.")); }, 8000);
    syncState.listeners.add(done);
  });

  const act = async (label, fn) => {
    error = '';
    busyMsg = label;
    render();
    try {
      await fn();
    } catch (err) {
      if (err?.name === 'AbortError') return;
      error = /403/.test(err?.message) ? "Jellyfin refused: your account isn't allowed to do that." : err.message;
    }
    busyMsg = '';
    render();
  };

  const load = async () => {
    try {
      access = await syncAccess();
      groups = access === 'None' ? [] : (await syncGroups()) || [];
      // The socket and the clock, ready before Start or Join is pressed.
      if (access !== 'None') syncPrepare().catch(err => { error = err.message; render(); });
    } catch (err) {
      if (/403/.test(err?.message)) access = 'None';
      else error = err.message;
    }
    render();
  };

  body.onclick = e => {
    const join = e.target.closest('[data-sync-join]');
    if (join) act('Joining…', async () => { await syncJoin(join.dataset.syncJoin); await waitJoined(); });
    if (e.target.closest('[data-sync-new]')) {
      const name = (dlg.querySelector('#syncName')?.value || '').trim() || `${session.name}'s group`;
      const from = dlg.querySelector('#syncFrom');
      act('Starting the group…', async () => { await syncCreate(name, itemId, from ? +from.value : start); await waitJoined(); });
    }
    if (e.target.closest('[data-sync-refresh]')) act('', load);
    if (e.target.closest('[data-sync-leave]')) act('Leaving…', syncLeave);
    if (e.target.closest('[data-sync-here]')) { close(); syncPlayForGroup(itemId, start); }
  };
  const onChange = () => render();
  syncState.listeners.add(onChange);
  dlg.addEventListener('close', () => {
    syncState.listeners.delete(onChange);
    window.removeEventListener('hashchange', onHash);
  }, { once: true });
  await load();
}

// ---------- The player ----------

// Connects an open player to the group. Returns hooks the player calls: expectSeek(t) before it
// moves the video itself, active() while the group's video is this one, and teardown().
// opts: itemId, video, osd, panel (an element for the group panel), button (opens it),
// speed (the speed menu, held at 1× in a group), title, pos (current position).
function syncBindPlayer({ itemId, video, osd, panel, button, speed, title = '', pos }) {
  const s = syncState;
  let want = 'paused';        // what the group wants this video to do
  let ourSeek = null;         // a seek the group asked for, not the viewer
  let anchor = null;          // { position, at } while the group plays
  let buffering = false;
  let awaitingReady = false;  // Jellyfin waits to hear this video is ready
  const timers = new Set();
  const later = (ms, fn) => { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); };
  const clearLater = () => { timers.forEach(clearTimeout); timers.clear(); };
  const active = () => !!s.group && !!s.playlistItemId && sameId(queueItem(s.queue)?.ItemId, itemId);
  const seekTo = t => {
    if (t == null || Math.abs(video.currentTime - t) < 0.25) return;
    ourSeek = t;
    video.currentTime = t;
  };
  const state = () => ({
    When: serverIso(s.offset), PositionTicks: Math.round((video.currentTime || 0) * TICKS),
    IsPlaying: !video.paused, PlaylistItemId: s.playlistItemId,
  });
  const ready = () => api('/SyncPlay/Ready', syncReq(state())).catch(() => {});
  const maybeReady = () => {
    if (!active() || !awaitingReady || video.readyState < 3 || video.seeking) return;
    awaitingReady = false;
    buffering = false;
    ready();
  };
  const play = () => { video.playbackRate = 1; video.play().catch(() => {}); };

  const ctl = {
    itemId,
    osd: msg => osd(msg),
    active,
    expectSeek: t => { if (active()) ourSeek = t; },
    // A new start for this video (the group chose it, or someone joined).
    queue(start) {
      clearLater();
      want = 'paused';
      anchor = null;
      video.autoplay = false;
      if (!video.paused) video.pause();
      seekTo(start);
      awaitingReady = true;
      maybeReady();
      render();
    },
    command(c) {
      if (!active() || (c.PlaylistItemId && !sameId(c.PlaylistItemId, s.playlistItemId))) return;
      const plan = planCommand(c, s.offset, Date.now());
      if (!plan) return;
      clearLater();
      if (plan.action === 'play') {
        want = 'playing';
        anchor = plan.position == null ? { position: video.currentTime, at: Date.now() + plan.wait } : { position: plan.position, at: Date.now() + plan.wait };
        seekTo(plan.position);
        if (plan.wait > 0) later(plan.wait, play); else play();
      } else if (plan.action === 'pause') {
        want = 'paused';
        anchor = null;
        later(plan.wait, () => { if (!video.paused) video.pause(); seekTo(plan.position); });
      } else if (plan.action === 'seek') {
        want = 'paused';
        anchor = null;
        if (!video.paused) video.pause();
        seekTo(plan.position);
        awaitingReady = true;
        maybeReady();
      } else if (plan.action === 'stop') {
        want = 'paused';
        anchor = null;
        if (!video.paused) video.pause();
        osd('The group stopped');
      }
    },
    left() {
      clearLater();
      want = video.paused ? 'paused' : 'playing';
      anchor = null;
      awaitingReady = false;
      buffering = false;
      render();
    },
  };

  // The viewer's own play, pause and seek become requests to the group.
  const onPlay = () => {
    if (!active() || want === 'playing') return;
    video.pause();
    api('/SyncPlay/Unpause', syncReq()).catch(syncFail);
    osd('Starting for everyone');
  };
  const onPause = () => {
    if (!active() || want !== 'playing' || video.ended) return;
    want = 'paused';
    anchor = null;
    clearLater();
    api('/SyncPlay/Pause', syncReq()).catch(syncFail);
  };
  const onSeeking = () => {
    if (!active()) return;
    if (ourSeek != null && Math.abs(video.currentTime - ourSeek) < 0.5) { ourSeek = null; return; }
    ourSeek = null;
    api('/SyncPlay/Seek', syncReq({ PositionTicks: Math.round(video.currentTime * TICKS) })).catch(syncFail);
  };
  // Loading holds the group: Jellyfin pauses everyone until this video can play again.
  const onWaiting = () => {
    if (!active() || want !== 'playing' || video.seeking || buffering) return;
    buffering = true;
    api('/SyncPlay/Buffering', syncReq(state())).catch(() => {});
  };
  const onCanPlay = () => {
    if (!active()) return;
    if (buffering) { buffering = false; awaitingReady = false; ready(); }
    maybeReady();
    // After a quality change (a new stream) the group may still be playing.
    if (want === 'playing' && video.paused && anchor) {
      seekTo(expectedPosition(anchor, Date.now()));
      play();
    }
  };
  const events = { play: onPlay, pause: onPause, seeking: onSeeking, waiting: onWaiting, canplay: onCanPlay, seeked: maybeReady };
  Object.entries(events).forEach(([k, f]) => video.addEventListener(k, f));

  // Everyone drifts a little; more than a second off, jump to where the group is.
  const drift = setInterval(() => {
    if (!active() || !anchor || want !== 'playing' || video.paused || video.seeking || buffering) return;
    if (Date.now() < anchor.at + 1500) return;
    const fix = driftFix(expectedPosition(anchor, Date.now()), video.currentTime);
    if (fix != null) seekTo(fix);
  }, 2000);

  // ---------- The panel: who's here, and Leave ----------

  let open = false;
  function render() {
    const g = s.group;
    const on = active();
    if (speed) {
      speed.disabled = on;
      if (on && video.playbackRate !== 1) { video.playbackRate = 1; speed.value = '1'; }
    }
    button.setAttribute('aria-pressed', String(!!g && open));
    button.classList.toggle('sync-on', !!g);
    if (!g) { panel.hidden = true; return; }
    panel.hidden = !open;
    const theirs = queueItem(s.queue);
    const elsewhere = theirs && !on;
    panel.innerHTML = `
      <div class="sync-head">
        <span class="material-symbols-sharp" aria-hidden="true">group</span>
        <div class="sync-name"><span class="kicker">Watching together</span><b>${esc(g.GroupName)}</b></div>
        <span class="sync-state" data-state="${esc(g.State || '')}">${esc(SYNC_STATE_TEXT[g.State] || g.State || '')}</span>
      </div>
      <ul class="sync-people" aria-label="In this group">${g.Participants.map(n => `<li>${esc(n)}</li>`).join('')}</ul>
      ${elsewhere ? `<p class="body-medium" data-sync-elsewhere>The group is watching something else.</p>` : ''}
      <div class="sync-actions">
        ${!on ? `<button class="btn btn-filled btn-small state" type="button" data-sync-here>Play ${esc(title || 'this')} for everyone</button>` : ''}
        ${elsewhere ? `<a class="btn btn-tonal btn-small state" href="#/play/${esc(plainId(theirs.ItemId))}">Go to the group's video</a>` : ''}
        <button class="btn btn-tonal btn-small state" type="button" data-sync-leave>Leave the group</button>
      </div>`;
  }
  panel.onclick = e => {
    if (e.target.closest('[data-sync-leave]')) syncLeave().catch(syncFail);
    if (e.target.closest('[data-sync-here]')) syncPlayForGroup(itemId, pos());
  };
  button.onclick = () => {
    if (!s.group) { syncDialog({ itemId, start: pos(), title }); return; }
    open = !open;
    render();
  };

  const onChange = () => {
    if (s.group && !open && active()) open = true;
    render();
  };
  s.listeners.add(onChange);
  s.player = ctl;
  if (s.goingTo && sameId(s.goingTo.itemId, itemId)) s.goingTo = null;
  if (active()) {
    // Opened for the group: wait for its go, and tell Jellyfin once the video can play.
    video.autoplay = false;
    awaitingReady = true;
    open = true;
  }
  render();

  ctl.teardown = () => {
    clearLater();
    clearInterval(drift);
    Object.entries(events).forEach(([k, f]) => video.removeEventListener(k, f));
    s.listeners.delete(onChange);
    if (s.player === ctl) s.player = null;
    // Leaving the player leaves the group (others would otherwise wait for this one), unless
    // the page is changing to the group's next video.
    if (s.group && !s.goingTo) syncLeave().catch(() => {});
  };
  return ctl;
}

// A reloaded tab that was in a group joins it again.
if (globalThis.document && globalThis.WebSocket) setTimeout(() => syncResume(), 0);
