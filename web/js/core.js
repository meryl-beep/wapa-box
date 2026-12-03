// Shared state, storage, and a small client for Jellyfin's REST API.

const API = '/jf';              // nginx proxies this path to Jellyfin
const CLIENT = 'wapa-box';
const VERSION = '2.4.0';
const TICKS = 1e7;              // Jellyfin positions are in 100 ns ticks

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};

// crypto.randomUUID needs a secure context (HTTPS or localhost), so LAN HTTP needs a fallback.
const uuid = () => (crypto.randomUUID ? crypto.randomUUID()
  : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
      const r = Math.random() * 16 | 0;
      return (c === 'x' ? r : (r & 3) | 8).toString(16);
    }));

let DEVICE_ID = store.get('deviceId');
if (!DEVICE_ID) { DEVICE_ID = uuid(); store.set('deviceId', DEVICE_ID); }

let session = store.get('session');   // { token, userId, name } or null
let cleanup = null;                   // teardown for the current page (player, infinite scroll)
let hls = null;                       // active hls.js instance
let activeSignal;                     // aborted on navigation, so stale page loads stop

// ---------- Error log ----------
// The last 50 problems in this browser (script errors, failed requests), for Settings → System
// log, so a problem can be reported with what actually happened. Tokens never go in it.

const LOG_KEY = 'errorLog';
// (api_key= is the older spelling, still scrubbed from anything logged before the change.)
const scrub = s => String(s ?? '').replace(/(ApiKey=|api_key=|Token=")[^&"\s]+/gi, '$1…').slice(0, 300);
function logError(kind, message, detail = '') {
  const list = store.get(LOG_KEY) || [];
  // A setup link's page keeps its token out of the log, like any other secret.
  const page = (globalThis.location?.hash || '').split('?')[0].replace(/^#\/setup\/.+/, '#/setup/…');
  list.push({ at: new Date().toISOString(), kind, message: scrub(message), detail: scrub(detail), page });
  store.set(LOG_KEY, list.slice(-50));
}
const errorLog = () => store.get(LOG_KEY) || [];
// (globalThis: the unit tests load this file outside a browser.)
globalThis.addEventListener?.('error', e => logError('script', e.message, `${(e.filename || '').split('/').pop()}:${e.lineno}`));
globalThis.addEventListener?.('unhandledrejection', e => {
  if (e.reason?.name !== 'AbortError') logError('promise', e.reason?.message || e.reason);
});

// ---------- API ----------

// The sign-in goes in the standard Authorization header ("MediaBrowser ..."), and as ApiKey= in
// addresses that can't send headers. Jellyfin 10.11 and newer turn off the older forms (the
// X-Emby-Authorization and X-Emby-Token headers, api_key=) on a new install. DeviceId must be
// in it: Quick Connect fails without one.
function authHeader(token) {
  let h = `MediaBrowser Client="${CLIENT}", Device="Browser", DeviceId="${DEVICE_ID}", Version="${VERSION}"`;
  if (token) h += `, Token="${token}"`;
  return h;
}

// track: false keeps a request alive across navigation (used for playback reports).
// signal replaces the navigation signal (search cancels its own requests as you type).
async function api(path, { method = 'GET', body, track = true, signal } = {}) {
  const headers = { Authorization: authHeader(session?.token) };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  // Timed for the status line (link.js); a request that gets no answer at all counts as lost.
  const t0 = globalThis.performance?.now();
  let res;
  try {
    res = await fetch(API + path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: signal ?? (track ? activeSignal : undefined),
    });
  } catch (err) {
    if (err.name !== 'AbortError') globalThis.linkSample?.(null);
    throw err;
  }
  globalThis.linkSample?.(globalThis.performance.now() - t0);
  if (res.status === 401 && session && !path.startsWith('/Users/AuthenticateByName')) {
    logout();
    throw new Error('Your session ended. Please sign in again.');
  }
  if (!res.ok) {
    logError('jellyfin', `${method} ${path.split('?')[0]} returned ${res.status}`);
    throw new Error(`Server returned ${res.status}`);
  }
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

// Playback reporting is fire-and-forget; a failed report should never stop playback.
const send = (path, body) => api(path, { method: 'POST', body, track: false }).catch(() => {});

// For optional data (a row, a cast list): a failed request gives null instead of failing
// the page, but navigating away still cancels the page.
const soft = p => p.catch(err => {
  if (err.name === 'AbortError') throw err;
  return null;
});

// Query string helper that drops empty values: qs({ a: 1, b: '' }) -> "a=1".
const qs = o => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== '' && v != null)).toString();

// Artwork puts the token in the query string (ApiKey=) because <img> and CSS can't send headers.
// Low-res artwork (Settings) asks for a fifth of the size and CSS scales it up pixelated;
// data saver asks for half.
const artScale = () => (document.documentElement.dataset.lofi === 'on' ? 0.2 : prefs().dataSaver ? 0.5 : 1);
const posterUrl = (id, h = 480) =>
  `${API}/Items/${id}/Images/Primary?maxHeight=${Math.round(h * artScale())}&quality=90&ApiKey=${session.token}`;
const backdropUrl = id =>
  `${API}/Items/${id}/Images/Backdrop?maxWidth=${Math.round(1280 * artScale())}&quality=85&ApiKey=${session.token}`;

function startSession(r) {
  session = { token: r.AccessToken, userId: r.User.Id, name: r.User.Name };
  store.set('session', session);
}

function signInError(code, retryAfter) {
  const err = new Error(code);
  err.code = code;
  err.retryAfter = retryAfter;
  return err;
}

// Password sign-in goes to the sign-in service (/auth/login), which lets Jellyfin check the
// password and then checks the two-factor code itself. code is the authenticator or recovery
// code, once the service has asked for one. A failure throws with .code: bad_login,
// code_required, bad_code, slow_down (with .retryAfter in seconds), or unreachable.
async function login(user, pw, code) {
  const body = { Username: user, Pw: pw };
  if (code) body.Code = code;
  const res = await fetch('/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: authHeader() },
    body: JSON.stringify(body),
  }).catch(() => null);
  if (!res) throw signInError('unreachable');
  const data = await res.json().catch(() => null);
  // An older install has no sign-in service (nginx answers 404, 405, or the app's own page):
  // sign in with Jellyfin directly, as before. Where the service exists, nginx refuses this.
  if (res.status === 404 || res.status === 405 || (res.ok && !data)) {
    const r = await api('/Users/AuthenticateByName', { method: 'POST', body: { Username: user, Pw: pw } })
      .catch(err => { throw signInError(/401/.test(err.message) ? 'bad_login' : 'unreachable'); });
    return startSession(r);
  }
  if (!res.ok || !data?.AccessToken) throw signInError(data?.error || 'unreachable', data?.retryAfter);
  startSession(data);
}

function logout() {
  globalThis.syncReset?.();   // leave a watch-together group (syncplay.js) while still signed in
  globalThis.castReset?.();   // stop casting and end this sign-in's cast links (cast.js)
  store.del('session');
  session = null;
  // What the last user could reach (Downloads, Jellyseerr) is checked again for the next one.
  trState = null;
  sysAdmin = null;
  meState = null;
  trView = false;
  seerrState = null;
}

// ---------- Preferences ----------

const PREF_DEFAULTS = {
  autoplayNext: true,
  autoSkip: false,
  quality: 'auto',       // Auto, max, or a level id from playback.js
  audioLang: '',         // '' = the file's default audio, or a language code
  subLang: '',           // '' = the file's default, 'off', or a language code
  nightMode: false,      // start with night mode on (quieter loud scenes)
  cueSize: 'medium',     // subtitle look: small, medium, large
  cueBg: 'shadow',       // shadow, box, none
  cueColor: '#ffffff',
  cueFont: 'mono',       // mono, sans, serif
  styledSubs: 'styled',  // ASS/SSA (anime) subtitles: styled (drawn in the browser), burn (by the server), plain
  playerAccent: 'theme', // the player's controls: the theme's signal color, gold, or pink (hud.js)
  dataSaver: false,      // Auto capped at 8 Mbps, smaller artwork
  remoteNav: true,       // arrow keys move focus between controls
  homeGenres: 0,         // genre rows on home: 0 (off), 3, or 6
};

// Remembers a choice per show: { [seriesId]: { audio, sub } }. Keeps the latest 300 shows.
const seriesMemory = () => store.get('seriesMemory') || {};
function rememberSeries(seriesId, key, value) {
  const all = seriesMemory();
  all[seriesId] = { ...all[seriesId], [key]: value };
  const keys = Object.keys(all);
  if (keys.length > 300) delete all[keys[0]];
  store.set('seriesMemory', all);
}
const prefs = () => ({ ...PREF_DEFAULTS, ...store.get('prefs') });
const setPref = (key, value) => store.set('prefs', { ...prefs(), [key]: value });

// ---------- Formatting ----------

const minutesOf = ticks => (ticks ? Math.round(ticks / (60 * TICKS)) : 0);
const epCode = e => `S${e.ParentIndexNumber ?? '?'}E${e.IndexNumber ?? '?'}`;

// ---------- Feedback ----------

// Shows the linear loading indicator at the top of the screen.
function busy(on) { document.body.classList.toggle('busy', on); }

// Snackbar: brief, non-blocking message. Dismisses itself after 4 seconds.
let snackTimer = null;
function snackbar(message) {
  const el = $('#snackbar');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(snackTimer);
  snackTimer = setTimeout(() => el.classList.remove('show'), 4000);
}
