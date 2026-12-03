// Requests: Jellyseerr (or Seerr, its successor) inside wapa-box. Search results gain a
// "Not in your library" section from Jellyseerr's TMDB search, and requesting a title hands
// it to Radarr or Sonarr, which start searching for it. The Requests page tracks them.
// nginx proxies /seerr/ to Jellyseerr (see install.sh). Each browser signs in to Jellyseerr
// with the user's own account, so its permissions, auto-approval, and quotas apply as usual.

const SEERR = '/seerr/api/v1';
const TMDB_IMG = 'https://image.tmdb.org/t/p/';

// Jellyseerr's codes: mediaInfo.status for a title, and status for a request.
const MEDIA = { PENDING: 2, PROCESSING: 3, PARTIAL: 4, AVAILABLE: 5, BLOCKED: 6 };
const REQUEST = { PENDING: 1, APPROVED: 2, DECLINED: 3, FAILED: 4, COMPLETED: 5 };
const MANAGE_REQUESTS = 2 | 16;   // permission bits: admin, manage requests

// Jellyseerr rejects a few characters encodeURIComponent leaves alone, so encode those too.
const seerrEncode = s => encodeURIComponent(s).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

async function seerr(path, { method = 'GET', body, signal } = {}) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  // From outside the home network, nginx lets /seerr/ through only for a wapa-box sign-in, so the
  // Jellyfin sign-in goes along for that check (nginx doesn't pass it on to Jellyseerr).
  if (session?.token) headers.Authorization = authHeader(session.token);
  // With CSRF protection on, Jellyseerr wants its XSRF-TOKEN cookie echoed in a header.
  const xsrf = document.cookie.match(/(?:^|; )XSRF-TOKEN=([^;]+)/);
  if (xsrf) headers['X-XSRF-TOKEN'] = decodeURIComponent(xsrf[1]);
  const res = await fetch(SEERR + path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
    signal,
  });
  if (res.status === 204) return null;
  const json = (res.headers.get('content-type') || '').includes('json');
  const data = json ? await res.json().catch(() => null) : null;
  const fail = (message, status) => Object.assign(new Error(message), { status });
  if (!res.ok) {
    if (res.status !== 401 && res.status !== 403) logError('jellyseerr', `${method} ${path.split('?')[0]} returned ${res.status}`, data?.message);
    throw fail(data?.message || `Jellyseerr returned ${res.status}`, res.status);
  }
  // Without a /seerr/ proxy, nginx answers with the app's own index.html.
  if (!json) throw fail('Jellyseerr is not connected on this server.', 404);
  return data;
}

// ---------- Connection ----------

let seerrState = null;   // Promise<{ ready, version, user, url }>, checked once per page load

// ready: false when nginx doesn't proxy Jellyseerr. user is null until this browser signs in.
function seerrStatus(refresh = false) {
  if (!seerrState || refresh) {
    seerrState = (async () => {
      let status;
      try { status = await seerr('/status'); } catch { return { ready: false }; }
      const [user, pub] = await Promise.all([
        seerr('/auth/me').catch(() => null),
        seerr('/settings/public').catch(() => null),
      ]);
      // Jellyseerr's own pages don't work under /seerr/, so links go to its address.
      const url = pub?.applicationUrl || `${location.protocol}//${location.hostname}:5055`;
      return { ready: true, version: status.version, user, url };
    })();
  }
  return seerrState;
}

// Jellyfin username, or the email of a local Jellyseerr account.
async function seerrLink(name, password) {
  const local = name.includes('@');
  await seerr(local ? '/auth/local' : '/auth/jellyfin', {
    method: 'POST',
    body: local ? { email: name, password } : { username: name, password },
  });
  return seerrStatus(true);
}

async function seerrUnlink() {
  await seerr('/auth/logout', { method: 'POST' }).catch(() => {});
  return seerrStatus(true);
}

// At wapa-box sign-in: sign in to Jellyseerr with the same Jellyfin account, quietly.
async function seerrSignIn(name, password) {
  const st = await seerrStatus(true);
  if (st.ready && !st.user) await seerrLink(name, password).catch(() => {});
}

// At wapa-box sign-out: sign out of Jellyseerr too, so a shared screen is left clean.
function seerrSignOut() {
  seerr('/auth/logout', { method: 'POST' }).catch(() => {});
  seerrState = null;
}

const linkForm = () => `
  <form class="link-form">
    <p class="body-medium muted">Sign in to Jellyseerr with your Jellyfin username and password, or the email of a
      local Jellyseerr account. This browser stays linked until you unlink it or sign out.</p>
    <label class="field">
      <span>Username or email</span>
      <input name="user" value="${esc(session?.name || '')}" autocomplete="username" required>
    </label>
    <label class="field">
      <span>Password</span>
      <input name="pw" type="password" autocomplete="current-password">
    </label>
    <p class="error-text" role="alert"></p>
    <button class="btn btn-filled state" type="submit">Link Jellyseerr</button>
  </form>`;

function bindLinkForm(form, done) {
  form.onsubmit = async e => {
    e.preventDefault();
    const err = form.querySelector('.error-text');
    err.textContent = '';
    try {
      const st = await seerrLink(form.user.value.trim(), form.pw.value);
      if (!st.user) throw new Error('Signed in, but Jellyseerr did not keep the session.');
      done();
    } catch (x) {
      err.textContent = x.status === 401 || x.status === 403
        ? 'Jellyseerr turned that down. Check the password, and that this user may sign in to Jellyseerr.'
        : x.message;
    }
  };
}

// ---------- TMDB titles ----------

const tmdbTitle = m => m?.title || m?.name || m?.originalTitle || m?.originalName || 'Untitled';
const tmdbYear = m => (m?.releaseDate || m?.firstAirDate || '').slice(0, 4);
const tmdbPoster = path => (path ? `${TMDB_IMG}${document.documentElement.dataset.lofi === 'on' ? 'w92' : 'w342'}${path}` : '');
const posterStyle = path => (path ? `style="background-image:url('${tmdbPoster(path)}')"` : '');

// How far the downloads for a title have got, from the Sonarr and Radarr queue items Jellyseerr
// lists in mediaInfo.downloadStatus: null when nothing is queued, else { percent }, where percent
// is null until the sizes are known.
function downloadProgress(info) {
  const queue = info?.downloadStatus || [];
  if (!queue.length) return null;
  const size = queue.reduce((sum, d) => sum + (d.size || 0), 0);
  const left = queue.reduce((sum, d) => sum + (d.sizeLeft || 0), 0);
  return { percent: size > 0 ? Math.min(100, Math.max(0, Math.floor((size - left) * 100 / size))) : null };
}

// A title's state in Jellyseerr as [label, tone] (tone: good, busy, wait, bad), or ['', ''] if
// it can be requested. Jellyseerr can call a title available while its files are still coming
// in, so anything in the download queue wins: "Available" is only said once nothing is.
function mediaState(info) {
  const status = info?.status;
  if (status === MEDIA.BLOCKED) return ['Blocked', 'bad'];
  const dl = downloadProgress(info);
  if (dl) return [dl.percent == null ? 'Downloading' : `Downloading ${dl.percent}%`, 'busy'];
  if (status === MEDIA.PENDING) return ['Requested', 'wait'];
  if (status === MEDIA.PROCESSING) return ['Processing', 'busy'];
  if (status === MEDIA.PARTIAL) return ['Partly available', 'good'];
  if (status === MEDIA.AVAILABLE) return ['Available', 'good'];
  return ['', ''];
}
const mediaLabel = info => mediaState(info)[0];
// In the library for real: Jellyseerr says available, and nothing of it is still downloading.
const mediaArrived = info => info?.status === MEDIA.AVAILABLE && !downloadProgress(info);

const detailCache = new Map();   // "movie:123" -> Promise of Jellyseerr's details, for the Requests page
const mediaDetails = (type, id) => {
  const key = `${type}:${id}`;
  if (!detailCache.has(key)) detailCache.set(key, seerr(`/${type === 'tv' ? 'tv' : 'movie'}/${id}`).catch(() => null));
  return detailCache.get(key);
};

// ---------- Search results ----------

const found = new Map();   // "movie:123" -> search result, for the request dialog

// Request results only make sense for free text about movies or shows, without watch-state filters.
const wantsRequests = q => !!q.text && !q.flags.length && !q.genres.length && q.minRating == null
  && (!q.types.length || q.types.includes('Movie') || q.types.includes('Series'));

// Fills the search page's slot with titles from Jellyseerr that aren't in the library yet.
async function fillRequestSlot(slot, q, signal) {
  const st = await seerrStatus();
  if (!st.ready || signal.aborted) return;
  if (!st.user) {
    slot.innerHTML = '<p class="notice">Not finding it? <a href="#/requests">Link Jellyseerr</a> to request titles that aren\'t in your library.</p>';
    return;
  }
  let data;
  try {
    data = await seerr(`/search?query=${seerrEncode(q.text)}&page=1`, { signal });
  } catch (err) {
    if (err.name !== 'AbortError') slot.innerHTML = `<p class="notice">Jellyseerr search failed: ${esc(err.message)}</p>`;
    return;
  }
  const kinds = { movie: 'Movie', tv: 'Series' };
  const results = (data.results || []).filter(m => kinds[m.mediaType]
    && (!q.types.length || q.types.includes(kinds[m.mediaType]))
    && !mediaArrived(m.mediaInfo)
    && (!q.years || (+tmdbYear(m) >= q.years[0] && +tmdbYear(m) <= q.years[1])));
  if (!results.length) return;

  slot.innerHTML = `
    <section class="section">
      ${heading(`Not in your library · ${results.length}`, 'antenna', 'Anfragen')}
      <p class="body-medium muted section-note">From Jellyseerr. Requesting a title sends it to Radarr or Sonarr to search for.</p>
      <div class="grid">${results.map(m => requestCard(m, q.text)).join('')}</div>
    </section>`;
  slot.onclick = e => {
    const b = e.target.closest('[data-request]');
    if (b) openRequest(b.dataset.request, b);
  };
}

function requestCard(m, mark) {
  const key = `${m.mediaType}:${m.id}`;
  found.set(key, m);
  const label = mediaLabel(m.mediaInfo);
  return `
    <button class="card card-poster request-card state" type="button" data-request="${key}">
      <div class="media" ${posterStyle(m.posterPath)}>
        <span class="status-tag" ${label ? '' : 'hidden'}>${esc(label)}</span>
      </div>
      <div class="card-text">
        <div class="title">${highlight(tmdbTitle(m), mark)}</div>
        <div class="support">${esc([tmdbYear(m), m.mediaType === 'tv' ? 'Show' : 'Movie'].filter(Boolean).join(' · '))}</div>
      </div>
    </button>`;
}

// ---------- Request dialog ----------

let dialog = null;

// Seasons of a show (specials left out), marking those already available, downloading, or requested.
function seasonChoices(tv) {
  const queue = tv.mediaInfo?.downloadStatus || [];
  const state = new Map((tv.mediaInfo?.seasons || []).map(s => [s.seasonNumber, s.status]));
  (tv.mediaInfo?.requests || []).filter(r => r.status !== REQUEST.DECLINED).forEach(r =>
    (r.seasons || []).forEach(s => {
      if ((state.get(s.seasonNumber) || 0) < MEDIA.PENDING) state.set(s.seasonNumber, MEDIA.PENDING);
    }));
  return (tv.seasons || []).filter(s => s.seasonNumber > 0).map(s => {
    const status = state.get(s.seasonNumber) || 0;
    // Sonarr's queue items name their episode, so each season gets its own percentage.
    const downloadStatus = queue.filter(d => d.episode?.seasonNumber === s.seasonNumber);
    return { n: s.seasonNumber, episodes: s.episodeCount, label: mediaLabel({ status, downloadStatus }), taken: status >= MEDIA.PENDING };
  });
}

async function openRequest(key, card) {
  const m = found.get(key);
  const [type, id] = key.split(':');
  let seasons = [];
  if (type === 'tv') {
    try {
      seasons = seasonChoices(await seerr(`/tv/${id}`));
    } catch (err) {
      snackbar(err.message);
      return;
    }
  }
  const status = m.mediaInfo?.status;
  const closed = status === MEDIA.BLOCKED
    || (type === 'movie' && status >= MEDIA.PENDING)
    || (type === 'tv' && seasons.length > 0 && seasons.every(s => s.taken));
  const title = tmdbTitle(m);
  const meta = [tmdbYear(m), type === 'tv' ? 'Show' : 'Movie', m.voteAverage && `★ ${m.voteAverage.toFixed(1)}`].filter(Boolean).join(' · ');

  if (!dialog) {
    dialog = document.createElement('dialog');
    dialog.className = 'request-dialog';
    dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close(); });
    document.body.append(dialog);
  }
  dialog.innerHTML = `
    <form method="dialog" class="request-panel">
      <div class="login-head" aria-hidden="true"><span>Request terminal</span><span>Jellyseerr</span></div>
      <div class="request-body">
        <div class="media request-art" ${posterStyle(m.posterPath)}></div>
        <div class="request-text">
          <h2 class="headline-small">${esc(title)}</h2>
          <p class="support">${esc(meta)}</p>
          ${mediaLabel(m.mediaInfo) ? `<p class="label-large">${esc(mediaLabel(m.mediaInfo))}</p>` : ''}
          ${m.overview ? `<p class="body-medium muted request-overview">${esc(m.overview)}</p>` : ''}
        </div>
      </div>
      ${seasons.length ? `
        <fieldset class="seasons">
          <legend>Seasons</legend>
          ${seasons.map(s => `
            <label class="season ${s.taken ? 'taken' : ''}">
              <input type="checkbox" value="${s.n}" ${s.taken ? 'disabled' : 'checked'}>
              <span>Season ${s.n}</span>
              <span class="support">${esc(s.label || `${s.episodes ?? '?'} episodes`)}</span>
            </label>`).join('')}
        </fieldset>` : ''}
      <p class="error-text" role="alert"></p>
      <div class="actions">
        ${closed ? '' : '<button class="btn btn-filled state" type="submit" value="request">Request</button>'}
        <button class="btn btn-tonal state" value="close">Close</button>
      </div>
    </form>`;

  const form = dialog.querySelector('form');
  form.onsubmit = async e => {
    if (e.submitter?.value !== 'request') return;
    e.preventDefault();
    const err = form.querySelector('.error-text');
    const picked = [...form.querySelectorAll('.seasons input:checked')].map(i => +i.value);
    if (type === 'tv' && !picked.length) { err.textContent = 'Pick at least one season.'; return; }
    e.submitter.disabled = true;
    try {
      const req = await seerr('/request', {
        method: 'POST',
        body: type === 'tv' ? { mediaType: 'tv', mediaId: +id, seasons: picked } : { mediaType: 'movie', mediaId: +id },
      });
      const approved = req?.status === REQUEST.APPROVED;
      m.mediaInfo = { ...m.mediaInfo, status: approved ? MEDIA.PROCESSING : MEDIA.PENDING };
      const tag = card?.querySelector('.status-tag');
      if (tag) { tag.textContent = mediaLabel(m.mediaInfo); tag.hidden = false; }
      dialog.close();
      snackbar(approved ? `${title}: approved, searching now.` : `${title}: requested, waiting for approval.`);
    } catch (x) {
      err.textContent = x.message;
      e.submitter.disabled = false;
    }
  };
  if (!dialog.open) dialog.showModal();
}

// ---------- Requests page ----------

const REQUEST_FILTERS = [['All', 'all'], ['Pending', 'pending'], ['Processing', 'processing'], ['Available', 'available'], ['Failed', 'failed']];

// What Jellyseerr knows about the part of a title a request asked for. For a show that's the
// seasons it named, when Jellyseerr lists them: a request for season 2 isn't partly available
// because season 1 is, and isn't downloading because season 3 is.
function requestedMedia(r) {
  const media = r.media || {};
  const asked = (r.seasons || []).map(s => s.seasonNumber);
  if (r.type !== 'tv' || !asked.length) return media;
  const downloadStatus = (media.downloadStatus || []).filter(d => !d.episode || asked.includes(d.episode.seasonNumber));
  if (!media.seasons?.length) return { ...media, downloadStatus };
  const got = asked.map(n => media.seasons.find(s => s.seasonNumber === n)?.status || 0);
  const here = s => s === MEDIA.AVAILABLE || s === MEDIA.PARTIAL;
  const status = got.every(s => s === MEDIA.AVAILABLE) ? MEDIA.AVAILABLE
    : got.some(here) ? MEDIA.PARTIAL
    : here(media.status) ? MEDIA.PROCESSING : media.status;
  return { ...media, status, downloadStatus };
}

// What a request looks like now: label and tone (good, busy, wait, bad). Jellyseerr marking the
// request completed isn't taken as "Available": that needs the title itself to be available with
// nothing still downloading, and when Jellyseerr's data can't tell, it's "Processing".
function requestState(r) {
  if (r.status === REQUEST.PENDING) return ['Pending approval', 'wait'];
  if (r.status === REQUEST.DECLINED) return ['Declined', 'bad'];
  if (r.status === REQUEST.FAILED) return ['Failed', 'bad'];
  const [label, tone] = mediaState(requestedMedia(r));
  if (label && label !== 'Requested') return [label, tone];
  return r.status === REQUEST.COMPLETED ? ['Processing', 'busy'] : ['Approved', 'busy'];
}

// The request's title is in the library for real (see mediaArrived), for the bell.
const requestArrived = r => mediaArrived(requestedMedia(r));

const relTime = new Intl.RelativeTimeFormat([], { numeric: 'auto' });
function ago(iso) {
  if (!iso) return '';
  const s = (new Date(iso) - Date.now()) / 1000;
  for (const [unit, n] of [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]]) {
    if (Math.abs(s) >= n) return relTime.format(Math.round(s / n), unit);
  }
  return relTime.format(0, 'second');
}

function requestRow(r, d, user, canManage) {
  const title = d ? tmdbTitle(d) : `TMDB ${r.media?.tmdbId ?? '?'}`;
  const [label, tone] = requestState(r);
  const seasons = r.type === 'tv' && r.seasons?.length
    ? `${r.seasons.length === 1 ? 'Season' : 'Seasons'} ${r.seasons.map(s => s.seasonNumber).join(', ')}` : '';
  const meta = [r.type === 'tv' ? 'Show' : 'Movie', seasons, r.requestedBy?.displayName && `by ${r.requestedBy.displayName}`, ago(r.createdAt)]
    .filter(Boolean).join(' · ');
  const button = (act, text, filled = false) =>
    `<button class="btn btn-small ${filled ? 'btn-filled' : 'btn-tonal'} state" type="button" data-act="${act}" data-id="${r.id}">${text}</button>`;
  const actions = [
    canManage && r.status === REQUEST.PENDING && button('approve', 'Approve', true),
    canManage && r.status === REQUEST.PENDING && button('decline', 'Decline'),
    canManage && r.status === REQUEST.FAILED && button('retry', 'Retry', true),
    !canManage && r.requestedBy?.id === user.id && r.status === REQUEST.PENDING && button('cancel', 'Cancel'),
    canManage && button('delete', 'Delete'),
  ].filter(Boolean).join('');
  // Available titles link to the library search for them.
  const name = tone === 'good' ? `<a href="#/search/${encodeURIComponent(title)}">${esc(title)}</a>` : esc(title);
  return `
    <div class="list-item request-row">
      <div class="list-thumb poster" ${posterStyle(d?.posterPath)}></div>
      <div class="list-text">
        <div class="title">${name}${tmdbYear(d) ? ` <span class="muted">${tmdbYear(d)}</span>` : ''}</div>
        <div class="meta">${esc(meta)}</div>
        <span class="status-tag inline tone-${tone}">${esc(label)}</span>
      </div>
      ${actions ? `<div class="row-actions">${actions}</div>` : ''}
    </div>`;
}

// Tabs at the top of the Requests page. Jobs (seerrjobs.js) is there for admins and accounts trusted with it.
const requestTabs = (current, jobs = false) => `
  <div class="chips" role="tablist" aria-label="Requests">
    <a class="chip state" role="tab" href="#/requests" aria-current="${current === 'list'}">My requests</a>
    <a class="chip state" role="tab" href="#/requests?view=discover" aria-current="${current === 'discover'}">Discover</a>
    ${jobs ? `<a class="chip state" role="tab" href="#/requests?view=jobs" aria-current="${current === 'jobs'}">Jobs</a>` : ''}
  </div>`;

// Discover rows from Jellyseerr (TMDB). 16 is TMDB's Animation genre and 210024 its "anime" keyword.
const DISCOVER_ROWS = [
  ['Trending', '/discover/trending?page=1', null, 'antenna', 'Im Trend'],
  ['Anime', '/discover/tv?page=1&genre=16&keywords=210024', 'tv', 'flower', 'Anime'],
  ['Coming soon · Movies', '/discover/movies/upcoming?page=1', 'movie', 'movie', 'Demnächst'],
  ['Coming soon · Shows', '/discover/tv/upcoming?page=1', 'tv', 'tv', 'Demnächst'],
];

// Search box for requesting: Jellyseerr's TMDB search, as you type. On the My requests tab,
// typing switches to Discover, which shows the results.
const requestSearch = q => `
  <form class="request-search" role="search" id="req-search">
    <span class="material-symbols-sharp" aria-hidden="true">search</span>
    <input name="q" type="search" value="${esc(q)}" placeholder="Search for a movie or show to request"
      aria-label="Search for a movie or show to request" autocomplete="off" spellcheck="false">
  </form>`;

function bindRequestSearch(view, onQuery) {
  const form = view.querySelector('#req-search');
  const input = form.q;
  let timer = null;
  form.onsubmit = e => { e.preventDefault(); clearTimeout(timer); onQuery(input.value.trim()); };
  input.oninput = () => { clearTimeout(timer); timer = setTimeout(() => onQuery(input.value.trim()), 300); };
  return input;
}

async function discoverPage(view, query = '') {
  const q0 = new URLSearchParams(query).get('q') || '';
  const rows = await Promise.all(DISCOVER_ROWS.map(([, path, type]) => seerr(path, { signal: activeSignal })
    .then(d => (d.results || []).map(m => ({ mediaType: type, ...m })).filter(m => m.mediaType === 'movie' || m.mediaType === 'tv'))
    .catch(err => { if (err.name === 'AbortError') throw err; return []; })));
  view.innerHTML = `
    <div class="enter">
      <p class="kicker">// Requisitions · discover</p>
      <h1 class="headline-large">Requests</h1>
      ${requestTabs('discover', await seerrJobsAllowed())}
      ${requestSearch(q0)}
      <div id="req-results"></div>
      <div id="req-rows">
      <p class="body-medium muted section-note">From Jellyseerr. Pick a title to request it; ones you already have are marked.</p>
      ${rows.some(r => r.length) ? DISCOVER_ROWS.map(([title, , , icon, de], n) => (rows[n].length ? `
        <section class="section">
          ${heading(title, icon, de)}
          <div class="carousel">${rows[n].map(m => requestCard(m, '')).join('')}</div>
        </section>` : '')).join('')
        : emptyState('nosignal', 'Nothing to show', 'Jellyseerr returned no titles. Check its connection to TMDB.')}
      </div>
    </div>`;
  // On this page's own root: #view outlives the page, and a handler there would also fire on
  // request cards in Search.
  view.querySelector('.enter').onclick = e => {
    const b = e.target.closest('[data-request]');
    if (b) openRequest(b.dataset.request, b);
  };

  // Results replace the Discover rows while there's a search, and the address keeps the search
  // so Back returns to it.
  const results = $('#req-results');
  const rowsEl = $('#req-rows');
  let ctl = null;
  const search = async q => {
    ctl?.abort();
    history.replaceState(null, '', `#/requests?view=discover${q ? `&q=${encodeURIComponent(q)}` : ''}`);
    rowsEl.hidden = !!q;
    if (!q) { results.innerHTML = ''; return; }
    ctl = new AbortController();
    try {
      const data = await seerr(`/search?query=${seerrEncode(q)}&page=1`, { signal: ctl.signal });
      const hits = (data.results || []).filter(m => m.mediaType === 'movie' || m.mediaType === 'tv');
      results.innerHTML = hits.length ? `
        <section class="section">
          ${heading(`Results for “${q}” · ${hits.length}`, 'search', 'Suche')}
          <div class="grid">${hits.map(m => requestCard(m, q)).join('')}</div>
        </section>`
        : emptyState('search', 'Nothing found', 'Try another spelling, the original title, or fewer words.');
    } catch (err) {
      if (err.name !== 'AbortError') results.innerHTML = emptyState('nosignal', 'Search failed', err.message);
    }
  };
  const input = bindRequestSearch(view, search);
  if (q0) {
    search(q0);
    input.focus();
    input.setSelectionRange(q0.length, q0.length);
  }
}

// Title pages: a Request button for a show's seasons that aren't in the library or requested yet.
async function seerrTitleButton(view, item) {
  const tmdbId = item.ProviderIds?.Tmdb;
  if (item.Type !== 'Series' || !tmdbId) return;
  const st = await seerrStatus();
  if (!st.ready || !st.user) return;
  const tv = await seerr(`/tv/${tmdbId}`).catch(() => null);
  const missing = tv ? seasonChoices(tv).filter(s => !s.taken).length : 0;
  const actions = view.querySelector('.hero-actions');
  if (!missing || !actions || !location.hash.includes(item.Id)) return;
  const key = `tv:${tmdbId}`;
  found.set(key, { mediaType: 'tv', ...tv });
  actions.insertAdjacentHTML('beforeend', `
    <button class="btn btn-tonal state" type="button" data-seerr-title>
      <span class="material-symbols-sharp" aria-hidden="true">playlist_add</span>Request ${missing} more season${missing === 1 ? '' : 's'}
    </button>`);
  actions.querySelector('[data-seerr-title]').onclick = () => openRequest(key, null);
}

async function requestsPage(view, query) {
  const head = '<p class="kicker">// Requisitions</p><h1 class="headline-large">Requests</h1>';
  const st = await seerrStatus();
  if (!st.ready) {
    view.innerHTML = `<div class="enter">${head}${emptyState('nosignal', 'Requests are not set up',
      'Install Jellyseerr with sudo ./install.sh --with-seerr, or connect one you already run with sudo SEERR_URL=http://host:5055 ./install.sh.')}</div>`;
    return;
  }
  // Jellyseerr's jobs don't need this browser linked to Jellyseerr: wapa-box passes them on.
  const jobsTab = await seerrJobsAllowed();
  if (jobsTab && new URLSearchParams(query).get('view') === 'jobs') return seerrJobsPage(view);
  if (!st.user) {
    view.innerHTML = `<div class="enter">${head}${linkForm()}</div>`;
    bindLinkForm(view.querySelector('.link-form'), () => route());
    return;
  }

  if (new URLSearchParams(query).get('view') === 'discover') return discoverPage(view, query);
  const wanted = new URLSearchParams(query).get('filter');
  const filter = REQUEST_FILTERS.some(([, v]) => v === wanted) ? wanted : 'all';
  const data = await seerr(`/request?${qs({ take: 50, skip: 0, sort: 'added', filter })}`, { signal: activeSignal });
  const results = data.results || [];
  const details = await Promise.all(results.map(r => mediaDetails(r.type, r.media?.tmdbId)));
  const canManage = ((st.user.permissions || 0) & MANAGE_REQUESTS) !== 0;
  const total = data.pageInfo?.results ?? results.length;

  view.innerHTML = `
    <div class="enter">
      <p class="kicker">// Requisitions · ${total} on file</p>
      <h1 class="headline-large">Requests</h1>
      ${requestTabs('list', jobsTab)}
      ${requestSearch('')}
      <div class="chips" role="group" aria-label="Show">
        ${REQUEST_FILTERS.map(([label, v]) => `
          <a class="chip state" href="#/requests${v === 'all' ? '' : `?filter=${v}`}" ${v === filter ? 'aria-current="true"' : ''}>${label}</a>`).join('')}
      </div>
      ${results.length
        ? `<div class="list" id="requests">${results.map((r, n) => requestRow(r, details[n], st.user, canManage)).join('')}</div>`
        : emptyState('list', 'No requests', filter === 'all' ? 'Search for something that isn\'t in your library to request it.' : 'Nothing with this status.')}
      <p class="body-medium muted section-note">
        <a href="${esc(st.url)}" target="_blank" rel="noopener">Open Jellyseerr</a> for request settings, users, and quotas.
      </p>
    </div>`;

  bindRequestSearch(view, q => { if (q) location.hash = `#/requests?view=discover&q=${encodeURIComponent(q)}`; });
  const list = $('#requests');
  if (!list) return;
  list.onclick = async e => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const { act, id } = b.dataset;
    // Declining and deleting ask first (seerrjobs.js): neither can be taken back here.
    const name = b.closest('.request-row')?.querySelector('.title')?.firstChild?.textContent?.trim() || 'this request';
    if (act === 'decline' && !await seerrConfirm(`Decline ${name}?`, 'Whoever asked sees it declined, and it is not downloaded. They can request it again.', 'Decline')) return;
    if (act === 'delete' && !await seerrConfirm(`Delete the request for ${name}?`,
      'It goes from Jellyseerr\'s list for good. Anything already downloaded stays in the library, and Sonarr or Radarr keep the title.', 'Delete')) return;
    b.disabled = true;
    try {
      if (act === 'cancel' || act === 'delete') await seerr(`/request/${id}`, { method: 'DELETE' });
      else await seerr(`/request/${id}/${act}`, { method: 'POST' });
      snackbar({ approve: 'Approved. Searching now.', decline: 'Declined.', retry: 'Sent again.', cancel: 'Request cancelled.', delete: 'Request deleted.' }[act]);
      route();
    } catch (err) {
      b.disabled = false;
      snackbar(err.status === 403 ? 'Jellyseerr says you need the Manage Requests permission for this.' : err.status === 409 ? 'Jellyseerr says that request has already moved on. Refresh the list.' : err.message);
    }
  };
}

// ---------- Settings section ----------

async function renderSeerrSettings(el) {
  const st = await seerrStatus();
  if (!st.ready) {
    el.innerHTML = `<p class="body-medium muted">Jellyseerr isn't connected on this server. Install it with
      <code>sudo ./install.sh --with-seerr</code>, or connect one you already run with
      <code>sudo SEERR_URL=http://host:5055 ./install.sh</code>.</p>`;
    return;
  }
  if (!st.user) {
    el.innerHTML = linkForm();
    bindLinkForm(el.querySelector('.link-form'), () => renderSeerrSettings(el));
    return;
  }
  el.innerHTML = `
    <dl class="facts">
      <dt>Jellyseerr</dt><dd>${esc(st.version || '')}</dd>
      <dt>Linked as</dt><dd>${esc(st.user.displayName || st.user.username || st.user.email || '')}</dd>
    </dl>
    <div class="actions">
      <a class="btn btn-tonal state" href="${esc(st.url)}" target="_blank" rel="noopener">Open Jellyseerr</a>
      <button class="btn btn-tonal state" type="button" data-unlink>Unlink</button>
    </div>`;
  el.querySelector('[data-unlink]').onclick = async () => {
    await seerrUnlink();
    renderSeerrSettings(el);
  };
}
