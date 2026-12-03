// Search: typo-tolerant ranking over a local index of the library, a small filter
// language, match highlighting, and the search page itself.
// Jellyfin's own search matches substrings only, so a misspelling ("intersteller") or an
// acronym ("lotr") finds nothing there. Movies and shows are ranked here from a cached
// index; episodes and people still come from Jellyfin's search and are ranked the same way.

// ---------- Text matching ----------

// Words a query may leave out: "lord rings" should still find "The Lord of the Rings".
const STOP_WORDS = new Set(['the', 'a', 'an', 'of', 'and', 'in', 'on', 'to', 'at', 'la', 'le', 'el', 'der', 'die', 'das']);

// Lowercase, no accents or punctuation, single spaces: "Amélie (2001)!" -> "amelie 2001".
function fold(s) {
  return String(s ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/['’`]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

// Edit distance counting a swap of neighbouring letters as one edit ("teh" -> "the").
// Gives up and returns max + 1 as soon as the distance must exceed max.
function editDistance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let older = null;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      let d = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, older[j - 2] + 1);
      cur.push(d);
      rowMin = Math.min(rowMin, d);
    }
    if (rowMin > max) return max + 1;
    older = prev;
    prev = cur;
  }
  return prev[b.length];
}

// Typos forgiven in a word of this length: none up to 3 letters, then 1, 2, and 3.
const typoBudget = n => (n <= 3 ? 0 : n <= 5 ? 1 : n <= 9 ? 2 : 3);

// How well a query word matches a title word, from 0 to 1. The last query word may be
// half typed, so it also matches the start of a word, typos included.
function wordScore(q, t, typing) {
  if (q === t) return 1;
  if (t.startsWith(q)) return typing || q.length >= 4 ? 0.9 : 0.75;
  if (/^\d+$/.test(q)) return 0;                  // numbers never match by spelling
  const k = typoBudget(q.length);
  if (!k) return 0;
  const d = editDistance(q, t, k);
  if (d <= k) return 0.8 - 0.1 * (d - 1);
  if (typing && t.length > q.length) {
    const p = editDistance(q, t.slice(0, q.length), k);
    if (p <= k) return 0.7 - 0.1 * (p - 1);
  }
  return 0;
}

const initials = words => words.map(w => w[0]).join('');

// Scores a title against query text. 0 means no match. Bands, best first:
// 1000 exact, 900s start of title, 800s whole words inside it, 700s acronym or
// letters inside a word, 450 to 700 word by word with typos, 600 one long typo.
function scoreTitle(text, title) {
  const q = fold(text);
  const t = fold(title);
  if (!q || !t) return 0;
  const tw = t.split(' ');
  const bare = tw.length > 1 && STOP_WORDS.has(tw[0]) ? tw.slice(1).join(' ') : t;
  const fill = q.length / t.length;
  if (q === t || q === bare) return 1000;
  if (t.startsWith(q) || bare.startsWith(q)) return 900 + 50 * fill;
  if ((' ' + t).includes(' ' + q)) return 800 + 50 * fill;

  const qc = q.replace(/ /g, '');
  const tc = t.replace(/ /g, '');
  if (!q.includes(' ') && qc.length >= 2) {
    if (qc === initials(tw) || qc === initials(tw.filter(w => !STOP_WORDS.has(w)))) return 760;
    if (qc.length >= 3 && initials(tw).includes(qc)) return 700;
  }
  if (qc.length >= 4 && tc.includes(qc)) return 720 + 50 * fill;   // "spider man" ~ "Spiderman"

  // Word by word: every query word except stop words must match some title word.
  const qw = q.split(' ');
  let sum = 0;
  let need = 0;
  let last = -1;
  let ordered = true;
  for (let n = 0; n < qw.length; n++) {
    if (qw.length > 1 && STOP_WORDS.has(qw[n])) continue;
    let best = 0;
    let at = -1;
    tw.forEach((w, i) => {
      const s = wordScore(qw[n], w, n === qw.length - 1);
      if (s > best) { best = s; at = i; }
    });
    if (!best) {
      // Words split differently and misspelt: "inter steller" ~ "Interstellar".
      // Numbers still have to match: "toy story 2" is not "Toy Story 3".
      const k = typoBudget(qc.length);
      const numbersMatch = (q.match(/\d+/g) || []).every(d => tw.some(w => w.startsWith(d)));
      return k && numbersMatch && editDistance(qc, tc, k) <= k ? 600 : 0;
    }
    need++;
    sum += best;
    if (at < last) ordered = false;
    last = at;
  }
  if (!need) return 0;
  return 450 + 220 * (sum / need) + (ordered ? 20 : 0) + 10 * Math.min(1, need / tw.length);
}

// Best score for an item across its names. Episodes also match "<series> <episode>".
function scoreItem(text, i) {
  let s = scoreTitle(text, i.Name);
  if (i.OriginalTitle && i.OriginalTitle !== i.Name) s = Math.max(s, scoreTitle(text, i.OriginalTitle) - 5);
  if (i.Type === 'Episode' && i.SeriesName) s = Math.max(s, scoreTitle(text, `${i.SeriesName} ${i.Name}`) - 10);
  return s;
}

// Escapes a title and wraps the words that match the query in <mark>.
function highlight(title, text) {
  const s = String(title ?? '');
  let qw = fold(text).split(' ').filter(Boolean);
  if (qw.some(w => !STOP_WORDS.has(w))) qw = qw.filter(w => !STOP_WORDS.has(w));
  const words = [...s.matchAll(/[\p{L}\p{N}'’]+/gu)].map(m => ({ at: m.index, raw: m[0], f: fold(m[0]) }));
  const marks = [];
  for (const w of words) {
    let best = 0;
    let len = 0;
    qw.forEach((q, n) => {
      const sc = wordScore(q, w.f, n === qw.length - 1);
      if (sc > best) {
        best = sc;
        len = w.f.startsWith(q) && w.f.length === w.raw.length ? q.length : w.raw.length;
      }
    });
    if (best >= 0.6) marks.push([w.at, w.at + len]);
  }
  // Acronyms: mark the first letter of each word they spell.
  if (!marks.length && qw.length === 1) {
    let k = 0;
    const firsts = [];
    for (const w of words) if (k < qw[0].length && w.f[0] === qw[0][k]) { firsts.push([w.at, w.at + 1]); k++; }
    if (k === qw[0].length && k > 1) marks.push(...firsts);
  }
  let out = '';
  let pos = 0;
  for (const [a, b] of marks) {
    out += esc(s.slice(pos, a)) + `<mark>${esc(s.slice(a, b))}</mark>`;
    pos = b;
  }
  return out + esc(s.slice(pos));
}

// ---------- Query language ----------
// Free text plus filters, in any order:
//   year:1999  year:1990-1999  year:90s  year:>2010    genre:horror  genre:"science fiction"
//   type:movie|show|episode|person    is:unwatched|watched|fav|resume    rating:7

const FILTER_KEYS = { year: 'year', y: 'year', genre: 'genre', g: 'genre', type: 'type', t: 'type', is: 'is', rating: 'rating', r: 'rating' };
const TYPE_WORDS = {
  movie: 'Movie', movies: 'Movie', film: 'Movie', films: 'Movie',
  show: 'Series', shows: 'Series', series: 'Series', tv: 'Series',
  episode: 'Episode', episodes: 'Episode', ep: 'Episode',
  person: 'Person', people: 'Person', actor: 'Person', cast: 'Person',
};
const IS_WORDS = {
  unwatched: 'unwatched', unplayed: 'unwatched', new: 'unwatched',
  watched: 'watched', played: 'watched', seen: 'watched',
  fav: 'fav', favs: 'fav', favorite: 'fav', favorites: 'fav', favourite: 'fav', favourites: 'fav',
  resume: 'resume', started: 'resume', progress: 'resume',
};
const TOKEN = /(\w+):(?:"([^"]*)"|(\S+))|"([^"]*)"|(\S+)/g;

// "1999", "1990-1999", "1990-", "-1999", "1990s", "90s", ">2010", "<2000" -> [from, to]
function parseYears(v) {
  let m;
  if ((m = v.match(/^(\d{4})$/))) return [+m[1], +m[1]];
  if ((m = v.match(/^(\d{4})?-(\d{4})?$/)) && (m[1] || m[2])) return [m[1] ? +m[1] : 0, m[2] ? +m[2] : 9999];
  if ((m = v.match(/^(\d{3})0s$/))) return [+m[1] * 10, +m[1] * 10 + 9];
  if ((m = v.match(/^(\d)0s$/))) { const y = (+m[1] >= 3 ? 1900 : 2000) + +m[1] * 10; return [y, y + 9]; }
  if ((m = v.match(/^([<>])=?(\d{4})$/))) return m[1] === '>' ? [+m[2], 9999] : [0, +m[2]];
  return null;
}

function parseQuery(input) {
  const q = { text: '', types: [], genres: [], years: null, minRating: null, flags: [], unknown: [] };
  const words = [];
  for (const m of String(input ?? '').matchAll(TOKEN)) {
    const key = m[1] && FILTER_KEYS[m[1].toLowerCase()];
    if (!key) { words.push(m[4] ?? m[0]); continue; }
    const value = (m[2] ?? m[3]).toLowerCase();
    let ok = true;
    if (key === 'year') {
      const years = parseYears(value);
      ok = !!years;
      if (ok) q.years = years;
    } else if (key === 'genre') q.genres.push(value.split(',').map(g => g.trim()).filter(Boolean));
    else if (key === 'type') {
      const types = value.split(',').map(v => TYPE_WORDS[v]);
      ok = types.every(Boolean);
      if (ok) q.types.push(...types);
    } else if (key === 'is') {
      ok = !!IS_WORDS[value];
      if (ok) q.flags.push(IS_WORDS[value]);
    } else if (key === 'rating') {
      const r = value.match(/^>?=?(\d+(?:\.\d+)?)\+?$/);
      ok = !!r;
      if (ok) q.minRating = +r[1];
    }
    if (!ok) q.unknown.push(m[0]);
  }
  q.text = words.join(' ').trim();
  q.genres = q.genres.filter(g => g.length);
  return q;
}

// True if a query has anything to search for (or a filter to complain about).
const queryActive = q => !!(q.text || q.types.length || q.genres.length || q.years || q.minRating != null
  || q.flags.length || q.unknown.length);

function matchesFilters(i, q) {
  if (q.types.length && !q.types.includes(i.Type)) return false;
  if (q.years) {
    const y = i.ProductionYear;
    if (!y || y < q.years[0] || y > q.years[1]) return false;
  }
  if (q.minRating != null && !((i.CommunityRating || 0) >= q.minRating)) return false;
  if (q.genres.length) {
    const have = (i.Genres || []).map(g => ` ${fold(g)}`);
    if (!q.genres.every(anyOf => anyOf.some(want => have.some(g => g.includes(` ${fold(want)}`))))) return false;
  }
  const u = i.UserData || {};
  for (const f of q.flags) {
    if (f === 'unwatched' && (u.Played || (i.Type === 'Series' && u.UnplayedItemCount === 0))) return false;
    if (f === 'watched' && !u.Played) return false;
    if (f === 'fav' && !u.IsFavorite) return false;
    if (f === 'resume' && !(u.PlaybackPositionTicks > 0)) return false;
  }
  return true;
}

// Adds a filter token to the query text or takes it out, for the chips on the results page.
// For type: replaces any type filter (value '' clears it). For is: toggles that flag.
function toggleToken(input, key, value) {
  const tokens = [...String(input).matchAll(TOKEN)].map(m => ({
    raw: m[0],
    key: m[1] && FILTER_KEYS[m[1].toLowerCase()],
    value: (m[2] ?? m[3] ?? '').toLowerCase(),
  }));
  const isThis = t => t.key === key && (key === 'type' || IS_WORDS[t.value] === value);
  const had = tokens.some(isThis);
  const kept = tokens.filter(t => !isThis(t)).map(t => t.raw);
  if (key === 'type' ? value : !had) kept.push(`${key}:${value}`);
  return kept.join(' ');
}

// ---------- Library index ----------

let libIndex = null;   // { user, at, items: Promise<Item[]> }: every movie and show, kept ten minutes

function libraryIndex() {
  if (libIndex?.user === session.userId && Date.now() - libIndex.at < 10 * 60e3) return libIndex.items;
  const params = qs({ Recursive: true, IncludeItemTypes: 'Movie,Series', Fields: 'Genres,OriginalTitle,DateCreated', EnableImages: false });
  const entry = {
    user: session.userId,
    at: Date.now(),
    items: api(`/Users/${session.userId}/Items?${params}`, { track: false }).then(r => r.Items),
  };
  entry.items.catch(() => { if (libIndex === entry) libIndex = null; });
  libIndex = entry;
  return entry.items;
}

// Watched and favourite flags in the index go stale when they change; fetch it again next time.
const dropLibraryIndex = () => { libIndex = null; };

const byScore = (a, b) => b.s - a.s
  || (b.i.CommunityRating || 0) - (a.i.CommunityRating || 0)
  || String(a.i.SortName || a.i.Name).localeCompare(String(b.i.SortName || b.i.Name));

// Runs a query: local index for movies and shows, Jellyfin for episodes and people.
async function findMatches(input, signal) {
  const q = parseQuery(input);
  const uid = session.userId;
  const wants = t => !q.types.length || q.types.includes(t);
  const narrowed = q.years || q.genres.length || q.minRating != null || q.flags.length;
  const none = { Items: [] };

  const [index, server, people] = await Promise.all([
    wants('Movie') || wants('Series') ? libraryIndex() : [],
    q.text && (wants('Movie') || wants('Series') || wants('Episode'))
      ? api(`/Users/${uid}/Items?${qs({ searchTerm: q.text, Recursive: true, IncludeItemTypes: 'Movie,Series,Episode', Limit: 50, Fields: 'Genres,OriginalTitle,Overview' })}`, { signal })
      : none,
    q.text && wants('Person') && !narrowed
      ? api(`/Persons?${qs({ searchTerm: q.text, Limit: 16, userId: uid })}`, { signal }).catch(() => none)
      : none,
  ]);

  const hits = new Map();
  const add = (i, fallback) => {
    if (hits.has(i.Id) || !matchesFilters(i, q)) return;
    const s = q.text ? scoreItem(q.text, i) || fallback : 1;
    if (s) hits.set(i.Id, { i, s });
  };
  index.forEach(i => add(i, 0));
  // Jellyfin also matches names the index doesn't hold, so keep its results even if they score 0 here.
  server.Items.forEach(i => add(i, i.Type === 'Episode' ? 450 : 500));
  const ranked = [...hits.values()].sort(byScore);
  const of = type => ranked.filter(h => h.i.Type === type).map(h => h.i);

  return {
    q,
    best: ranked[0] || null,
    movies: of('Movie'),
    shows: of('Series'),
    episodes: of('Episode'),
    people: people.Items.map(p => ({ i: p, s: scoreTitle(q.text, p.Name) || 400 })).sort(byScore).map(h => h.i),
  };
}

// ---------- Recent searches ----------

const recentSearches = () => store.get('recentSearches') || [];

function rememberSearch(input) {
  const q = input.trim();
  if (!q) return;
  store.set('recentSearches', [q, ...recentSearches().filter(r => r.toLowerCase() !== q.toLowerCase())].slice(0, 8));
}

// ---------- Search page ----------

const TYPE_CHIPS = [['All', ''], ['Movies', 'movie'], ['Shows', 'show'], ['Episodes', 'episode'], ['People', 'person']];
const SEARCH_TIPS = [
  ['year:1990-1999', 'Released in a range. Also year:80s, year:>2015'],
  ['genre:horror', 'By genre. Quote names with spaces: genre:"science fiction"'],
  ['type:show', 'Only movies, shows, episodes, or people'],
  ['is:unwatched', 'Also is:watched, is:fav, is:resume'],
  ['rating:7', 'Community rating of 7 or more'],
];

let searchSeq = 0;
let searchCtl = null;

async function search(view, q) {
  const input = $('#search input');
  if (input.value !== q && document.activeElement !== input) input.value = q;
  view.innerHTML = '<div class="enter"><div id="results"></div></div>';
  await renderSearch($('#results'), q);
}

// Renders the results for a query into el. Typing calls this directly, without a page change,
// and a newer call cancels an older one still waiting on the server.
async function renderSearch(el, input) {
  const seq = ++searchSeq;
  if (searchCtl) searchCtl.abort();
  const ctl = searchCtl = new AbortController();
  el.onclick = e => searchClick(e, el);

  try {
    busy(true);
    if (!queryActive(parseQuery(input))) {
      const genres = await soft(libraryIndex());
      if (seq === searchSeq) el.innerHTML = searchHome(genres || []);
      return;
    }
    const r = await findMatches(input, ctl.signal);
    if (seq !== searchSeq) return;
    el.innerHTML = searchResults(r, input);
    // Titles that aren't in the library come from Jellyseerr and fill in when it answers.
    const slot = el.querySelector('#request-slot');
    if (slot) fillRequestSlot(slot, r.q, ctl.signal);
  } catch (err) {
    if (ctl.signal.aborted || seq !== searchSeq || err.name === 'AbortError') return;
    el.innerHTML = emptyState('nosignal', 'Search failed', err.message);
  } finally {
    if (seq === searchSeq) busy(false);
  }
}

// Clicks on the results page: filter chips, recent searches, tips, and result links.
function searchClick(e, el) {
  const input = $('#search input');
  const t = e.target.closest('[data-q], [data-type], [data-flag], [data-clear-recent], a[href^="#/"]');
  if (!t) return;
  if (t.matches('a')) { rememberSearch(input.value); return; }
  let next = input.value;
  if (t.dataset.q !== undefined) next = t.dataset.q;
  else if (t.dataset.type !== undefined) next = toggleToken(next, 'type', t.dataset.type);
  else if (t.dataset.flag) next = toggleToken(next, 'is', t.dataset.flag);
  else if (t.dataset.clearRecent !== undefined) store.del('recentSearches');
  input.value = next;
  setSearchHash(next);
  renderSearch(el, next);
}

const setSearchHash = q => history.replaceState(null, '', q ? `#/search/${encodeURIComponent(q)}` : '#/search');

function searchHome(index) {
  const recent = recentSearches();
  const counts = new Map();
  index.forEach(i => (i.Genres || []).forEach(g => counts.set(g, (counts.get(g) || 0) + 1)));
  const genres = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 24).map(([g]) => g).sort();
  const quote = g => (/\s/.test(g) ? `"${g}"` : g);
  return `
    <p class="kicker">// Query console</p>
    <h1 class="headline-large">Search</h1>
    <p class="body-medium muted">Titles, episodes, and people. Spelling mistakes and acronyms are fine.</p>
    <p class="body-medium muted section-note">Have a screenshot from an anime? <a href="#/whatanime" data-whatanime>What anime is this?</a></p>
    ${recent.length ? `
      <section class="section">
        ${heading('Recent', 'tape', 'Zuletzt')}
        <div class="chips">
          ${recent.map(r => `<button class="chip state" type="button" data-q="${esc(r)}">${esc(r)}</button>`).join('')}
          <button class="chip chip-quiet state" type="button" data-clear-recent>
            <span class="material-symbols-sharp" aria-hidden="true">close</span>Clear
          </button>
        </div>
      </section>` : ''}
    ${genres.length ? `
      <section class="section">
        ${heading('Genres', 'eye', 'Genres')}
        <div class="chips">
          ${genres.map(g => `<button class="chip state" type="button" data-q="genre:${esc(quote(g))}">${esc(g)}</button>`).join('')}
        </div>
      </section>` : ''}
    <section class="section">
      ${heading('Filters', 'sliders', 'Filter')}
      <div class="tips">
        ${SEARCH_TIPS.map(([code, help]) => `
          <button class="tip state" type="button" data-q="${esc(code)}">
            <code>${esc(code)}</code><span class="support">${esc(help)}</span>
          </button>`).join('')}
      </div>
    </section>`;
}

function searchResults(r, input) {
  const { q } = r;
  const count = r.movies.length + r.shows.length + r.episodes.length + r.people.length;
  const activeType = q.types.length === 1 ? { Movie: 'movie', Series: 'show', Episode: 'episode', Person: 'person' }[q.types[0]] : '';
  const close = q.text && r.best && r.best.s < 700;
  const top = q.text && r.best && r.best.s >= 900 && r.best.i.Type !== 'Episode' ? r.best.i : null;
  const summary = [
    q.years && (q.years[0] === q.years[1] ? q.years[0] : `${q.years[0] || '…'}–${q.years[1] === 9999 ? '…' : q.years[1]}`),
    ...q.genres.map(g => g.join(' or ')),
    q.minRating != null && `rating ${q.minRating}+`,
    ...q.flags,
  ].filter(Boolean);
  const section = (title, list, body, icon, de) => (list.length ? `
    <section class="section">
      ${heading(`${title} · ${list.length}`, icon, de)}
      ${body}
    </section>` : '');
  const movies = top ? r.movies.filter(i => i !== top) : r.movies;
  const shows = top ? r.shows.filter(i => i !== top) : r.shows;

  return `
    <p class="kicker">// Query · ${count} ${count === 1 ? 'match' : 'matches'}</p>
    <h1 class="headline-large">${q.text ? `“${esc(q.text)}”` : 'Filtered'}</h1>
    ${summary.length ? `<p class="filter-line">${summary.map(s => `<span>${esc(s)}</span>`).join('')}</p>` : ''}
    ${q.unknown.length ? `<p class="error-text">Not understood: ${esc(q.unknown.join(' '))}</p>` : ''}
    <div class="chips" role="group" aria-label="Show">
      ${TYPE_CHIPS.map(([label, v]) => `
        <button class="chip state" type="button" data-type="${v}" aria-pressed="${activeType === v}">${label}</button>`).join('')}
      <button class="chip state" type="button" data-flag="unwatched" aria-pressed="${q.flags.includes('unwatched')}">
        <span class="material-symbols-sharp chip-check" aria-hidden="true">check</span>Unwatched
      </button>
    </div>
    ${close ? '<p class="notice">No exact match. Showing the closest titles.</p>' : ''}
    ${top ? topMatch(top, q.text) : ''}
    ${section('Movies', movies, grid(movies, q.text), 'movie', 'Filme')}
    ${section('Shows', shows, grid(shows, q.text), 'tv', 'Serien')}
    ${section('Episodes', r.episodes, `<div class="list">${r.episodes.map(e => episodeRow(e, { series: true, mark: q.text })).join('')}</div>`, 'tape', 'Folgen')}
    ${section('People', r.people, `<div class="carousel">${r.people.map(p => card(p, { mark: q.text })).join('')}</div>`, 'idcard', 'Personen')}
    ${!count && !top ? emptyState('search', 'Nothing in your library matches', 'Try fewer words, or remove a filter.') : ''}
    ${wantsRequests(q) ? '<div id="request-slot"></div>' : ''}`;
}

// The strongest hit, shown large above the rest.
function topMatch(i, text) {
  const meta = [i.ProductionYear, i.Type === 'Series' ? 'Show' : 'Movie', ...(i.Genres || []).slice(0, 3),
    i.CommunityRating && `★ ${i.CommunityRating.toFixed(1)}`].filter(Boolean).join(' · ');
  return `
    <a class="top-match state" href="#/item/${i.Id}">
      <div class="media top-art" style="background-image:url('${posterUrl(i.Id, 360)}')"></div>
      <div class="top-text">
        <span class="kicker">Top match</span>
        <span class="headline-small">${highlight(i.Name, text)}</span>
        <span class="support">${esc(meta)}</span>
        ${i.Overview ? `<span class="body-medium muted clamp">${esc(i.Overview)}</span>` : ''}
      </div>
    </a>`;
}

// ---------- Search box ----------
// Typing searches as you go: the first key opens the search page, later keys update the
// results in place. Enter saves the query to Recent. "/" focuses the box from anywhere.

function bindSearchBox() {
  const form = $('#search');
  const input = form.q;
  let timer = null;

  const run = () => {
    const q = input.value.trim();
    if (document.body.dataset.page !== 'search') {
      location.hash = q ? `#/search/${encodeURIComponent(q)}` : '#/search';
      return;
    }
    setSearchHash(q);
    const el = $('#results');
    if (el) renderSearch(el, q);
  };

  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(run, 220);
  });
  input.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    clearTimeout(timer);
    input.value = '';
    if (document.body.dataset.page === 'search') run();
    else input.blur();
  });
  form.onsubmit = e => {
    e.preventDefault();
    clearTimeout(timer);
    rememberSearch(input.value);
    run();
  };

  document.addEventListener('keydown', e => {
    if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || !session) return;
    if (e.target.closest('input, textarea, select, [contenteditable]')) return;
    if (document.body.dataset.page === 'play') return;
    e.preventDefault();
    if (getComputedStyle(form).display === 'none') location.hash = '#/search';
    else input.focus();
  });
}
