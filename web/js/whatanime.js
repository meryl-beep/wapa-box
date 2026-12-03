// "What anime is this?" (#/whatanime): a screenshot goes to trace.moe, which finds the show, the
// episode and the moment it's from. Then each match links to its page here (found by AniList id),
// or offers Request and Nyaa when it isn't in the library.
//
// The picture goes through this server (nginx.conf, /trace/search), not straight from the browser:
// trace.moe never sees the visitor's address or browser, the page talks only to its own server, and
// nginx keeps the household inside trace.moe's free limits (one search at a time, a few a minute
// per device) and only lets signed-in accounts search. The cost is that trace.moe's free monthly
// searches are counted for the server's address, so the household shares them; each answer says
// how many are left, and the page shows it. Pictures are made smaller here first (about 1 MB at
// most), which is plenty for trace.moe and quick to send from a phone.

const TRACE = '/trace/search';
const TRACE_MAX_BYTES = 1024 * 1024;   // what's sent; nginx takes up to 2 MB
const TRACE_MAX_SIDE = 1280;           // longest side of the picture sent, in pixels
const TRACE_MAX_INPUT = 40 * 1024 * 1024;
const TRACE_SHOWN = 5;
const TRACE_SURE = 0.9;                // trace.moe: below about 90%, usually a different show

// ---------- Reading what trace.moe sends (tests/whatanime.test.js) ----------

// Seconds -> "19:40", or "1:02:03" past an hour.
function timecode(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const two = n => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600);
  const m = Math.floor(s / 60) % 60;
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
}

// trace.moe's episode: a number, "1-2" style text, a list, or nothing (a film).
function traceEpisode(ep) {
  if (Array.isArray(ep)) {
    const n = ep.filter(x => Number.isFinite(x));
    return n.length > 1 ? `Episodes ${Math.min(...n)}–${Math.max(...n)}` : n.length ? `Episode ${n[0]}` : '';
  }
  if (Number.isFinite(ep)) return `Episode ${ep}`;
  if (typeof ep === 'string' && /^[\w .–-]{1,20}$/.test(ep.trim())) return `Episode ${ep.trim()}`;
  return '';
}

// The answer of /search?anilistInfo -> the matches worth showing, best first, without adult
// titles, and the month's quota. Throws when it isn't trace.moe's answer.
function traceResults(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.result)) throw new Error("trace.moe sent something that isn't a list of matches.");
  const num = v => (Number.isFinite(v) ? v : null);
  const text = v => (typeof v === 'string' ? v.trim().slice(0, 200) : '');
  let hidden = 0;
  const results = [];
  for (const r of data.result) {
    const a = r && typeof r.anilist === 'object' && r.anilist ? r.anilist : { id: r?.anilist };
    const id = Number.isInteger(a.id) && a.id > 0 ? a.id : null;
    if (!id || !Number.isFinite(r.similarity)) continue;
    if (a.isAdult === true) { hidden++; continue; }
    const t = a.title || {};
    const english = text(t.english);
    const romaji = text(t.romaji);
    const native = text(t.native);
    results.push({
      id,
      title: english || romaji || native || `AniList ${id}`,
      english, romaji, native,
      episode: traceEpisode(r.episode),
      from: num(r.from), to: num(r.to), at: num(r.at ?? r.from),
      similarity: Math.max(0, Math.min(1, r.similarity)),
    });
  }
  results.sort((x, y) => y.similarity - x.similarity);
  return {
    results: results.slice(0, TRACE_SHOWN),
    hidden,
    quota: Number.isInteger(data.quota) ? data.quota : null,
    used: Number.isInteger(data.quotaUsed) ? data.quotaUsed : null,
  };
}

const similarity = s => `${(Math.floor(s * 1000) / 10).toFixed(1)}%`;

// What went wrong, from the server's answer (and trace.moe's own words, for 402).
function traceError(status, said = '') {
  if (status === 401) return 'Sign in again to ask trace.moe.';
  if (status === 404 || status === 405) return "This server can't ask trace.moe yet. Updating wapa-box on it (sudo ./install.sh) adds it.";
  if (status === 413) return 'That picture is too big. Try a screenshot instead of a photo.';
  if (status === 400 || status === 415) return "trace.moe couldn't read that picture. Try a PNG or JPEG screenshot.";
  if (status === 402) {
    return /quota/i.test(said)
      ? "This month's free trace.moe searches for this server are used up. They start again next month."
      : 'Someone else is searching right now. Try again in a moment.';
  }
  if (status === 429) return 'That was a lot of searches in a short time. Wait a minute, then try again.';
  return "trace.moe isn't answering right now. Try again in a few minutes.";
}

// The size to draw a w×h picture at so its longest side is at most max.
function fitSize(w, h, max = TRACE_MAX_SIDE) {
  const k = Math.min(1, max / Math.max(w, h, 1));
  return { w: Math.max(1, Math.round(w * k)), h: Math.max(1, Math.round(h * k)) };
}

if (typeof module !== 'undefined') {
  module.exports = { timecode, traceEpisode, traceResults, traceError, fitSize, similarity, TRACE_MAX_BYTES, TRACE_MAX_SIDE };
}

// ---------- In the browser ----------

// A picture file -> a JPEG of at most TRACE_MAX_BYTES, drawn smaller until it fits.
async function shrinkPicture(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    let side = TRACE_MAX_SIDE;
    for (let tries = 0; tries < 6; tries++) {
      const { w, h } = fitSize(img.naturalWidth, img.naturalHeight, side);
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      canvas.getContext('2d').drawImage(img, 0, 0, w, h);
      for (const q of [0.9, 0.75, 0.6]) {
        const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', q));
        if (blob && blob.size <= TRACE_MAX_BYTES) return blob;
      }
      side = Math.round(side * 0.7);
    }
    throw new Error("That picture couldn't be made small enough. Try a screenshot instead.");
  } catch (err) {
    if (err.name === 'EncodingError' || err.name === 'InvalidStateError') throw new Error("That isn't a picture this browser can open. Try a PNG or JPEG screenshot.");
    throw err;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function traceSearch(blob, signal) {
  let res;
  try {
    res = await fetch(TRACE, {
      method: 'POST', body: blob, signal,
      headers: { Authorization: authHeader(session?.token), 'Content-Type': 'image/jpeg' },
    });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw new Error("Couldn't reach the server.");
  }
  const body = await res.text().catch(() => '');
  let data = null;
  try { data = JSON.parse(body); } catch {}
  if (!res.ok) {
    if (res.status >= 500) logError('trace', `search returned ${res.status}`);
    throw new Error(traceError(res.status, data?.error || ''));
  }
  if (!data) throw new Error(traceError(404));   // an older install answers with the app's own page
  return traceResults(data);
}

// The library's show or film with this AniList id, found by searching its names; null if none.
const traceLibSeen = new Map();
function traceInLibrary(m) {
  if (!traceLibSeen.has(m.id)) {
    const names = [...new Set([m.english, m.romaji].filter(Boolean))];
    traceLibSeen.set(m.id, (async () => {
      for (const name of names) {
        const r = await api(`/Users/${session.userId}/Items?${qs({ searchTerm: name.slice(0, 100), Recursive: true, IncludeItemTypes: 'Series,Movie', Fields: 'ProviderIds', Limit: 20 })}`, { track: false })
          .catch(() => ({ Items: [] }));
        const hit = (r.Items || []).find(i => String(anilistId(i)) === String(m.id));
        if (hit) return hit;
      }
      return null;
    })());
  }
  return traceLibSeen.get(m.id);
}

function traceRow(m, n) {
  const when = m.from != null ? (m.to != null && Math.floor(m.to) > Math.floor(m.from) ? `${timecode(m.from)}–${timecode(m.to)}` : timecode(m.from)) : '';
  const tags = [m.episode, when && `At ${when}`].filter(Boolean);
  const other = [m.romaji, m.native].filter(t => t && t !== m.title);
  return `
    <div class="dl-row wa-row"${m.similarity >= TRACE_SURE ? ' data-sure' : ''}>
      <div class="dl-head">
        <span class="dl-state" title="How alike the pictures are">${similarity(m.similarity)}</span>
        <span class="dl-name">${esc(m.title)}</span>
      </div>
      ${tags.length ? `<p class="filter-line">${tags.map(t => `<span>${esc(t)}</span>`).join('')}</p>` : ''}
      <div class="dl-foot">
        <span class="dl-meta">${esc(other.join(' · ') || `AniList ${m.id}`)}</span>
        <span class="dl-acts" data-acts="${n}">
          <a class="icon-btn state" href="https://anilist.co/anime/${m.id}" target="_blank" rel="noopener noreferrer" aria-label="Open on AniList: ${esc(m.title)}" title="Open on AniList">
            <span class="material-symbols-sharp" aria-hidden="true">open_in_new</span></a>
        </span>
      </div>
    </div>`;
}

// Each match's buttons, once the library (and Requests, and Nyaa) have answered.
async function traceActions(list, results, signal) {
  const [seerr, nyaa] = await Promise.all([seerrStatus().catch(() => ({})), nyaaStatus().catch(() => ({}))]);
  await Promise.all(results.map(async (m, n) => {
    const item = await traceInLibrary(m);
    const acts = list.querySelector(`[data-acts="${n}"]`);
    if (signal.aborted || !acts) return;
    let html = '';
    if (item) {
      html = `<a class="btn btn-filled btn-small state" href="#/item/${esc(item.Id)}" data-wa-open>
        <span class="material-symbols-sharp" aria-hidden="true">arrow_forward</span>Open</a>`;
    } else {
      if (nyaa.ready) {
        const q = nyaaQuery(m.romaji || m.title);
        const alt = nyaaQuery(m.english);
        html += `<a class="btn btn-tonal btn-small state" href="${esc(nyaaHref(q, alt !== q ? alt : '', String(m.id)))}" data-wa-nyaa>
          <span class="material-symbols-sharp" aria-hidden="true">travel_explore</span>Nyaa</a>`;
      }
      if (seerr.ready && seerr.user) {
        html += `<a class="btn btn-tonal btn-small state" href="#/requests?${new URLSearchParams({ view: 'discover', q: m.english || m.romaji || m.title })}" data-wa-request>
          <span class="material-symbols-sharp" aria-hidden="true">playlist_add</span>Request</a>`;
      }
      if (!html) html = '<span class="dl-meta">Not in the library</span>';
    }
    acts.insertAdjacentHTML('afterbegin', html);
  }));
}

async function whatAnimePage(view) {
  view.innerHTML = `
    <div class="enter">
      ${backButton}
      <p class="kicker">// Query console · trace.moe</p>
      <h1 class="headline-large">What anime is this?</h1>
      <p class="body-medium muted">Pick a screenshot from an anime, or paste one. trace.moe finds the show, the episode and the moment.
        The picture goes to trace.moe through this server, made smaller first; nothing else about you is sent.</p>
      <label class="wa-drop state" id="wa-drop">
        <input type="file" accept="image/*" id="wa-file">
        <span class="material-symbols-sharp" aria-hidden="true">add_photo_alternate</span>
        <span class="wa-drop-text">Choose a picture, drop one here, or paste</span>
      </label>
      <div class="wa-shot" id="wa-shot" hidden><img alt="The picture being looked up" id="wa-img"></div>
      <p class="body-medium muted section-note" id="wa-note"></p>
      <div class="dl-list" id="wa-list" aria-live="polite"></div>
    </div>`;
  const file = view.querySelector('#wa-file');
  const drop = view.querySelector('#wa-drop');
  const note = view.querySelector('#wa-note');
  const list = view.querySelector('#wa-list');
  const shot = view.querySelector('#wa-shot');
  let ctl = null;
  let shown = '';

  async function look(f) {
    if (!f) return;
    if (!/^image\//.test(f.type)) { note.textContent = "That isn't a picture. Pick a screenshot (PNG, JPEG or WebP)."; return; }
    if (f.size > TRACE_MAX_INPUT) { note.textContent = 'That picture is too big. Try a screenshot instead of a photo.'; return; }
    ctl?.abort();
    ctl = new AbortController();
    const mine = ctl;
    busy(true);
    list.innerHTML = '';
    note.textContent = 'Making the picture smaller…';
    try {
      const blob = await shrinkPicture(f);
      if (mine !== ctl) return;
      if (shown) URL.revokeObjectURL(shown);
      shown = URL.createObjectURL(blob);
      view.querySelector('#wa-img').src = shown;
      shot.hidden = false;
      note.textContent = 'Asking trace.moe…';
      const r = await traceSearch(blob, mine.signal);
      if (mine !== ctl) return;
      const left = r.quota != null && r.used != null
        ? ` ${Math.max(0, r.quota - r.used)} of this server's ${r.quota} free searches are left this month.` : '';
      const unsure = r.results.length && r.results[0].similarity < TRACE_SURE ? ' None is a close match (below 90% is usually a different show).' : '';
      note.textContent = r.results.length
        ? `${r.results.length} ${r.results.length === 1 ? 'match' : 'matches'}, closest first.${unsure}${left}`
        : `No matches.${left}`;
      list.innerHTML = r.results.length
        ? r.results.map(traceRow).join('')
        : emptyState('search', 'Nothing found', r.hidden
          ? 'The only matches were adult titles, which aren\'t shown.'
          : 'Try a frame from the show itself, without subtitles cut off or borders around it.');
      traceActions(list, r.results, mine.signal).catch(() => {});
    } catch (err) {
      if (err.name === 'AbortError' || mine !== ctl) return;
      note.textContent = '';
      list.innerHTML = emptyState('nosignal', "Couldn't look it up", err.message);
    } finally {
      if (mine === ctl) busy(false);
    }
  }

  file.onchange = () => { look(file.files[0]); file.value = ''; };
  drop.ondragover = e => { e.preventDefault(); drop.dataset.over = 'yes'; };
  drop.ondragleave = () => { delete drop.dataset.over; };
  drop.ondrop = e => { e.preventDefault(); delete drop.dataset.over; look(e.dataTransfer?.files?.[0]); };
  const paste = e => {
    const f = [...(e.clipboardData?.items || [])].find(i => i.kind === 'file' && /^image\//.test(i.type))?.getAsFile();
    if (f) { e.preventDefault(); look(f); }
  };
  document.addEventListener('paste', paste);
  cleanup = () => {
    ctl?.abort();
    document.removeEventListener('paste', paste);
    if (shown) URL.revokeObjectURL(shown);
  };
}
