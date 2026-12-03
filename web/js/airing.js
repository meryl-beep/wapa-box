// The Airing page (#/airing) and auto-download of new episodes (PLAN 2.9c, 2.9e).
//
// The page shows what airs this week, last week or next (?week=-1, 0 or 1), from AniList's airing
// schedule. The server asks AniList (airing.py, through nginx's /airing/week), never the browser,
// and keeps the week 30 minutes; covers come through the server too (/airing/cover/). Each
// episode is marked:
//   LIB   the show is in the library (its AniList id, from Jellyfin's AniList plugin)
//   FOL   it's on the account's AniList, watching or planning (/auth/anilist/following)
//   AUTO  auto-download is on for it
//   ✓     auto-download already sent this episode to Transmission
//   NEW   a first episode
// A show in the library opens its page; any other opens a small box with Find on Nyaa, Request,
// and auto-download.
//
// Auto-download (the box on an anime's page, for accounts that may add downloads): the server
// (airing.py --grab, every 10 minutes) looks on Nyaa for each new episode once it has aired, picks
// the release the rules ask for, and sends it to Transmission; autoimport.sh brings it into the
// library. Its rules are kept on the server (/airing/rules/<AniList id>).

const AIRING_LIB_KEEP_MS = 10 * 60e3;
const AIRING_PHONE = '(max-width: 959px)';
const AIRING_TAGS = {
  lib: ['LIB', 'In your library'],
  fol: ['FOL', 'On your AniList'],
  auto: ['AUTO', 'Auto-download is on'],
  got: ['✓', 'Downloaded by auto-download'],
  new: ['NEW', 'A first episode'],
};
let airingLib = null;   // { at, map: Map(AniList id -> Jellyfin id of the show) }

// ---------- Time ----------

// Local midnight on the Monday of the week `offset` weeks from the one `now` is in.
function airingWeekStart(offset = 0, now = new Date()) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7) + offset * 7);
  return d;
}

// The ISO week number (weeks start on Monday; week 1 has the year's first Thursday).
function isoWeek(date) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  return Math.ceil(((d - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86400e3 + 1) / 7);
}

// Seconds -> "3d 2h", "2h 14m", "14m", or "<1m".
function airingCountdown(seconds) {
  const m = Math.floor(Math.max(0, seconds) / 60);
  if (m < 1) return '<1m';
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m % 60}m`;
  return `${m}m`;
}

// The viewer's own clock, as the skin writes times (20:30).
const airingClock = at => new Date(at * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

// "MON 30", the day's name in the viewer's language.
function airingDayName(date) {
  return `${date.toLocaleDateString([], { weekday: 'short' }).replace(/\.$/, '').toUpperCase()} ${date.getDate()}`;
}

// Which day of the week starting at `start` (local midnight) a time falls on: 0 is Monday.
function airingDayOf(at, start) {
  const d = new Date(at * 1000);
  return Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - start) / 86400e3);
}

const airingEpisode = e => `${e.media.format === 'SPECIAL' ? 'SP' : 'EP'} ${String(e.episode).padStart(2, '0')}`;
const airingTitle = m => m.romaji || m.english || m.native || `AniList ${m.id}`;

// ---------- The week ----------

// The marks on one episode: keys of AIRING_TAGS. lib: a Map of AniList ids in the library;
// follow: { current, planning } as Sets.
function airingTags(e, lib, follow) {
  const id = e.media.id;
  return [
    lib.has(id) && 'lib',
    (follow.current.has(id) || follow.planning.has(id)) && 'fol',
    e.auto && 'auto',
    e.grabbed && 'got',
    e.episode === 1 && 'new',
  ].filter(Boolean);
}

// The week as seven days (0 is Monday), each with its episodes in airing order, and the counts
// the page's summary line gives. now: seconds since 1970.
function airingWeek(entries, start, now, lib, follow) {
  const days = Array.from({ length: 7 }, (_, n) => {
    const date = new Date(start);
    date.setDate(date.getDate() + n);
    return { n, date, entries: [] };
  });
  const sorted = [...entries].sort((a, b) => a.at - b.at || airingTitle(a.media).localeCompare(airingTitle(b.media)));
  const next = sorted.find(e => e.at > now) || null;
  for (const e of sorted) {
    const day = days[airingDayOf(e.at, start)];
    if (day) day.entries.push({ ...e, tags: airingTags(e, lib, follow), aired: e.at <= now, next: e === next });
  }
  const shown = days.flatMap(d => d.entries);
  return {
    days,
    next: shown.find(e => e.next) || null,
    count: shown.length,
    following: shown.filter(e => e.tags.includes('fol')).length,
    library: shown.filter(e => e.tags.includes('lib')).length,
  };
}

// "Week 49 // 23 episodes · 6 you follow · 4 in your library · next in 2h 14m"
function airingSummary(week, start, now, linked) {
  const parts = [`${week.count} ${week.count === 1 ? 'episode' : 'episodes'}`];
  if (linked) parts.push(`${week.following} you follow`);
  parts.push(`${week.library} in your library`);
  const next = week.next ? ` · next in <span class="airing-soon" data-next-in>${esc(airingCountdown(week.next.at - now))}</span>` : '';
  return `Week ${isoWeek(start)} // ${esc(parts.join(' · '))}${next}`;
}

// The shows in the library by AniList id, with the Jellyfin id to open (a season's show). Kept a
// few minutes, since the page is opened often and the library seldom changes meanwhile.
async function airingLibrary() {
  if (airingLib && Date.now() - airingLib.at < AIRING_LIB_KEEP_MS) return airingLib.map;
  const list = await soft(api(`/Users/${session.userId}/Items?${qs({ Recursive: true, IncludeItemTypes: 'Series,Season,Movie',
    Fields: 'ProviderIds', EnableImages: false, EnableUserData: false })}`));
  const map = new Map();
  for (const i of list?.Items || []) {
    const al = +anilistId(i);
    if (!al) continue;
    const show = i.Type === 'Season' && i.SeriesId ? i.SeriesId : i.Id;
    if (!map.has(al) || i.Type !== 'Season') map.set(al, show);
  }
  if (list) airingLib = { at: Date.now(), map };
  return map;
}

// The account's AniList lists: { linked, current: Set, planning: Set }.
async function airingFollowing() {
  const r = await authRequest('/auth/anilist/following');
  const ids = v => new Set(Array.isArray(v) ? v.filter(Number.isInteger) : []);
  if (r.status !== 200 || !r.data?.linked) return { linked: false, current: new Set(), planning: new Set(), trouble: r.status === 502 };
  return { linked: true, current: ids(r.data.current), planning: ids(r.data.planning) };
}

function airingError(status) {
  if (status === 401) return 'Sign in again to see the schedule.';
  if (status === 404) return "The Airing page isn't set up on this server yet. Run ./setup.sh install on the server to add it.";
  if (status === 429) return 'That was a lot of reloads in a short time. Wait a minute, then try again.';
  if (status === 503) return 'AniList asked the server to slow down. Try again in a minute.';
  return "AniList isn't answering the server right now. Try again in a few minutes.";
}

// ---------- Rendering ----------

function airingTagsHtml(tags) {
  return tags.length ? `<span class="airing-tags">${tags.map(t => `<span class="atag atag-${t}" title="${esc(AIRING_TAGS[t][1])}">${esc(AIRING_TAGS[t][0])}</span>`).join('')}</span>` : '';
}

// One episode's row: a link to the show's page when it's in the library, else a button that
// opens its actions. k: its place in the page's list, for the button.
function airingRow(e, k, lib, now) {
  const show = lib.get(e.media.id);
  const cover = show ? `style="background-image:url('${posterUrl(show, 90)}')"`
    : `${e.media.cover ? `data-cover="${esc(e.media.cover)}"` : ''}${e.media.color ? ` style="background-color:${esc(e.media.color)}"` : ''}`;
  const title = airingTitle(e.media);
  const alt = [e.media.english, e.media.native].filter(x => x && x !== title).join(' · ');
  const cls = `airing-row state${e.next ? ' is-next' : ''}${e.aired ? ' is-aired' : ''}`;
  const inner = `
    <span class="airing-cover" ${cover} aria-hidden="true"></span>
    <span class="airing-text">
      <span class="airing-title"${alt ? ` title="${esc(alt)}"` : ''}>${esc(title)}</span>
      <span class="airing-meta">${esc(airingEpisode(e))} · ${esc(airingClock(e.at))}</span>
      ${e.next ? `<span class="airing-in" data-in="${e.at}">in ${esc(airingCountdown(e.at - now))}</span>` : ''}
      ${airingTagsHtml(e.tags)}
    </span>`;
  const label = `${title}, ${airingEpisode(e)} at ${airingClock(e.at)}${e.tags.length ? `, ${e.tags.map(t => AIRING_TAGS[t][1]).join(', ')}` : ''}`;
  return show
    ? `<li><a class="${cls}" href="#/item/${esc(show)}" data-at="${e.at}" aria-label="${esc(label)}">${inner}</a></li>`
    : `<li><button class="${cls}" type="button" data-entry="${k}" data-at="${e.at}" aria-label="${esc(label)}">${inner}</button></li>`;
}

function airingDayHtml(day, entries, lib, now, { today, past, phone, open = true }) {
  const name = `${today ? '▸ ' : ''}${airingDayName(day.date)}`;
  const rows = day.entries.length
    ? `<ul class="airing-rows">${day.entries.map(e => airingRow(e, entries.indexOf(e), lib, now)).join('')}</ul>`
    : '<p class="airing-none">Nothing airs.</p>';
  const cls = `airing-day${today ? ' is-today' : ''}${past ? ' is-past' : ''}`;
  if (phone) {
    return `
      <details class="${cls}" data-day="${day.n}"${open ? ' open' : ''}>
        <summary class="airing-dayname state">${esc(name)} <span class="airing-count">${day.entries.length}</span></summary>
        ${rows}
      </details>`;
  }
  return `
    <section class="${cls}" data-day="${day.n}" aria-label="${esc(day.date.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' }))}">
      <h2 class="airing-dayname">${esc(name)}</h2>
      ${rows}
    </section>`;
}

// The week's grid (or, on a phone, a list of days: today first, then the days to come, and the
// days before under "Earlier this week").
function airingGridHtml(week, lib, now, phone) {
  const entries = week.days.flatMap(d => d.entries);
  const todayN = week.days.findIndex(d => d.date.toDateString() === new Date(now * 1000).toDateString());
  const day = d => airingDayHtml(d, entries, lib, now, { today: d.n === todayN, past: todayN >= 0 ? d.n < todayN : week.days[6].date < new Date(now * 1000), phone });
  if (!phone) return `<div class="airing-grid">${week.days.map(day).join('')}</div>`;
  if (todayN < 0) return `<div class="airing-list">${week.days.map(day).join('')}</div>`;
  const earlier = week.days.slice(0, todayN);
  return `
    <div class="airing-list">
      ${week.days.slice(todayN).map(day).join('')}
      ${earlier.length ? `
        <details class="airing-earlier">
          <summary class="airing-dayname state">Earlier this week <span class="airing-count">${earlier.reduce((n, d) => n + d.entries.length, 0)}</span></summary>
          ${earlier.map(d => airingDayHtml(d, entries, lib, now, { past: true, phone: true })).join('')}
        </details>` : ''}
    </div>`;
}

const airingLegend = () => `
  <p class="airing-legend">${Object.entries(AIRING_TAGS).map(([k, [tag, text]]) => `<span><span class="atag atag-${k}">${esc(tag)}</span>${esc(text)}</span>`).join('')}</p>`;

// Covers from AniList come through the server, which wants the sign-in; so they are fetched here
// and shown from memory. A few at a time; the same show's cover once.
function airingCoverLoader() {
  const made = new Map();   // address -> promise of a blob: address, or null
  let stopped = false;
  const get = url => {
    if (!made.has(url)) {
      made.set(url, fetch(url, { headers: { Authorization: authHeader(session?.token) } })
        .then(r => (r.ok && /^image\//.test(r.headers.get('Content-Type') || '') ? r.blob() : null))
        .then(b => (b && !stopped ? URL.createObjectURL(b) : null))
        .catch(() => null));
    }
    return made.get(url);
  };
  return {
    load(root) {
      const queue = [...root.querySelectorAll('[data-cover]')];
      const worker = async () => {
        while (queue.length && !stopped) {
          const el = queue.shift();
          const src = await get(el.dataset.cover);
          if (src && !stopped) el.style.backgroundImage = `url("${src}")`;
        }
      };
      for (let k = 0; k < 4; k++) worker();
    },
    stop() {
      stopped = true;
      for (const p of made.values()) p.then(u => u && URL.revokeObjectURL(u));
    },
  };
}

// ---------- The page ----------

async function airingPage(view, query) {
  const params = new URLSearchParams(query);
  const offset = Math.max(-1, Math.min(1, Math.trunc(+params.get('week') || 0)));
  const start = airingWeekStart(offset);
  const from = Math.floor(start.getTime() / 1000 / 900) * 900;
  const weekLink = (n, label) => `<a href="#/airing${n ? `?week=${n}` : ''}"${n === offset ? ' aria-current="page"' : ''}>${label}</a>`;
  view.innerHTML = `
    <div class="enter airing">
      <div class="archive-head airing-head">
        <div class="archive-title">
          <p class="kicker">// Sendeplan</p>
          <h1 class="headline-large">Airing</h1>
        </div>
        <nav class="archive-tabs airing-weeks" aria-label="Week">
          ${weekLink(-1, '◂ Last week')}${weekLink(0, 'This week')}${weekLink(1, 'Next week ▸')}
        </nav>
      </div>
      <p class="archive-sub airing-sum" id="airing-sum">Week ${isoWeek(start)} // asking the server…</p>
      <div id="airing-body"></div>
    </div>`;
  const [r, lib, follow, seerr, nyaa] = await Promise.all([
    authRequest(`/airing/week?from=${from}`),
    airingLibrary(),
    airingFollowing(),
    seerrStatus().catch(() => ({})),
    nyaaStatus().catch(() => ({})),
  ]);
  const body = view.querySelector('#airing-body');
  if (!body || activeSignal?.aborted) return;
  if (r.status !== 200 || !Array.isArray(r.data?.entries)) {
    $('#airing-sum').textContent = `Week ${isoWeek(start)}`;
    body.innerHTML = emptyState('nosignal', "Couldn't load the schedule", airingError(r.status));
    return;
  }
  const data = r.data;
  const phoneQuery = matchMedia(AIRING_PHONE);
  const covers = airingCoverLoader();
  let week = null;
  let entries = [];
  const notes = [
    data.stale && `AniList didn't answer just now, so this is the schedule as it was at ${airingClock(data.at)}.`,
    follow.trouble && "AniList didn't answer about your lists, so FOL marks are missing for now.",
    !follow.linked && !follow.trouble && 'Link AniList in Settings to see which shows you follow.',
  ].filter(Boolean);

  const render = () => {
    const now = Date.now() / 1000;
    const focus = document.activeElement?.closest?.('#airing-body [data-at]');
    const focusKey = focus && `${focus.dataset.at}|${focus.dataset.entry ?? focus.getAttribute('href')}`;
    week = airingWeek(data.entries, start, now, lib, follow);
    entries = week.days.flatMap(d => d.entries);
    $('#airing-sum').innerHTML = airingSummary(week, start, now, follow.linked);
    body.innerHTML = week.count
      ? `${airingGridHtml(week, lib, now, phoneQuery.matches)}${airingLegend()}${notes.map(n => `<p class="body-medium muted airing-note">${esc(n)}</p>`).join('')}`
      : emptyState('antenna', 'Nothing airs this week', 'AniList lists no episodes for these seven days.');
    covers.load(body);
    // The remote keeps its place when the page is drawn again.
    if (focusKey) [...body.querySelectorAll('[data-at]')].find(el => `${el.dataset.at}|${el.dataset.entry ?? el.getAttribute('href')}` === focusKey)?.focus();
  };
  render();

  // The countdowns tick; when the next episode airs, the marks move on.
  const tick = () => {
    const now = Date.now() / 1000;
    if (week?.next && week.next.at <= now) return render();
    body.querySelectorAll('[data-in]').forEach(el => { el.textContent = `in ${airingCountdown(+el.dataset.in - now)}`; });
    const soon = $('#airing-sum [data-next-in]');
    if (soon && week?.next) soon.textContent = airingCountdown(week.next.at - now);
  };
  const timer = setInterval(tick, 20e3);
  const relayout = () => render();
  phoneQuery.addEventListener('change', relayout);

  body.addEventListener('click', e => {
    const b = e.target.closest('[data-entry]');
    if (b) airingActions(entries[+b.dataset.entry], { nyaa, seerr });
  });

  cleanup = () => {
    clearInterval(timer);
    phoneQuery.removeEventListener('change', relayout);
    covers.stop();
    airingDialog?.close();
  };
}

// ---------- What to do with a show that isn't in the library ----------

let airingDialog = null;
function airingDialogShow(html) {
  if (!airingDialog) {
    airingDialog = document.createElement('dialog');
    airingDialog.className = 'request-dialog airing-dialog';
    airingDialog.addEventListener('click', e => { if (e.target === airingDialog) airingDialog.close(); });
    document.body.append(airingDialog);
  }
  airingDialog.innerHTML = html;
  if (!airingDialog.open) airingDialog.showModal();
  return airingDialog;
}

function airingActions(e, { nyaa, seerr }) {
  if (!e) return;
  const m = e.media;
  const title = airingTitle(m);
  const q = nyaaQuery(m.romaji || title);
  const alt = nyaaQuery(m.english);
  const acts = [
    nyaa.ready && `<a class="btn btn-tonal btn-small state" href="${esc(nyaaHref(q, alt !== q ? alt : '', String(m.id)))}" data-airing-nyaa>
      <span class="material-symbols-sharp" aria-hidden="true">travel_explore</span>Find on Nyaa</a>`,
    seerr.ready && seerr.user && `<a class="btn btn-tonal btn-small state" href="#/requests?${new URLSearchParams({ view: 'discover', q: m.english || m.romaji || title })}" data-airing-request>
      <span class="material-symbols-sharp" aria-hidden="true">playlist_add</span>Request</a>`,
    nyaa.ready && `<button class="btn btn-tonal btn-small state" type="button" data-airing-auto>
      <span class="material-symbols-sharp" aria-hidden="true">schedule</span>Auto-download</button>`,
  ].filter(Boolean).join('');
  const dlg = airingDialogShow(`
    <div class="request-panel airing-panel">
      <p class="kicker">// ${esc(airingEpisode(e))} · ${esc(airingDayName(new Date(e.at * 1000)))} ${esc(airingClock(e.at))}</p>
      <h2 class="title-large">${esc(title)}</h2>
      ${[m.english, m.native].filter(x => x && x !== title).map(x => `<p class="body-medium muted">${esc(x)}</p>`).join('')}
      ${airingTagsHtml(e.tags)}
      <p class="body-medium">${acts ? 'Not in the library.' : "Not in the library. This account can't search Nyaa or make requests."}</p>
      <div class="actions">
        ${acts}
        <button class="btn btn-filled btn-small state" type="button" data-airing-close>Close</button>
      </div>
      <div class="airing-auto" hidden></div>
    </div>`);
  dlg.querySelector('[data-airing-close]').onclick = () => dlg.close();
  dlg.querySelectorAll('a').forEach(a => a.addEventListener('click', () => dlg.close()));
  const auto = dlg.querySelector('[data-airing-auto]');
  if (auto) {
    auto.onclick = async () => {
      auto.disabled = true;
      const box = dlg.querySelector('.airing-auto');
      box.hidden = false;
      await autograbBox(box, { al: m.id, title, query: q, from: e.episode });
      box.querySelector('input, select, button')?.focus();
    };
  }
  dlg.querySelector('a, button')?.focus();
}

// ---------- Auto-download rules ----------

// The words Nyaa is searched for, as the server builds them (airing.py search_words).
function autograbWords(rule) {
  return [rule.groups?.length === 1 ? rule.groups[0] : '', rule.query, rule.resolution].filter(Boolean).join(' ');
}

// The rules from the form, as the server takes them.
function autograbRule(form, best, base) {
  const pick = form.group.value;
  const groups = pick === 'seadex' ? best.slice(0, 5)
    : pick === 'other' ? form.groups.value.split(',').map(g => g.trim().replace(/^\[|\]$/g, '')).filter(Boolean).slice(0, 5) : [];
  return {
    on: form.querySelector('[data-ag-on]').getAttribute('aria-pressed') === 'true',
    query: form.query.value.trim().replace(/\s+/g, ' '),
    groups,
    seadex: pick === 'seadex',
    resolution: form.resolution.value,
    subs: form.subs.value,
    from: Math.max(1, Math.min(9999, Math.trunc(+form.from.value) || 1)),
    title: base.title,
    item: base.item || '',
  };
}

// What auto-download is waiting for, in words.
function autograbWaiting(d, now = Date.now() / 1000) {
  const out = [];
  const rule = d.rule;
  if (!rule) return out;
  if (!rule.on) return ['Off: nothing is looked for.'];
  if (d.waiting?.length) {
    const eps = d.waiting.map(w => w.episode);
    const list = eps.length > 3 ? `${eps[0]}–${eps.at(-1)}` : eps.join(', ');
    const next = d.next && d.next > now + 60 ? `next search about ${airingClock(d.next)}` : 'searching at the next run (every 10 minutes)';
    out.push(`Looking for episode ${list} on Nyaa: ${next}.`);
  } else if (d.media?.next) {
    out.push(`Waiting for episode ${d.media.next.episode}, which airs ${airingDayName(new Date(d.media.next.at * 1000))} ${airingClock(d.media.next.at)} (in ${airingCountdown(d.media.next.at - now)}).`);
  } else if (d.media) {
    out.push(d.media.status === 'FINISHED' ? 'The show has finished airing; every episode wanted has been grabbed or given up on.' : 'AniList lists no next episode yet.');
  } else {
    out.push("AniList hasn't been asked about the show yet; the next run does.");
  }
  if (d.missed?.length) out.push(`Gave up on episode ${d.missed.slice(-5).join(', ')}: not on Nyaa a day after airing. Saving the rules again tries again.`);
  return out;
}

// The rules box for one AniList entry, filled into `box`. Returns false when this account can't
// set rules here (or the server has no auto-download), so the box can go. base: { al, title,
// item (Jellyfin id), query (search words to start with), from (the first episode to offer) }.
async function autograbBox(box, base) {
  box.innerHTML = '<p class="body-medium muted">Asking the server…</p>';
  const [r, sd] = await Promise.all([authRequest(`/airing/rules/${base.al}`), seadexFor(base.al)]);
  if (r.status !== 200 || !r.data) {
    box.innerHTML = r.status === 404 || r.status === 403 ? '' : `<p class="body-medium muted">${esc(r.data?.error || "Auto-download isn't answering right now.")}</p>`;
    return r.status !== 404 && r.status !== 403;
  }
  const best = [...new Set((sd?.releases || []).filter(x => x.best && x.group).map(x => x.group))];
  const opts = (list, on) => list.map(([v, label]) => `<option value="${esc(v)}"${v === on ? ' selected' : ''}>${esc(label)}</option>`).join('');
  const draw = d => {
    // New rules start from the next episode to air (or the one the Airing page was showing), so
    // what's already in the library isn't fetched again.
    const rule = d.rule || { on: true, query: base.query || nyaaQuery(base.title), groups: [], seadex: false, resolution: '1080p', subs: 'en',
      from: base.from || Math.max(1, (d.media?.latest || 0) + 1) };
    const group = rule.seadex && best.length ? 'seadex' : rule.groups.length ? 'other' : '';
    const grabs = d.grabs || [];
    box.innerHTML = `
      <form class="ag-form" data-al="${esc(base.al)}">
        <button class="list-item toggle state" type="button" data-ag-on aria-pressed="${rule.on}">
          <span class="toggle-box" aria-hidden="true"></span>
          <span class="list-text">
            <span class="title">Download new episodes by themselves</span>
            <span class="support">Once an episode airs, the server looks on Nyaa for it (politely: every half hour at most, for a day) and sends the best match to Downloads.</span>
          </span>
        </button>
        <div class="ny-prefs-row ag-row">
          <label class="select" title="Release group"><span class="material-symbols-sharp" aria-hidden="true">groups</span>
            <select name="group" aria-label="Release group">${opts([['', 'Any group'], ...(best.length ? [['seadex', `SeaDex's best: ${best.join(', ')}`]] : []), ['other', 'These groups…']], group)}</select></label>
          <label class="select" title="Picture size"><span class="material-symbols-sharp" aria-hidden="true">aspect_ratio</span>
            <select name="resolution" aria-label="Picture size">${opts([['', 'Any size'], ...NYAA_RESOLUTIONS.map(x => [x, x])], rule.resolution)}</select></label>
          <label class="select" title="Subtitles"><span class="material-symbols-sharp" aria-hidden="true">subtitles</span>
            <select name="subs" aria-label="Subtitles">${opts([['en', 'English subs'], ['raw', 'Raw']], rule.subs)}</select></label>
        </div>
        <label class="field" data-ag-groups${group === 'other' ? '' : ' hidden'}><span>Release groups, most wanted first</span>
          <input name="groups" type="text" maxlength="200" value="${esc(group === 'other' ? rule.groups.join(', ') : '')}" placeholder="SubsPlease, Erai-raws" autocomplete="off" spellcheck="false"></label>
        <div class="ag-row2">
          <label class="field ag-from"><span>From episode</span>
            <input name="from" type="number" min="1" max="9999" inputmode="numeric" value="${esc(rule.from)}"></label>
          <label class="field ag-query"><span>Search words</span>
            <input name="query" type="text" maxlength="100" value="${esc(rule.query)}" autocomplete="off" spellcheck="false"></label>
        </div>
        <p class="body-medium ag-try"><a href="#" data-ag-try>See what Nyaa has for these words</a></p>
        <div class="actions">
          ${d.rule ? '<button class="btn btn-tonal state" type="button" data-ag-remove>Remove</button>' : ''}
          <button class="btn btn-filled state" type="submit">${d.rule ? 'Save' : 'Turn on'}</button>
        </div>
        <p class="body-medium sys-status ag-msg" role="status"></p>
      </form>
      <div class="ag-state">
        ${autograbWaiting(d).map(t => `<p class="body-medium ag-wait">${esc(t)}</p>`).join('')}
        ${d.note?.text ? `<p class="body-medium muted ag-note">${esc(d.note.text)} <span>(${esc(ago(new Date(d.note.at * 1000).toISOString()))})</span></p>` : ''}
        ${d.anilist ? `<p class="body-medium muted">${esc(d.anilist)}, so this may be out of date.</p>` : ''}
        ${grabs.length ? `
          <ol class="sys-steps ag-grabs" aria-label="Last grabs">${grabs.slice(0, 5).map(g => `
            <li class="sys-step" data-state="done">
              <span class="sys-mark" aria-hidden="true">[✓]</span>
              <span class="sys-step-text"><b>Episode ${esc(g.episode)}</b><span>${esc(g.name)}</span><span class="muted">${esc(ago(new Date(g.at * 1000).toISOString()))}</span></span>
            </li>`).join('')}
          </ol>` : ''}
      </div>`;
    const form = box.querySelector('form');
    const msg = form.querySelector('.ag-msg');
    const tryLink = form.querySelector('[data-ag-try]');
    const update = () => {
      form.querySelector('[data-ag-groups]').hidden = form.group.value !== 'other';
      tryLink.href = nyaaHref(autograbWords(autograbRule(form, best, base)), '', String(base.al));
    };
    update();
    form.addEventListener('input', update);
    form.addEventListener('change', update);
    tryLink.addEventListener('click', () => airingDialog?.close());
    form.querySelector('[data-ag-on]').onclick = e => {
      const b = e.currentTarget;
      b.setAttribute('aria-pressed', String(b.getAttribute('aria-pressed') !== 'true'));
    };
    const send = async (method, body) => {
      msg.textContent = 'Saving…';
      msg.dataset.tone = '';
      const res = await authRequest(`/airing/rules/${base.al}`, method, body);
      if (res.status === 200 && res.data) {
        draw(res.data);
        snackbar(res.data.rule?.on ? 'Auto-download is on.' : 'Auto-download is off.');
      } else if (res.status === 204) {
        draw({ ...d, rule: null, waiting: [], next: null, missed: [] });
        snackbar('Auto-download removed.');
      } else {
        msg.dataset.tone = 'bad';
        msg.textContent = res.status === 400 ? `Couldn't save: ${res.data?.error || 'something in the form'}.`
          : res.status === 403 ? "Your account can't add downloads, so it can't set auto-download either."
            : "Couldn't save just now. Try again in a moment.";
      }
    };
    form.onsubmit = e => {
      e.preventDefault();
      const rule = autograbRule(form, best, base);
      if (!rule.query) { msg.dataset.tone = 'bad'; msg.textContent = 'Give the words to search Nyaa for.'; return; }
      if (form.group.value === 'other' && !rule.groups.length) { msg.dataset.tone = 'bad'; msg.textContent = 'Name a release group, or pick Any group.'; return; }
      send('PUT', rule);
    };
    const remove = form.querySelector('[data-ag-remove]');
    if (remove) remove.onclick = () => send('DELETE');
  };
  draw(r.data);
  return true;
}

// An anime show's page: the rules box, for accounts that may add downloads. The AniList entry is
// the latest season's that has one (a new season is usually its own entry), else the show's.
async function autograbTitleSection(view, item) {
  if (item.Type !== 'Series' || !isAnime(item)) return;
  if (!(await nyaaStatus()).ready) return;
  const seasons = await soft(api(`/Shows/${item.Id}/Seasons?${qs({ UserId: session.userId, Fields: 'ProviderIds' })}`));
  const latest = (seasons?.Items || []).filter(s => anilistId(s)).sort((a, b) => (a.IndexNumber ?? 0) - (b.IndexNumber ?? 0)).at(-1);
  const al = anilistId(latest) || anilistId(item);
  if (!/^[1-9]\d{0,8}$/.test(al) || !location.hash.includes(item.Id) || view.querySelector('#autograb')) return;
  const name = latest && latest.Name ? `${item.Name}, ${latest.Name}` : item.Name;
  const html = `
    <section class="section" id="autograb">
      ${heading('Auto-download', 'antenna', 'Automatik')}
      <p class="body-medium muted section-note">New episodes of ${esc(name)} (AniList ${esc(al)}), from Nyaa as they air, then into the library.</p>
      <div class="ag-box"></div>
    </section>`;
  const before = view.querySelector('#eps') || view.querySelector('.carousel')?.closest('section');
  if (before) before.insertAdjacentHTML('beforebegin', html);
  else view.querySelector('.enter')?.insertAdjacentHTML('beforeend', html);
  const sec = view.querySelector('#autograb');
  if (!(await autograbBox(sec.querySelector('.ag-box'), { al, title: item.Name, item: item.Id, query: nyaaQuery(item.Name) }))) sec.remove();
}

// ---------- The System page's line ----------

// "Auto-download: 3 shows on · last ran 5 minutes ago: Searched 1 show, grabbed 1 episode."
function autograbLine(rules, last) {
  const on = rules.filter(x => x.on).length;
  const head = `Auto-download: ${on ? `${on} ${on === 1 ? 'show' : 'shows'} on` : 'no show on'}`;
  if (!last) return `${head} · it hasn't run yet.`;
  const errors = Array.isArray(last.errors) && last.errors.length ? ` ${last.errors[0]}${last.errors.length > 1 ? ` (and ${last.errors.length - 1} more)` : ''}` : '';
  return `${head} · last ran ${ago(new Date(last.at * 1000).toISOString())}: ${last.text || ''}${errors}`;
}

async function autograbSystemLine(el) {
  if (!el) return;
  const r = await authRequest('/airing/rules');
  if (r.status !== 200 || !Array.isArray(r.data?.rules)) { el.hidden = true; return; }
  el.hidden = false;
  el.dataset.tone = r.data.last && !r.data.last.ok ? 'bad' : '';
  el.textContent = autograbLine(r.data.rules, r.data.last);
}
