// SeaDex (seadex.moe, which releases.moe now redirects to): the anime community's list of the
// best release of each show, by AniList id, with a short note on why. The server asks SeaDex
// (nginx.conf, /seadex/entries) only for accounts that may manage downloads, at home, and keeps
// each answer for 6 hours. Nyaa results that SeaDex lists get a mark (nyaa.js), and anime title
// pages list SeaDex's picks. Also here: each account's preferred release groups, picture size and
// subtitle language, which sort Nyaa's results (kept in this browser).

const SEADEX = '/seadex/entries';

// ---------- Reading what SeaDex sends (tests/seadex.test.js) ----------

// SeaDex's answer (a PocketBase list with the torrents expanded) -> what wapa-box uses: the note,
// and the Nyaa releases it lists (other trackers are private and can't be downloaded from here).
// { none: true } when SeaDex has no entry for the show.
function parseSeadex(data) {
  const e = data?.items?.[0];
  if (!e || typeof e !== 'object') return { none: true, notes: '', releases: [] };
  const releases = (Array.isArray(e.expand?.trs) ? e.expand.trs : [])
    .filter(t => t && typeof t === 'object' && /^nyaa$/i.test(t.tracker || ''))
    .map(t => ({
      group: String(t.releaseGroup || '').trim().slice(0, 60),
      hash: /^[0-9a-f]{40}$/i.test(t.infoHash || '') ? t.infoHash.toLowerCase() : '',
      page: /^https:\/\/nyaa\.si\/view\/\d+$/.test(t.url || '') ? t.url : '',
      best: t.isBest === true,
      dualAudio: t.dualAudio === true,
      tags: (Array.isArray(t.tags) ? t.tags : []).filter(x => typeof x === 'string' && x).map(x => x.slice(0, 30)).slice(0, 6),
    }))
    .filter(r => r.hash || r.page);
  return {
    none: false,
    notes: String(e.notes || '').trim().slice(0, 4000),
    incomplete: e.incomplete === true,
    releases,
  };
}

// The SeaDex release a Nyaa result is, by info hash or by its page on Nyaa; null when none.
function seadexMatch(r, sd) {
  if (!r || !sd?.releases?.length) return null;
  return sd.releases.find(x => (x.hash && x.hash === r.hash) || (x.page && x.page === r.page)) || null;
}

// "Best" and "Alternative" (SeaDex's words), with the release's own tags.
const seadexLabel = x => (x.best ? 'SeaDex best' : 'SeaDex alternative');
const seadexTags = x => [x.dualAudio && 'Dual audio', ...x.tags].filter(Boolean);

// One line naming SeaDex's picks: "Best: PMR. Alternative: LostYears."
function seadexSummary(sd) {
  const names = best => [...new Set(sd.releases.filter(x => x.best === best).map(x => x.group || 'unnamed group'))].join(', ');
  return [names(true) && `Best: ${names(true)}.`, names(false) && `Alternative: ${names(false)}.`].filter(Boolean).join(' ');
}

// ---------- Preferred releases (tests/seadex.test.js) ----------

// Subtitle languages: how a release's name (or Nyaa's category) says it has them.
const NYAA_LANGS = {
  en: ['English', /\b(?:eng(?:lish)?|multi[- ]?subs?)\b/i, /English-translated/i],
  es: ['Spanish', /\b(?:spa(?:nish)?|espa[ñn]ol|esp|vose|latino)\b/i],
  pt: ['Portuguese', /\b(?:pt-?br|portugu[eê]se?|por)\b/i],
  fr: ['French', /\b(?:vostfr|french|fre|fra)\b/i],
  de: ['German', /\b(?:ger(?:man)?|deu|deutsch|gersub)\b/i],
  it: ['Italian', /\b(?:ita(?:lian)?)\b/i],
  ar: ['Arabic', /\b(?:ara(?:bic)?)\b/i],
  ru: ['Russian', /\b(?:rus(?:sian)?)\b/i],
};
const NYAA_RESOLUTIONS = ['2160p', '1080p', '720p', '480p'];

// "SubsPlease, Erai-raws ,subsplease" -> ['SubsPlease', 'Erai-raws']: first is most wanted.
function prefGroups(text) {
  const out = [];
  for (const g of String(text || '').split(',').map(s => s.trim().replace(/^\[|\]$/g, '').slice(0, 40)).filter(Boolean)) {
    if (!out.some(x => x.toLowerCase() === g.toLowerCase())) out.push(g);
  }
  return out.slice(0, 10);
}

// Whatever was kept, made safe to use.
function cleanPrefs(p) {
  return {
    groups: prefGroups(Array.isArray(p?.groups) ? p.groups.join(',') : ''),
    resolution: NYAA_RESOLUTIONS.includes(p?.resolution) ? p.resolution : '',
    lang: NYAA_LANGS[p?.lang] ? p.lang : '',
  };
}
const hasPrefs = p => !!(p.groups.length || p.resolution || p.lang);

function langMatches(r, lang) {
  const [, name, cat] = NYAA_LANGS[lang] || [];
  return !!name && (name.test(r.title || '') || (!!cat && cat.test(r.category || '')));
}

// How well a release fits the preferences: a preferred group counts most (the first named most of
// all), then the picture size, then the subtitle language. 0 for no preferences.
function prefScore(r, p) {
  let s = 0;
  const g = p.groups.findIndex(x => x.toLowerCase() === String(r.group || '').toLowerCase());
  if (g >= 0) s += 1000 - g * 10;
  if (p.resolution && r.resolution === p.resolution) s += 5;
  if (p.lang && langMatches(r, p.lang)) s += 3;
  return s;
}

if (typeof module !== 'undefined') {
  module.exports = { parseSeadex, seadexMatch, seadexSummary, seadexTags, prefGroups, cleanPrefs, hasPrefs, prefScore, langMatches, NYAA_LANGS };
}

// ---------- In the browser ----------

// Per account, in this browser.
const prefsKey = () => `nyaaPrefs:${session?.userId || ''}`;
const nyaaPrefs = () => cleanPrefs(store.get(prefsKey()));
const setNyaaPrefs = p => store.set(prefsKey(), cleanPrefs(p));

// SeaDex's entry for an AniList id, asked once per page load; null when SeaDex (or the server's
// way to it) isn't there. It's a nice-to-have, so a problem never stops a Nyaa search.
const seadexSeen = new Map();
function seadexFor(al) {
  al = String(al || '');
  if (!/^[1-9]\d{0,8}$/.test(al)) return Promise.resolve(null);
  if (!seadexSeen.has(al)) {
    const p = fetch(`${SEADEX}?al=${al}`, { headers: { Authorization: authHeader(session?.token) } }).then(async res => {
      if (!res.ok || !/json/i.test(res.headers.get('Content-Type') || '')) throw new Error(`SeaDex ${res.status}`);
      return parseSeadex(await res.json());
    });
    p.catch(() => seadexSeen.delete(al));
    seadexSeen.set(al, p);
  }
  return seadexSeen.get(al).catch(() => null);
}

// A show's AniList id, from Jellyfin's AniList plugin.
const anilistId = item => Object.entries(item?.ProviderIds || {}).find(([k]) => k.toLowerCase() === 'anilist')?.[1] || '';

// The preferences form, below Nyaa's results. onChange runs after a save.
function nyaaPrefsForm(onChange) {
  const p = nyaaPrefs();
  const opts = (list, on) => list.map(([v, label]) => `<option value="${esc(v)}"${v === on ? ' selected' : ''}>${esc(label)}</option>`).join('');
  const html = `
    <details class="ny-prefs" id="ny-prefs">
      <summary class="state">
        <span class="material-symbols-sharp" aria-hidden="true">tune</span>Preferred releases${hasPrefs(p) ? ' · on' : ''}
      </summary>
      <form class="ny-prefs-form">
        <p class="body-medium muted">Releases that fit come first, whichever order is picked above. Kept in this browser, for your account.</p>
        <label class="field"><span>Release groups, most wanted first</span>
          <input name="groups" type="text" maxlength="400" value="${esc(p.groups.join(', '))}" placeholder="SubsPlease, Erai-raws" autocomplete="off" spellcheck="false"></label>
        <div class="ny-prefs-row">
          <label class="select" title="Picture size"><span class="material-symbols-sharp" aria-hidden="true">aspect_ratio</span>
            <select name="resolution" aria-label="Picture size">${opts([['', 'Any size'], ...NYAA_RESOLUTIONS.map(r => [r, r])], p.resolution)}</select></label>
          <label class="select" title="Subtitles"><span class="material-symbols-sharp" aria-hidden="true">subtitles</span>
            <select name="lang" aria-label="Subtitle language">${opts([['', 'Any subtitles'], ...Object.entries(NYAA_LANGS).map(([k, [n]]) => [k, `${n} subtitles`])], p.lang)}</select></label>
        </div>
        <div class="actions">
          <button class="btn btn-tonal state" type="button" data-prefs-clear>Clear</button>
          <button class="btn btn-filled state" type="submit">Save</button>
        </div>
      </form>
    </details>`;
  const bind = root => {
    const form = root.querySelector('.ny-prefs-form');
    const sum = root.querySelector('#ny-prefs summary');
    const save = p2 => {
      setNyaaPrefs(p2);
      const now = nyaaPrefs();
      form.groups.value = now.groups.join(', ');
      form.resolution.value = now.resolution;
      form.lang.value = now.lang;
      sum.lastChild.textContent = `Preferred releases${hasPrefs(now) ? ' · on' : ''}`;
      onChange();
    };
    form.onsubmit = e => {
      e.preventDefault();
      save({ groups: prefGroups(form.groups.value), resolution: form.resolution.value, lang: form.lang.value });
      snackbar('Preferences saved.');
    };
    form.querySelector('[data-prefs-clear]').onclick = () => { save({}); snackbar('Preferences cleared.'); };
  };
  return { html, bind };
}

// ---------- Anime title pages ----------

// SeaDex's picks for the show, with its note, a link to each on Nyaa, and Download.
async function seadexTitleSection(view, item) {
  if ((item.Type !== 'Series' && item.Type !== 'Movie') || !isAnime(item)) return;
  const al = anilistId(item);
  if (!al || !(await nyaaStatus()).ready) return;
  const sd = await seadexFor(al);
  if (!sd || sd.none || (!sd.releases.length && !sd.notes) || !location.hash.includes(item.Id) || view.querySelector('#seadex')) return;
  const sorted = [...sd.releases].sort((a, b) => b.best - a.best);
  const rows = sorted.map((x, n) => {
    const tags = seadexTags(x);
    const magnet = nyaaMagnet(x.hash, `[${x.group}] ${item.Name}`);
    return `
      <div class="dl-row ny-row" data-seadex="${x.best ? 'best' : 'alt'}">
        <div class="dl-head">
          <span class="dl-state sd-mark">${x.best ? 'Best' : 'Alternative'}</span>
          <span class="dl-name">${esc(x.group || 'Unnamed group')}</span>
        </div>
        ${tags.length ? `<p class="filter-line">${tags.map(t => `<span>${esc(t)}</span>`).join('')}</p>` : ''}
        <div class="dl-foot">
          <span class="dl-meta">${x.hash ? `Info hash ${esc(x.hash.slice(0, 8))}…` : 'On Nyaa'}</span>
          <span class="dl-acts">
            ${x.page ? `<a class="icon-btn state" href="${esc(x.page)}" target="_blank" rel="noopener noreferrer" aria-label="Open on Nyaa: ${esc(x.group)}" title="Open on Nyaa">
              <span class="material-symbols-sharp" aria-hidden="true">open_in_new</span></a>` : ''}
            ${magnet ? `<button class="btn btn-tonal btn-small state" type="button" data-sd-get="${n}" aria-label="Download ${esc(x.group)}'s release">
              <span class="material-symbols-sharp" aria-hidden="true">download</span>Download</button>` : ''}
          </span>
        </div>
      </div>`;
  });
  const html = `
    <section class="section" id="seadex">
      ${heading('Best release', 'eye', 'Beste Fassung')}
      <p class="body-medium muted section-note">From SeaDex (seadex.moe), the anime community's list of the best release of each show.${sd.incomplete ? ' SeaDex marks this entry as not finished yet.' : ''}</p>
      ${sd.notes ? `<p class="body-medium sd-notes">${esc(sd.notes)}</p>` : ''}
      ${rows.length ? `<div class="dl-list">${rows.join('')}</div>` : ''}
    </section>`;
  const before = view.querySelector('#eps') || view.querySelector('.carousel')?.closest('section');
  if (before) before.insertAdjacentHTML('beforebegin', html);
  else view.querySelector('.enter')?.insertAdjacentHTML('beforeend', html);
  const sec = view.querySelector('#seadex');
  sec?.addEventListener('click', async e => {
    const b = e.target.closest('[data-sd-get]');
    const x = b && sorted[+b.dataset.sdGet];
    if (!x || b.dataset.sent) return;
    b.dataset.sent = 'yes';
    const out = await addTorrents({ links: [nyaaMagnet(x.hash, `[${x.group}] ${item.Name}`)] });
    if (out.added.length || out.dupes.length) {
      b.innerHTML = `<span class="material-symbols-sharp" aria-hidden="true">check</span>${out.added.length ? 'Added' : 'Already added'}`;
    } else {
      delete b.dataset.sent;
    }
  });
}
