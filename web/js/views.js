// Page renderers. Each takes the view element (plus route arguments) and renders into it.
// Search lives in search.js, playback in player.js, and the settings page in settings.js.

// ---------- Building blocks ----------

// icon is a pixel icon name from icons.js.
const emptyState = (icon, title, text) => `
  <div class="empty empty-${icon}">
    ${px(icon, 'px-lg')}
    <h2 class="title-large">${esc(title)}</h2>
    <p class="body-medium">${esc(text)}</p>
  </div>`;

const backButton = `
  <button class="icon-btn state back" type="button" data-back aria-label="Back">
    <span class="material-symbols-sharp">arrow_back</span>
  </button>`;

const progressBar = pct => `<div class="resume-track"><div class="resume-fill" style="width:${Math.min(100, pct)}%"></div></div>`;

// Corner badge: a check for watched items, or the number of unwatched episodes in a show.
function badge(i) {
  const u = i.UserData || {};
  if (u.Played) return '<span class="badge"><span class="material-symbols-sharp" aria-hidden="true">check</span><span class="sr">Watched</span></span>';
  if (i.Type === 'Series' && u.UnplayedItemCount) return `<span class="badge">${u.UnplayedItemCount}<span class="sr"> unwatched</span></span>`;
  return '';
}

// Poster card, wide card (Continue watching, Next up), or person card. Episodes link
// straight to playback. mark highlights the words of a search query in the title.
function card(i, { wide = false, resume = false, mark = '', fresh = null } = {}) {
  const ep = i.Type === 'Episode';
  const person = i.Type === 'Person';
  const title = ep ? (i.SeriesName || i.Name) : i.Name;
  const sub = ep ? `${epCode(i)} · ${i.Name}` : person ? (i.Role || '') : (i.ProductionYear ?? '');
  const pct = i.UserData?.PlayedPercentage || 0;
  const href = person ? `#/person/${i.Id}` : ep || resume ? `#/play/${i.Id}` : `#/item/${i.Id}`;
  const art = wide ? (ep ? posterUrl(i.Id, 360) : backdropUrl(i.Id)) : posterUrl(i.Id);
  return `
    <a class="card state ${wide ? 'card-wide' : person ? 'card-person' : 'card-poster'}" href="${href}">
      <div class="media" style="background-image:url('${art}')">
        ${person ? '' : badge(i)}
        ${fresh?.has(i.Id) ? '<span class="tag-new" lang="de">Neu<span class="sr"> (new since your last visit)</span></span>' : ''}
      </div>
      <div class="card-text">
        <div class="title">${mark ? highlight(title, mark) : esc(title)}</div>
        <div class="support">${esc(sub)}</div>
      </div>
      ${resume && pct ? progressBar(Math.max(10, Math.round(pct / 10) * 10)) : ''}
    </a>`;
}

const grid = (items, mark = '') => `<div class="grid">${items.map(i => card(i, { mark })).join('')}</div>`;

// opts.icon and opts.de give the heading a pixel icon and a German sub-label.
const carousel = (title, items, opts = {}) => `
  <section class="section">
    ${heading(title, opts.icon, opts.de)}
    <div class="carousel">${items.map(i => card(i, opts)).join('')}</div>
  </section>`;

// Mouse arrows for the rows (.carousel), on every page. Their scrollbars are hidden, so a mouse
// without a sideways wheel had no way along a row. Each row goes in a .row-wrap with a ‹ and a ›
// at its ends, shown on hover with a fine pointer (components.css) and hidden at the end the row
// is already at. They're for the mouse only, so plain divs: a <button> would be a stop for the
// remote's arrows (FOCUSABLE in remote.js), and the keyboard and remote already move along a row
// card by card.
function rowArrows(row) {
  if (row.parentElement?.classList.contains('row-wrap')) return;
  const wrap = document.createElement('div');
  wrap.className = 'row-wrap';
  row.before(wrap);
  wrap.append(row);
  for (const [side, name] of [['prev', 'chevron_left'], ['next', 'chevron_right']]) {
    const arrow = document.createElement('div');
    arrow.className = `row-arrow row-${side}`;
    arrow.setAttribute('aria-hidden', 'true');
    arrow.innerHTML = `<span class="material-symbols-sharp">${name}</span>`;
    arrow.addEventListener('click', () => {
      row.scrollBy({ left: (side === 'prev' ? -1 : 1) * row.clientWidth * 0.85, behavior: 'smooth' });
    });
    wrap.append(arrow);
  }
  // Which ends it's at: checked when the pointer comes over the row (the only time the arrows
  // show) and as it scrolls. A few pixels' slack, as snapping stops at the first card's edge,
  // inside the row's padding.
  const ends = () => {
    wrap.toggleAttribute('data-at-start', row.scrollLeft <= 8);
    wrap.toggleAttribute('data-at-end', row.scrollLeft + row.clientWidth >= row.scrollWidth - 8);
  };
  wrap.addEventListener('pointerenter', ends);
  row.addEventListener('scroll', ends, { passive: true });
  ends();
}

// Rows come with each page, and some a moment later (a title's More like this), so this watches
// the page area rather than each page calling it.
{
  const root = document.getElementById('view');
  const scan = () => root.querySelectorAll('.carousel').forEach(rowArrows);
  if (root) {
    new MutationObserver(scan).observe(root, { childList: true, subtree: true });
    scan();
  }
}

// Episode row: 16:9 still with progress, number, title, runtime, air date, and overview.
// series: true adds the show name and season (for search results).
function episodeRow(e, { series = false, mark = '' } = {}) {
  const u = e.UserData || {};
  const num = series ? epCode(e) : String(e.IndexNumber ?? '').padStart(2, '0');
  const aired = e.PremiereDate ? new Date(e.PremiereDate).toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' }) : '';
  const meta = [minutesOf(e.RunTimeTicks) && `${minutesOf(e.RunTimeTicks)} min`, aired].filter(Boolean).join(' · ');
  return `
    <a class="list-item state" href="#/play/${e.Id}">
      <div class="list-thumb" style="background-image:url('${posterUrl(e.Id, 360)}')">
        ${u.PlayedPercentage && !u.Played ? progressBar(u.PlayedPercentage) : ''}
        ${badge(e)}
      </div>
      <div class="list-text">
        <div class="title"><span class="ep-num">${num}</span>${series ? `${esc(e.SeriesName)} · ` : ''}${mark ? highlight(e.Name, mark) : esc(e.Name)}</div>
        ${meta ? `<div class="meta">${esc(meta)}</div>` : ''}
        <div class="support">${esc(e.Overview || '')}</div>
      </div>
    </a>`;
}

// Marks an item watched or favourite (on: true) or clears the mark.
function setUserFlag(flag, id, on) {
  dropLibraryIndex();
  const path = flag === 'played' ? 'PlayedItems' : 'FavoriteItems';
  return api(`/Users/${session.userId}/${path}/${id}`, { method: on ? 'POST' : 'DELETE', track: false });
}

// Watched and favourite buttons. bindFlags wires them up; onChange runs after a change sticks.
const flagButtons = u => `
  <button class="btn-square state" type="button" data-mark="played" aria-pressed="${!!u.Played}" title="Watched">
    <span class="material-symbols-sharp" aria-hidden="true">check</span><span class="sr">Watched</span>
  </button>
  <button class="btn-square state" type="button" data-mark="fav" aria-pressed="${!!u.IsFavorite}" title="Favorite">
    <span class="material-symbols-sharp" aria-hidden="true">favorite</span><span class="sr">Favorite</span>
  </button>`;

function bindFlags(root, id, onChange) {
  root.querySelectorAll('[data-mark]').forEach(b => {
    b.onclick = async () => {
      const on = b.getAttribute('aria-pressed') !== 'true';
      b.setAttribute('aria-pressed', String(on));
      try {
        await setUserFlag(b.dataset.mark, id, on);
        onChange?.(b.dataset.mark, on);
      } catch (err) {
        b.setAttribute('aria-pressed', String(!on));
        snackbar(err.message);
      }
    };
  });
}

// ---------- Pages ----------

// The sign-in screen. Three steps share the card: name and password, the two-factor code when
// the account has one, and QR sign-in (approved from a device that's already signed in).
function showLogin(view) {
  let creds = null;        // the name and password, kept while the code is asked for
  let recovery = false;    // the code step asks for a recovery code instead
  let stopQr = null;       // stops the QR step's waiting

  view.innerHTML = `
    <div class="login-wrap enter">
      <form class="login-card" id="login">
        <div class="login-head" aria-hidden="true"><span>Auth terminal</span><span>Link: standby</span></div>
        <div class="login-emblem">
          ${px('antenna', 'px-xl px-live')}
          <div class="boot" aria-hidden="true">${[['PWR', 'OK'], ['CRT', 'OK'], ['LINK', 'STANDBY']].map(([k, v], n) =>
            `<span style="--i:${n}">${k.padEnd(10, ' ')}${'.'.repeat(8)} <b>${v}</b></span>`).join('')}</div>
        </div>
        <div class="login-step" id="login-step"></div>
      </form>
    </div>`;
  const form = $('#login');
  const step = $('#login-step');
  const leaveQr = () => { if (stopQr) { stopQr(); stopQr = null; } };
  cleanup = leaveQr;       // navigating away stops the waiting too

  function passwordStep(message = '') {
    leaveQr();
    step.dataset.step = 'password';
    step.innerHTML = `
      <h1 class="headline-small cursor">Sign in</h1>
      <p class="body-medium muted">Use your Jellyfin username and password.</p>
      <label class="field">
        <span>Username</span>
        <input name="user" autocomplete="username" required value="${esc(creds?.user || '')}">
      </label>
      <label class="field">
        <span>Password</span>
        <input name="pw" type="password" autocomplete="current-password">
      </label>
      <p class="error-text" id="err" role="alert">${esc(message)}</p>
      <button class="btn btn-filled btn-large state" type="submit">Connect</button>
      <button class="btn btn-tonal btn-large state" type="button" id="login-qr">Sign in with a QR code</button>`;
    creds = null;
    $('#login-qr').onclick = qrStep;
  }

  function codeStep(message = '') {
    step.dataset.step = 'code';
    step.innerHTML = `
      <h1 class="headline-small cursor">${recovery ? 'Recovery code' : 'Enter your code'}</h1>
      <p class="body-medium muted">${recovery
        ? 'Type one of the recovery codes you saved when you turned two-factor on. Each one works once.'
        : 'Open your authenticator app and type the six-digit code it shows for wapa-box.'}</p>
      <label class="field">
        <span>${recovery ? 'Recovery code' : 'Code'}</span>
        ${recovery
          ? '<input name="code" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="40" required>'
          : '<input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="9" placeholder="000 000" required>'}
      </label>
      <p class="error-text" id="err" role="alert">${esc(message)}</p>
      <button class="btn btn-filled btn-large state" type="submit">Confirm</button>
      <div class="login-alt">
        <button class="btn btn-tonal state" type="button" id="login-recovery">${recovery ? 'Use a code from the app' : 'Use a recovery code'}</button>
        <button class="btn btn-tonal state" type="button" id="login-back">Back</button>
      </div>`;
    $('#login-recovery').onclick = () => { recovery = !recovery; codeStep(); };
    $('#login-back').onclick = () => { recovery = false; passwordStep(); form.pw.focus(); };
    form.code.focus();
  }

  function qrStep() {
    leaveQr();
    creds = null;
    step.dataset.step = 'qr';
    step.innerHTML = `
      <h1 class="headline-small">Sign in with a QR code</h1>
      <p class="body-medium muted">Scan it with a phone that's already signed in to wapa-box. Or open Settings there, choose Sign in another device, and type the code.</p>
      <div class="qr-box" id="qr-box"><span class="body-medium muted">Getting a code…</span></div>
      <p class="quick-code" id="qr-code" hidden></p>
      <p class="body-medium muted" id="qr-state" role="status"></p>
      <p class="error-text" id="err" role="alert"></p>
      <div class="login-alt">
        <button class="btn btn-tonal state" type="button" id="qr-again" hidden>Get a new code</button>
        <button class="btn btn-tonal state" type="button" id="login-back">Use a password instead</button>
      </div>`;
    $('#login-back').onclick = () => { passwordStep(); form.user.focus(); };
    $('#qr-again').onclick = qrStep;
    $('#login-back').focus();
    const failed = message => {
      $('#qr-box').hidden = true;
      $('#qr-code').hidden = true;
      $('#qr-state').textContent = '';
      $('#err').textContent = message;
    };
    stopQr = quickSignIn(({ state, code }) => {
      if (state === 'waiting') {
        $('#qr-box').innerHTML = qrThemed(linkUrl(location.href, code));
        $('#qr-code').textContent = spacedCode(code);
        $('#qr-code').setAttribute('aria-label', `Code ${code.split('').join(' ')}`);
        $('#qr-code').hidden = false;
        $('#qr-state').textContent = 'Waiting for approval on the other device…';
      } else if (state === 'done') {
        route();
      } else if (state === 'off') {
        failed('QR login is switched off on this server. Use your password, or ask whoever runs it to turn on Quick Connect in Jellyfin.');
      } else if (state === 'expired') {
        failed('That code ran out before anyone approved it.');
        $('#qr-again').hidden = false;
        $('#qr-again').focus();
      } else {
        failed('Could not reach the server.');
        $('#qr-again').hidden = false;
      }
    });
  }

  form.onsubmit = async e => {
    e.preventDefault();
    if (step.dataset.step === 'qr') return;
    const asked = step.dataset.step === 'code';
    if (!asked) creds = { user: form.user.value.trim(), pw: form.pw.value };
    $('#err').textContent = '';
    try {
      await login(creds.user, creds.pw, asked ? form.code.value : undefined);
      await seerrSignIn(creds.user, creds.pw);
      creds = null;
      route();
    } catch (err) {
      if (err.code === 'code_required') codeStep(asked ? 'Type the code to go on.' : '');
      else if (err.code === 'bad_login') passwordStep(signInMessage(err));   // also when the password stopped working mid-way
      else if (asked) { $('#err').textContent = signInMessage(err); form.code.select(); }
      else $('#err').textContent = signInMessage(err);
    }
  };

  passwordStep();
}

// Libraries the home page and search cover. Music, books, and playlists are left out.
// Page head on Home and the library pages, as in the redesign mockup: ARCHIVE, a line of fine
// print, and tabs for All (Home), Anime (a library named Anime), Film, and TV. current is
// 'all' or the library key.
function archiveHead(title, sub, views, current) {
  const libs = (views || []).filter(VIDEO_LIBRARY);
  const anime = libs.find(v => /anime/i.test(v.Name));
  const tabs = [
    ['all', 'All', '#/'],
    anime && [anime.Id, 'Anime', `#/library/${anime.Id}`],
    ['airing', 'Airing', '#/airing'],   // what airs this week (airing.js)
    libs.some(v => v.CollectionType === 'movies' && v !== anime) && ['movies', 'Film', '#/library/movies'],
    libs.some(v => v.CollectionType === 'tvshows' && v !== anime) && ['shows', 'TV', '#/library/shows'],
  ].filter(Boolean);
  return `
    <div class="archive-head">
      <div class="archive-title">
        <h1 class="headline-large">${esc(title)}</h1>
        <p class="archive-sub">${sub}</p>
      </div>
      ${tabs.length > 1 ? `
        <nav class="archive-tabs" aria-label="Libraries">
          ${tabs.map(([key, label, href]) => `<a href="${href}"${key === current ? ' aria-current="page"' : ''}>${label}</a>`).join('')}
        </nav>` : ''}
    </div>`;
}

// When this browser last opened Home for this user, for "new since last link". A visit within
// half an hour counts as the same one, so reloading doesn't clear the count.
function lastLink(uid) {
  const key = `lastLink:${uid}`;
  const now = Date.now();
  const s = store.get(key) || {};
  if (!s.cur || now - s.cur > 30 * 60e3) store.set(key, { prev: s.cur || 0, cur: now });
  else store.set(key, { ...s, cur: now });
  return s.cur && now - s.cur > 30 * 60e3 ? s.cur : (s.prev || 0);
}

const VIDEO_LIBRARY = v => !['music', 'books', 'playlists', 'livetv', 'musicvideos'].includes(v.CollectionType);

async function home(view) {
  const uid = session.userId;
  const since = lastLink(uid);
  const [{ Items: views }, { Items: resume }, nextUp, favs, count] = await Promise.all([
    api(`/Users/${uid}/Views`),
    api(`/Users/${uid}/Items/Resume?${qs({ Limit: 12, MediaTypes: 'Video' })}`),
    soft(api(`/Shows/NextUp?${qs({ UserId: uid, Limit: 16 })}`)),
    soft(api(`/Users/${uid}/Items?${qs({ Filters: 'IsFavorite', Recursive: true, IncludeItemTypes: 'Movie,Series', SortBy: 'SortName', Limit: 24 })}`)),
    soft(api(`/Users/${uid}/Items?${qs({ Recursive: true, IncludeItemTypes: 'Movie,Series', Limit: 0 })}`)),
  ]);
  const libs = views.filter(VIDEO_LIBRARY);
  const latest = await Promise.all(libs.map(v =>
    api(`/Users/${uid}/Items/Latest?${qs({ Limit: 16, ParentId: v.Id, Fields: 'DateCreated' })}`).then(items => ({ v, items }))));
  const populated = latest.filter(x => x.items.length);
  // Arrived since the last visit (none on a first visit, when there's nothing to compare with).
  const fresh = new Set(since ? latest.flatMap(x => x.items)
    .filter(i => Date.parse(i.DateCreated) > since).map(i => i.Id) : []);
  const titles = count?.TotalRecordCount;
  const sub = ['Home //', titles != null && `${titles} ${titles === 1 ? 'title' : 'titles'}`,
    fresh.size && `· ${fresh.size} new since last link`].filter(Boolean).join(' ');

  // Optional genre rows: a few random genres, a fresh pick on each visit.
  const genreCount = prefs().homeGenres;
  const genres = genreCount ? await soft(api(`/Genres?${qs({ UserId: uid, IncludeItemTypes: 'Movie,Series', Limit: 80 })}`)) : null;
  const picked = [...(genres?.Items || [])].sort(() => Math.random() - 0.5).slice(0, genreCount);
  const genreRows = await Promise.all(picked.map(g => soft(api(`/Users/${uid}/Items?${qs({
    IncludeItemTypes: 'Movie,Series', Recursive: true, Genres: g.Name, SortBy: 'Random', Limit: 16, Fields: 'ProductionYear',
  })}`)).then(r => ({ name: g.Name, items: r?.Items || [] }))));
  const resuming = new Set(resume.map(i => i.Id));
  const next = (nextUp?.Items || []).filter(i => !resuming.has(i.Id));
  const favorites = favs?.Items || [];

  view.innerHTML = `
    <div class="enter">
      ${archiveHead('Archive', esc(sub), views, 'all')}
      ${resume.length ? carousel('Continue watching', resume, { wide: true, resume: true, icon: 'radio', de: 'Fortsetzen' }) : ''}
      ${next.length ? carousel('Next up', next, { wide: true, icon: 'tape', de: 'Als Nächstes' }) : ''}
      ${populated.map(x => carousel(`Recently received · ${x.v.Name}`, x.items, { icon: 'antenna', de: 'Empfang', fresh })).join('')}
      ${genreRows.filter(g => g.items.length).map(g => carousel(`Genre · ${g.name}`, g.items, { icon: 'eye', de: 'Genre' })).join('')}
      ${favorites.length ? carousel('Favorites', favorites, { icon: 'flower', de: 'Favoriten' }) : ''}
      ${!resume.length && !next.length && !populated.length
        ? emptyState('flower', 'Nothing here yet', 'Add libraries in Jellyfin, then come back.') : ''}
    </div>`;
  homeDownloads(view).catch(() => {});
}

// Library sort orders: label, Jellyfin SortBy, SortOrder.
const SORTS = {
  name: ['A–Z', 'SortName', 'Ascending'],
  added: ['Added', 'DateCreated,SortName', 'Descending'],
  year: ['Year', 'ProductionYear,PremiereDate,SortName', 'Descending'],
  rating: ['Rating', 'CommunityRating,SortName', 'Descending'],
  random: ['Random', 'Random', 'Ascending'],
};
const PAGE_SIZE = 60;

// key is 'movies', 'shows', or a library id. The query holds sort, genre, unwatched, and fav.
async function library(view, key, query) {
  const uid = session.userId;
  const opts = new URLSearchParams(query);
  const sort = SORTS[opts.get('sort')] ? opts.get('sort') : 'name';
  const genre = opts.get('genre') || '';
  const unwatched = opts.get('unwatched') === '1';
  const fav = opts.get('fav') === '1';

  const { Items: views } = await api(`/Users/${uid}/Views`);
  const collection = key === 'movies' ? 'movies' : key === 'shows' ? 'tvshows' : null;
  // Movies and Shows cover every library of that kind (Anime is a shows library too, and may be
  // the only one with anything in it); a library's own page covers just that one.
  const libs = collection ? views.filter(v => v.CollectionType === collection) : views.filter(v => v.Id === key);
  const lib = libs[0];
  const parent = libs.length === 1 ? lib.Id : '';
  const title = collection === 'movies' ? 'Movies' : collection === 'tvshows' ? 'Shows' : (lib?.Name || 'Library');
  if (!lib) {
    view.innerHTML = emptyState('flower', `No ${title.toLowerCase()} library yet`, 'Add one in Jellyfin, then come back.');
    return;
  }

  const params = qs({
    ParentId: parent,
    Recursive: true,
    SortBy: SORTS[sort][1],
    SortOrder: SORTS[sort][2],
    Fields: 'ProductionYear',
    IncludeItemTypes: collection === 'movies' ? 'Movie' : collection === 'tvshows' ? 'Series' : '',
    Filters: [unwatched && 'IsUnplayed', fav && 'IsFavorite'].filter(Boolean).join(','),
    Genres: genre,
  });
  // Random order isn't stable between pages, so it loads one larger page instead.
  const size = sort === 'random' ? 100 : PAGE_SIZE;
  const page = start => api(`/Users/${uid}/Items?${params}&StartIndex=${start}&Limit=${size}`);
  const [first, genres] = await Promise.all([
    page(0),
    soft(api(`/Genres?${qs({ ParentId: parent, IncludeItemTypes: parent ? '' : (collection === 'movies' ? 'Movie' : 'Series'), Recursive: parent ? '' : true, UserId: uid, SortBy: 'SortName' })}`)),
  ]);
  const total = sort === 'random' ? first.Items.length : (first.TotalRecordCount ?? first.Items.length);

  // Link to this page with some options changed ('' removes one).
  const link = change => {
    const o = new URLSearchParams(opts);
    for (const [k, v] of Object.entries(change)) v ? o.set(k, v) : o.delete(k);
    const s = o.toString();
    return `#/library/${key}${s ? `?${s}` : ''}`;
  };
  const chip = (label, href, on, check = false) => `
    <a class="chip state" href="${href}" ${on ? 'aria-current="true"' : ''}>
      ${check ? '<span class="material-symbols-sharp chip-check" aria-hidden="true">check</span>' : ''}${esc(label)}
    </a>`;

  view.innerHTML = `
    <div class="enter">
      ${archiveHead(title, `Archive // ${total} ${total === 1 ? 'record' : 'records'}`, views, collection ? key : lib.Id)}
      <div class="toolbar">
        <div class="chips" role="group" aria-label="Sort">
          ${Object.entries(SORTS).map(([k, [label]]) => chip(label, link({ sort: k === 'name' ? '' : k }), k === sort)).join('')}
        </div>
        <div class="chips" role="group" aria-label="Filter">
          ${chip('Unwatched', link({ unwatched: unwatched ? '' : '1' }), unwatched, true)}
          ${chip('Favorites', link({ fav: fav ? '' : '1' }), fav, true)}
        </div>
      </div>
      ${genres?.Items?.length ? `
        <div class="chips scroll" role="group" aria-label="Genre">
          ${chip('All genres', link({ genre: '' }), !genre)}
          ${genres.Items.map(g => chip(g.Name, link({ genre: g.Name }), g.Name === genre)).join('')}
        </div>` : ''}
      ${first.Items.length
        ? grid(first.Items)
        : emptyState('search', 'Nothing matches', unwatched || fav || genre ? 'Try removing a filter.' : 'This library is empty.')}
      <div class="sentinel" aria-hidden="true"></div>
    </div>`;

  // Infinite scroll: load the next page when the end of the grid comes near.
  let loaded = first.Items.length;
  if (sort === 'random' || loaded >= total) return;
  const gridEl = view.querySelector('.grid');
  const sentinel = view.querySelector('.sentinel');
  let loading = false;
  const io = new IntersectionObserver(async ([entry]) => {
    if (!entry.isIntersecting || loading) return;
    loading = true;
    try {
      const { Items } = await page(loaded);
      gridEl.insertAdjacentHTML('beforeend', Items.map(i => card(i)).join(''));
      loaded += Items.length;
      if (!Items.length || loaded >= total) return io.disconnect();
      // Observe again: if the sentinel is still in view, this fires straight away.
      io.unobserve(sentinel);
      io.observe(sentinel);
    } catch (err) {
      io.disconnect();
      if (err.name !== 'AbortError') snackbar(err.message);
    } finally {
      loading = false;
    }
  }, { rootMargin: '800px 0px' });
  io.observe(sentinel);
  cleanup = () => io.disconnect();
}

// Movie, show, or episode page. Shows get a Next up button, seasons, and episodes.
async function item(view, id) {
  const uid = session.userId;
  const i = await api(`/Users/${uid}/Items/${id}?${qs({ Fields: 'MediaSources' })}`);
  if (i.Type === 'Person') return person(view, id, i);
  const isSeries = i.Type === 'Series';
  const u = i.UserData || {};
  const [similar, nextUp] = await Promise.all([
    soft(api(`/Items/${id}/Similar?${qs({ UserId: uid, Limit: 16 })}`)),
    isSeries ? soft(api(`/Shows/NextUp?${qs({ UserId: uid, SeriesId: id, Limit: 1 })}`)) : null,
  ]);
  const next = nextUp?.Items?.[0];

  // Shows: "2019–" while running, "2019–2023" once ended.
  let years = i.ProductionYear;
  if (isSeries && years) {
    const end = i.EndDate && new Date(i.EndDate).getFullYear();
    if (i.Status === 'Continuing') years = `${years}–`;
    else if (end && end !== years) years = `${years}–${end}`;
  }
  const left = !isSeries && i.RunTimeTicks ? (i.RunTimeTicks - (u.PlaybackPositionTicks || 0)) / TICKS : 0;
  const endsAt = left ? new Date(Date.now() + left * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
  const meta = [
    years,
    i.OfficialRating,
    minutesOf(i.RunTimeTicks) && `${minutesOf(i.RunTimeTicks)} min`,
    i.CommunityRating && `★ ${i.CommunityRating.toFixed(1)}`,
    endsAt && `Ends ${endsAt}`,
  ].filter(Boolean).join(' · ');
  const genres = (i.Genres || []).slice(0, 3).join(' · ');
  const tags = i.MediaSources?.length ? qualityTags(sourceInfo(i.MediaSources[0])) : [];

  const people = i.People || [];
  const crewOf = type => people.filter(p => p.Type === type).slice(0, 3)
    .map(p => `<a href="#/person/${p.Id}">${esc(p.Name)}</a>`).join(', ');
  const crew = [
    crewOf('Director') && `Directed by ${crewOf('Director')}`,
    crewOf('Writer') && `Written by ${crewOf('Writer')}`,
  ].filter(Boolean).join(' · ');
  const cast = people.filter(p => p.Type === 'Actor').slice(0, 20).map(p => ({ ...p, Type: 'Person' }));

  let play = '';
  if (!isSeries) {
    const resumed = u.PlaybackPositionTicks > 0;
    play = `<a class="btn btn-filled btn-large state" href="#/play/${i.Id}">
      <span class="material-symbols-sharp">play_arrow</span>${resumed ? 'Resume' : 'Play'}</a>
      ${resumed ? `<a class="btn btn-tonal btn-large state" href="#/play/${i.Id}?start=0">Start over</a>` : ''}`;
  } else if (next) {
    play = `<a class="btn btn-filled btn-large state" href="#/play/${next.Id}">
      <span class="material-symbols-sharp">play_arrow</span>${next.UserData?.PlaybackPositionTicks > 0 ? 'Resume' : 'Play'} ${epCode(next)}</a>`;
  }
  // Watch together (syncplay.js): what the Play button plays, for a group.
  const togetherItem = !isSeries ? i : next;
  if (togetherItem) {
    play += `<button class="btn btn-tonal btn-large state" type="button" data-together>
      <span class="material-symbols-sharp" aria-hidden="true">group</span>Watch together</button>`;
  }

  view.innerHTML = `
    <div class="enter">
      ${backButton}
      <section class="detail-hero" style="background-image:url('${backdropUrl(i.Id)}')">
        <div class="dossier" aria-hidden="true"><span>Archiv-Nr.</span><b>${archiveCode(i)}</b>${barcode(i.Id)}</div>
        <div class="detail-text">
          ${i.Taglines?.[0] ? `<p class="kicker">// ${esc(i.Taglines[0])}</p>` : ''}
          <h1 class="headline-large">${esc(i.Name)}</h1>
          <p class="body-medium muted">${esc(meta)}</p>
          ${genres ? `<p class="label-large">${esc(genres)}</p>` : ''}
          ${tags.length ? `<p class="filter-line">${tags.map(t => `<span>${esc(t)}</span>`).join('')}</p>` : ''}
          <div class="hero-actions">${play}${flagButtons(u)}</div>
        </div>
      </section>
      ${i.Overview ? `<p class="overview body-large">${esc(i.Overview)}</p>` : ''}
      ${crew ? `<p class="crew body-medium">${crew}</p>` : ''}
      ${isSeries ? `<section class="section" id="eps">${heading('Episodes', 'tape', 'Folgen')}</section>` : ''}
      ${cast.length ? carousel('Cast', cast, { icon: 'idcard', de: 'Besetzung' }) : ''}
      ${similar?.Items?.length ? carousel('More like this', similar.Items, { icon: 'eye', de: 'Ähnliches' }) : ''}
    </div>`;

  let reloadSeason = null;
  bindFlags(view, id, flag => { if (flag === 'played') reloadSeason?.(); });
  view.querySelector('[data-together]')?.addEventListener('click', () => {
    const resumeAt = (togetherItem.UserData?.PlaybackPositionTicks || 0) / TICKS;
    const name = togetherItem.Type === 'Episode' ? `${epCode(togetherItem)}` : togetherItem.Name;
    syncDialog({ itemId: togetherItem.Id, start: resumeAt, resumeAt, title: name });
  });
  seerrTitleButton(view, i).catch(() => {});
  nyaaTitleButton(view, i).catch(() => {});
  seadexTitleSection(view, i).catch(() => {});
  autograbTitleSection(view, i).catch(() => {});
  savedTitleButton(view, i).catch(() => {});
  if (!isSeries) return;

  // Seasons: chips above the episode list, opening on the season of the next episode.
  const { Items: seasons } = await api(`/Shows/${id}/Seasons?${qs({ UserId: uid })}`);
  const eps = $('#eps');
  eps.insertAdjacentHTML('beforeend', `
    <div class="chips scroll" role="group" aria-label="Seasons">
      ${seasons.map(s => `
        <button class="chip state" type="button" data-season="${s.Id}" aria-pressed="false">${esc(s.Name)}</button>`).join('')}
    </div>
    <div class="list" id="list"></div>`);

  const load = async sid => {
    eps.querySelectorAll('[data-season]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.season === sid)));
    const { Items } = await api(`/Shows/${id}/Episodes?${qs({ seasonId: sid, UserId: uid, Fields: 'Overview' })}`);
    $('#list').innerHTML = Items.length
      ? Items.map(e => episodeRow(e)).join('')
      : emptyState('tape', 'No episodes', 'This season has no episodes yet.');
    savedSeasonTools(view, id, sid, Items).catch(() => {});
    reloadSeason = () => load(sid);
  };
  eps.querySelectorAll('[data-season]').forEach(b => { b.onclick = () => load(b.dataset.season); });
  const start = seasons.find(s => s.Id === (next?.SeasonId || next?.ParentId)) || seasons[0];
  if (start) await load(start.Id);
}

// Actor or crew member: photo, details, and their titles in your library.
async function person(view, id, known) {
  const uid = session.userId;
  const [p, { Items }] = await Promise.all([
    known || api(`/Users/${uid}/Items/${id}`),
    api(`/Users/${uid}/Items?${qs({ PersonIds: id, Recursive: true, IncludeItemTypes: 'Movie,Series', SortBy: 'ProductionYear,SortName', SortOrder: 'Descending', Fields: 'ProductionYear' })}`),
  ]);
  // Jellyfin keeps a person's birth date in PremiereDate and death date in EndDate.
  const born = p.PremiereDate && new Date(p.PremiereDate).getFullYear();
  const died = p.EndDate && new Date(p.EndDate).getFullYear();
  const facts = [born && (died ? `${born}–${died}` : `Born ${born}`), p.ProductionLocations?.[0]].filter(Boolean).join(' · ');

  view.innerHTML = `
    <div class="enter">
      ${backButton}
      <section class="person-head">
        <div class="media person-photo" style="background-image:url('${posterUrl(id)}')"></div>
        <div class="person-text">
          <p class="kicker">// Personnel file</p>
          <h1 class="headline-large">${esc(p.Name)}</h1>
          ${facts ? `<p class="body-medium muted">${esc(facts)}</p>` : ''}
          ${p.Overview ? `<p class="overview body-large">${esc(p.Overview)}</p>` : ''}
        </div>
      </section>
      <section class="section">
        ${heading(`In your library · ${Items.length}`, 'movie', 'Filmografie')}
        ${Items.length ? grid(Items) : emptyState('idcard', 'Nothing here', 'No movies or shows with this person.')}
      </section>
    </div>`;
}
