// Nyaa search: find anime releases on nyaa.si and send one to Transmission. The server asks Nyaa
// for its search feed (nginx.conf, /nyaa/rss) only when someone searches, keeps each answer for
// 10 minutes, and only lets accounts that may manage downloads search. Nyaa may block servers
// that ask too often, so this never searches by itself: not as you type, not in the background.
// (Auto-download, airing.py on the server, searches for new episodes on its own, rarely, through
// the same cache; it reads release names with a Python copy of nyaaTitle below, so a change to
// one goes in the other too. tests/airing_test.py checks they agree.)

const NYAA = '/nyaa/rss';
const NYAA_KEEP_MS = 10 * 60e3;   // as long as the server keeps an answer
// Nyaa's anime categories, English subtitles first, since that's what most people want.
const NYAA_CATEGORIES = [['1_2', 'English subs'], ['1_4', 'Raw'], ['1_3', 'Other languages'], ['1_0', 'All anime']];
const NYAA_SORTS = {
  seeders: ['Most seeders', (a, b) => b.seeders - a.seeders || b.date - a.date],
  date: ['Newest', (a, b) => b.date - a.date],
  size: ['Smallest', (a, b) => a.size - b.size],
};
// The trackers Nyaa's own magnet links carry.
const NYAA_TRACKERS = [
  'http://nyaa.tracker.wf:7777/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://tracker.torrent.eu.org:451/announce',
];

// ---------- Reading what Nyaa sends ----------

// "1.4 GiB" -> bytes.
const NYAA_UNITS = { b: 0, bytes: 0, kib: 1, mib: 2, gib: 3, tib: 4 };
function nyaaSize(text) {
  const m = /^\s*([\d.]+)\s*([a-z]+)\s*$/i.exec(text || '');
  const k = m && NYAA_UNITS[m[2].toLowerCase()];
  return m && k != null ? Math.round(parseFloat(m[1]) * 1024 ** k) : 0;
}

// What a release's name says: release group, picture size, and which episodes.
// "[SubsPlease] Sousou no Frieren - 28 (1080p) [A1B2C3D4].mkv" -> group SubsPlease, 1080p, episode 28.
function nyaaTitle(title) {
  const t = String(title || '');
  const group = /^\s*\[([^\]]+)\]/.exec(t)?.[1].trim() || '';
  const res = /\b(2160|1080|720|480)[pi]\b/i.exec(t)?.[1]
    || /\b\d{3,4}x(2160|1080|720|480)\b/.exec(t)?.[1]
    || (/\b(?:4K|UHD)\b/.test(t) ? '2160' : '');
  // The name without its tags: [group], [hash], and (1080p HEVC)-style notes.
  const bare = t.replace(/\[[^\]]*\]/g, ' ')
    .replace(/\([^()]*\b(?:\d{3,4}p|x26[45]|HEVC|AVC|AAC|FLAC|BD|BDRip|WEB|WEB-?DL|10.?bit)\b[^()]*\)/gi, ' ');
  const out = { group, resolution: res ? `${res}p` : '', season: null, episode: null, episodes: null, batch: false };

  const se = /\bS(\d{1,2})E(\d{1,4})(?:v\d+)?\b/i.exec(bare);
  const range = /(?:^|[\s(])(?:E|EP)?(\d{1,4})(?:-|\s*~\s*)(?:E|EP)?(\d{1,4})(?=[\s)\]]|$)/i.exec(bare);
  const dash = /\s-\s(\d{1,4})(?:v\d+)?(?=[\s.\[(]|$)/.exec(bare);
  const word = /\b(?:EP?|Episode\s*)(\d{1,4})\b/i.exec(bare);
  const season = /\b(?:S|Season\s*)(\d{1,2})\b(?!\s*E\d)/i.exec(bare);
  if (se) {
    out.season = +se[1];
    out.episode = +se[2];
  } else if (range && +range[1] < +range[2]) {
    out.episodes = [+range[1], +range[2]];
    out.batch = true;
  } else if (dash) {
    out.episode = +dash[1];
  } else if (word) {
    out.episode = +word[1];
  }
  if (!se && season) out.season = +season[1];
  if (/\b(?:batch|complete)\b/i.test(t) || (out.season != null && out.episode == null && !out.episodes)) out.batch = true;
  return out;
}

// A magnet link Transmission can start from: the info hash, the name, and Nyaa's trackers.
// Empty when the hash isn't one.
function nyaaMagnet(hash, title) {
  if (!/^[0-9a-f]{40}$/i.test(hash || '')) return '';
  return `magnet:?xt=urn:btih:${hash.toLowerCase()}&dn=${encodeURIComponent(title || '')}`
    + NYAA_TRACKERS.map(t => `&tr=${encodeURIComponent(t)}`).join('');
}

// One <item> of the feed, as plain fields.
function nyaaItem(el) {
  const f = {};
  for (const c of el.children) f[c.localName] = (c.textContent || '').trim();
  if (!f.title) return null;
  const num = v => Math.max(0, parseInt(v, 10) || 0);
  const date = Date.parse(f.pubDate || '');
  return {
    title: f.title,
    page: /^https:\/\/nyaa\.si\/view\/\d+$/.test(f.guid || '') ? f.guid : '',
    torrent: /^https:\/\/nyaa\.si\/download\/\d+\.torrent$/.test(f.link || '') ? f.link : '',
    date: Number.isNaN(date) ? 0 : date,
    seeders: num(f.seeders),
    leechers: num(f.leechers),
    downloads: num(f.downloads),
    size: nyaaSize(f.size),
    hash: (f.infoHash || '').toLowerCase(),
    category: f.category || '',
    trusted: /^yes$/i.test(f.trusted || ''),
    remake: /^yes$/i.test(f.remake || ''),
    magnet: nyaaMagnet(f.infoHash, f.title),
    ...nyaaTitle(f.title),
  };
}

// The feed's text -> a list of releases. Throws when it isn't Nyaa's feed at all.
function parseNyaaRss(text, Parser = globalThis.DOMParser) {
  const doc = new Parser().parseFromString(String(text || ''), 'application/xml');
  if (doc.getElementsByTagName('parsererror').length || !doc.getElementsByTagName('channel').length) {
    throw new Error("Nyaa sent something that isn't a list of results. Try again in a few minutes.");
  }
  return [...doc.getElementsByTagName('item')].map(nyaaItem).filter(Boolean);
}

// What went wrong, from the server's answer.
function nyaaError(status) {
  if (status === 401) return 'Sign in again to search Nyaa.';
  if (status === 403) return "Your account can't add downloads, so it can't search Nyaa either.";
  if (status === 404) return "Nyaa search isn't set up on this server yet. Run ./setup.sh install on the server to add it.";
  if (status === 400) return "Nyaa search couldn't use that. Try fewer or simpler words.";
  if (status === 429) return 'That was a lot of searches in a short time. Wait a minute, then try again.';
  return "Nyaa isn't answering right now. Try again in a few minutes.";
}

// ---------- Asking ----------

// Searches already made on this device, so Back and the category chips don't ask again.
const nyaaSeen = new Map();

async function nyaaSearch({ q, c, f }, signal) {
  const url = `${NYAA}?q=${encodeURIComponent(q)}&c=${c}&f=${f}`;
  const seen = nyaaSeen.get(url);
  if (seen && Date.now() - seen.at < NYAA_KEEP_MS) return { ...seen, again: true };
  let res;
  try {
    res = await fetch(url, { headers: { Authorization: authHeader(session?.token) }, signal });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw new Error("Couldn't reach the server.");
  }
  if (!res.ok) {
    if (res.status >= 500) logError('nyaa', `search returned ${res.status}`);
    throw new Error(nyaaError(res.status));
  }
  const text = await res.text();
  // An install from before Nyaa search answers with the app's own page instead.
  if (/html/i.test(res.headers.get('Content-Type') || '') || /^\s*<!doctype html/i.test(text)) throw new Error(nyaaError(404));
  const out = { items: parseNyaaRss(text), at: Date.now(), cached: res.headers.get('X-Cache-Status') === 'HIT' };
  nyaaSeen.set(url, out);
  if (nyaaSeen.size > 30) nyaaSeen.delete(nyaaSeen.keys().next().value);
  return out;
}

// Whether this account may search: Transmission is set up and the account may manage downloads.
async function nyaaStatus() {
  const st = await trStatus();
  return { ready: !!st.ready && !st.view, view: !!st.view, denied: !!st.denied, error: st.error };
}

// ---------- Anime title pages ----------

// Anime by its ids (AniList, AniDB...), its genres or tags, or animation with a Japanese title.
const ANIME_IDS = ['anilist', 'anidb', 'myanimelist', 'kitsu', 'anisearch'];
function isAnime(i) {
  if (Object.keys(i?.ProviderIds || {}).some(k => ANIME_IDS.includes(k.toLowerCase()))) return true;
  const words = [...(i?.Genres || []), ...(i?.Tags || [])].map(w => String(w).toLowerCase());
  if (words.includes('anime')) return true;
  return words.includes('animation')
    && (/[぀-ヿ一-鿿]/.test(i.OriginalTitle || '') || (i.ProductionLocations || []).some(p => /japan/i.test(p)));
}

// A title as search words: no year, no punctuation. "Frieren: Beyond Journey's End (2023)" ->
// "Frieren Beyond Journey End".
const nyaaQuery = name => String(name || '')
  .replace(/\(\d{4}\)/g, ' ')
  .replace(/['’]s\b/gi, '')
  .replace(/[^\p{L}\p{N}]+/gu, ' ')
  .trim()
  .slice(0, 100);

// al: the show's AniList id, so the results can carry SeaDex's marks (seadex.js).
const nyaaHref = (q, alt = '', al = '') => `#/nyaa?${new URLSearchParams(Object.entries({ q, alt, al }).filter(([, v]) => v))}`;

// Title pages: a "Find on Nyaa" button for anime shows and films, with the name filled in.
async function nyaaTitleButton(view, item) {
  if ((item.Type !== 'Series' && item.Type !== 'Movie') || !isAnime(item)) return;
  if (!(await nyaaStatus()).ready) return;
  const actions = view.querySelector('.hero-actions');
  if (!actions || !location.hash.includes(item.Id) || actions.querySelector('[data-nyaa-title]')) return;
  const q = nyaaQuery(item.Name);
  const alt = nyaaQuery(item.OriginalTitle);
  actions.insertAdjacentHTML('beforeend', `
    <a class="btn btn-tonal state" href="${esc(nyaaHref(q, alt !== q ? alt : '', anilistId(item)))}" data-nyaa-title>
      <span class="material-symbols-sharp" aria-hidden="true">travel_explore</span>Find on Nyaa
    </a>`);
}

// ---------- Page ----------

// sd: SeaDex's entry for the show, when the search came from its title page.
function nyaaRow(r, n, sd = null) {
  const pick = seadexMatch(r, sd);
  const tags = [
    r.resolution,
    r.season != null && `Season ${r.season}`,
    r.episode != null && `Episode ${r.episode}`,
    r.episodes && `Episodes ${r.episodes[0]}–${r.episodes[1]}`,
    r.batch && !r.episodes && 'Batch',
    r.trusted && 'Trusted',
    r.remake && 'Remake',
    ...(pick ? seadexTags(pick) : []),
  ].filter(Boolean);
  const meta = [
    bytes(r.size),
    `${r.seeders} ${r.seeders === 1 ? 'seeder' : 'seeders'}`,
    `${r.leechers} downloading`,
    `${r.downloads} ${r.downloads === 1 ? 'download' : 'downloads'}`,
    r.date && ago(new Date(r.date).toISOString()),
  ].filter(Boolean).join(' · ');
  return `
    <div class="dl-row ny-row"${pick ? ` data-seadex="${pick.best ? 'best' : 'alt'}"` : ''}${r.trusted ? ' data-trusted' : ''}${r.remake ? ' data-remake' : ''}>
      <div class="dl-head">
        ${pick ? `<span class="dl-state sd-mark">${esc(seadexLabel(pick))}</span>` : ''}
        ${r.group ? `<span class="dl-state">${esc(r.group)}</span>` : ''}
        <span class="dl-name" title="${esc(r.title)}">${esc(r.title)}</span>
      </div>
      ${tags.length ? `<p class="filter-line">${tags.map(t => `<span>${esc(t)}</span>`).join('')}</p>` : ''}
      <div class="dl-foot">
        <span class="dl-meta">${esc(meta)}</span>
        <span class="dl-acts">
          ${r.page ? `<a class="icon-btn state" href="${esc(r.page)}" target="_blank" rel="noopener noreferrer" aria-label="Open on Nyaa: ${esc(r.title)}" title="Open on Nyaa">
            <span class="material-symbols-sharp" aria-hidden="true">open_in_new</span></a>` : ''}
          ${r.magnet ? `<button class="btn btn-tonal btn-small state" type="button" data-get="${n}" aria-label="Download ${esc(r.title)}">
            <span class="material-symbols-sharp" aria-hidden="true">download</span>Download</button>` : ''}
        </span>
      </div>
    </div>`;
}

async function nyaaPage(view, query) {
  const o = new URLSearchParams(query);
  let q = (o.get('q') || '').trim();
  const alt = (o.get('alt') || '').trim();
  const al = /^[1-9]\d{0,8}$/.test(o.get('al') || '') ? o.get('al') : '';
  let cat = NYAA_CATEGORIES.some(([k]) => k === o.get('c')) ? o.get('c') : '1_2';
  let trusted = o.get('trusted') === '1';
  let sort = NYAA_SORTS[o.get('sort')] ? o.get('sort') : 'seeders';
  const head = `
    ${backButton}
    <p class="kicker">// Reception · Nyaa</p>
    <h1 class="headline-large">Search Nyaa</h1>`;
  const st = await nyaaStatus();
  if (!st.ready) {
    view.innerHTML = `<div class="enter">${head}${st.view || st.denied
      ? emptyState('idcard', "Your account can't add downloads", 'Nyaa search sends what you pick to Downloads. Ask whoever runs this server to let you add downloads, on the Accounts page.')
      : emptyState('nosignal', "Can't reach Transmission", `${st.error || ''} Nyaa search sends what you pick to Transmission, so it needs downloads set up first: ./setup.sh install on the server.`)}</div>`;
    return;
  }

  const prefsForm = nyaaPrefsForm(() => { if (items.length) render(); });
  const chip = (attr, value, label, on) => `
    <button class="chip state" type="button" ${attr}="${value}" aria-pressed="${on}">${esc(label)}</button>`;
  view.innerHTML = `
    <div class="enter">
      ${head}
      <form class="request-search ny-search" role="search" id="ny-search">
        <span class="material-symbols-sharp" aria-hidden="true">search</span>
        <input name="q" type="search" value="${esc(q)}" maxlength="100" placeholder="Search anime releases"
          aria-label="Search Nyaa" autocomplete="off" spellcheck="false">
        <button class="btn btn-filled btn-small state" type="submit">Search</button>
      </form>
      ${alt ? `<p class="body-medium muted section-note ny-alt">Also try: <button class="chip state" type="button" data-alt>${esc(alt)}</button></p>` : ''}
      <div class="toolbar">
        <div class="chips" role="group" aria-label="Kind">
          ${NYAA_CATEGORIES.map(([k, label]) => chip('data-cat', k, label, k === cat)).join('')}
        </div>
        <div class="chips" role="group" aria-label="Filter">
          <button class="chip state" type="button" data-trusted aria-pressed="${trusted}">
            <span class="material-symbols-sharp chip-check" aria-hidden="true">check</span>Trusted only
          </button>
        </div>
        <div class="chips" role="group" aria-label="Sort">
          ${Object.entries(NYAA_SORTS).map(([k, [label]]) => chip('data-sort', k, label, k === sort)).join('')}
        </div>
      </div>
      <p class="body-medium muted section-note" id="ny-note"></p>
      <p class="body-medium muted section-note sd-line" id="ny-seadex" hidden></p>
      <div class="dl-list" id="ny-list" aria-live="polite"></div>
      ${prefsForm.html}
    </div>`;

  const form = view.querySelector('#ny-search');
  const list = view.querySelector('#ny-list');
  const note = view.querySelector('#ny-note');
  const KEPT = 'Results come from nyaa.si through this server, which keeps each search for 10 minutes, so searching again is quick and doesn\'t ask Nyaa again.';
  const sdLine = view.querySelector('#ny-seadex');
  let items = [];
  let ctl = null;
  let sd = null;   // SeaDex's entry for the show, when the search came from its title page

  // Asked alongside the first search; the marks fill in when it answers.
  if (al) {
    seadexFor(al).then(entry => {
      if (!sdLine.isConnected || !entry || entry.none) return;
      sd = entry;
      const summary = seadexSummary(entry);
      sdLine.textContent = summary ? `SeaDex's picks for this show: ${summary} Matching results are marked.` : '';
      sdLine.hidden = !summary;
      if (items.length) render();
    });
  }

  const remember = () => {
    const s = new URLSearchParams(Object.entries({
      q, alt, al, c: cat === '1_2' ? '' : cat, trusted: trusted ? '1' : '', sort: sort === 'seeders' ? '' : sort,
    }).filter(([, v]) => v)).toString();
    history.replaceState(null, '', `#/nyaa${s ? `?${s}` : ''}`);
  };

  function render() {
    // Preferred releases first (seadex.js), then the order picked above.
    const p = nyaaPrefs();
    const score = new Map(items.map(r => [r, hasPrefs(p) ? prefScore(r, p) : 0]));
    const shown = [...items].sort((a, b) => score.get(b) - score.get(a) || NYAA_SORTS[sort][1](a, b));
    list.innerHTML = shown.length
      ? shown.map(r => nyaaRow(r, items.indexOf(r), sd)).join('')
      : emptyState('search', 'Nothing found', trusted
        ? 'Try without Trusted only, another kind, or the show\'s Japanese name.'
        : 'Try another spelling, another kind, or the show\'s Japanese name.');
  }

  async function run() {
    ctl?.abort();
    remember();
    if (!q) {
      items = [];
      note.textContent = '';
      list.innerHTML = emptyState('search', 'Search for a show', 'Type its name, then Search. Nyaa is only asked when you search.');
      return;
    }
    ctl = new AbortController();
    const mine = ctl;
    busy(true);
    note.textContent = 'Searching Nyaa…';
    try {
      const r = await nyaaSearch({ q, c: cat, f: trusted ? 2 : 0 }, ctl.signal);
      if (mine !== ctl) return;
      items = r.items;
      note.textContent = `${items.length} ${items.length === 1 ? 'result' : 'results'}${r.cached || r.again ? ', from the last 10 minutes' : ''}. ${KEPT}`;
      render();
      // On a TV, the remote can't reach the search box, so go straight to the first result.
      if (tvOn() && !typing(document.activeElement)) list.querySelector('[data-get]')?.focus();
    } catch (err) {
      if (err.name === 'AbortError') return;
      items = [];
      note.textContent = KEPT;
      list.innerHTML = emptyState('nosignal', "Couldn't search Nyaa", err.message);
    } finally {
      if (mine === ctl) busy(false);
    }
  }

  form.onsubmit = e => {
    e.preventDefault();
    q = form.q.value.trim();
    form.q.blur();
    run();
  };
  view.querySelector('[data-alt]')?.addEventListener('click', () => { q = alt; form.q.value = alt; run(); });
  view.querySelectorAll('[data-cat]').forEach(b => {
    b.onclick = () => {
      cat = b.dataset.cat;
      view.querySelectorAll('[data-cat]').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
      run();
    };
  });
  view.querySelector('[data-trusted]').onclick = e => {
    trusted = !trusted;
    e.currentTarget.setAttribute('aria-pressed', String(trusted));
    run();
  };
  view.querySelectorAll('[data-sort]').forEach(b => {
    b.onclick = () => {
      sort = b.dataset.sort;
      view.querySelectorAll('[data-sort]').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
      remember();
      if (items.length) render();
    };
  });
  list.addEventListener('click', async e => {
    const b = e.target.closest('[data-get]');
    const r = b && items[+b.dataset.get];
    // Marked rather than disabled, so a remote's focus stays on the button.
    if (!r || b.dataset.sent) return;
    b.dataset.sent = 'yes';
    const out = await addTorrents({ links: [r.magnet] });
    if (out.added.length || out.dupes.length) {
      b.innerHTML = `<span class="material-symbols-sharp" aria-hidden="true">check</span>${out.added.length ? 'Added' : 'Already added'}`;
    } else {
      delete b.dataset.sent;
    }
  });
  prefsForm.bind(view);
  cleanup = () => ctl?.abort();

  await run();
  if (!q) form.q.focus();
}
