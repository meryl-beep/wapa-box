// AniList: each account can link its own AniList account, and the anime episodes it finishes
// here move its AniList list along (progress, watching, completed on the last episode). The
// sign-in service (auth/wapa-auth.py, /auth/anilist/...) keeps AniList's code and talks to
// AniList; after linking, this browser only ever hears "linked as <name>". This file is the
// Settings section and the player's "an episode was finished" call.

const ANILIST_AUTHORIZE = 'https://anilist.co/api/v2/oauth/authorize';
const WATCHED_SHARE = 0.9;      // as Jellyfin: stopping past 90% counts as watched

// ---------- Helpers (no page needed; tests/anilist.test.js) ----------

// The page where someone allows wapa-box on their AniList account. The household's AniList
// client sends them on to AniList's own page showing a code to copy (the "PIN" address), so no
// address of this server needs to be reachable from outside.
const anilistAuthUrl = clientId => `${ANILIST_AUTHORIZE}?${new URLSearchParams({ client_id: clientId, response_type: 'token' })}`;

// The code from what was pasted: the code itself (spaces and line breaks dropped), or a whole
// address with #access_token=... in it. '' when it can't be one.
function anilistToken(pasted) {
  const text = String(pasted ?? '').trim();
  const inUrl = /[#&?]access_token=([^&\s]+)/.exec(text);
  let token = text.replace(/\s+/g, '');
  if (inUrl) {
    try { token = decodeURIComponent(inUrl[1]); } catch { return ''; }
  }
  return /^[A-Za-z0-9._-]{20,4096}$/.test(token) ? token : '';
}

// Whether playback stopped at pos seconds of an episode duration seconds long finished it.
const watchedEnough = (pos, duration) => duration > 0 && pos / duration >= WATCHED_SHARE;

if (typeof module !== 'undefined') {
  module.exports = { anilistAuthUrl, anilistToken, watchedEnough, WATCHED_SHARE };
}

// ---------- The player ----------

// Fire and forget: the service decides whether it's anime on AniList, and a problem there never
// reaches the player. It shows in Settings instead.
function anilistWatched(itemId) {
  authRequest('/auth/anilist/watched', 'POST', { ItemId: itemId });
}

// ---------- Settings → AniList ----------

async function renderAnilistSettings(el) {
  const r = await authRequest('/auth/anilist');
  if (!el.isConnected) return;
  if (r.status !== 200 || !r.data) {
    el.innerHTML = `<p class="body-medium muted">${r.status === 404
      ? 'AniList needs a newer wapa-box on the server. Updating it (<code>sudo ./install.sh</code>) adds it.'
      : "The sign-in service isn't answering, so AniList can't be changed right now."}</p>`;
    return;
  }
  const st = r.data;
  if (st.linked) return anilistLinked(el, st);
  if (!st.clientId) {
    el.innerHTML = `<p class="body-medium muted">AniList isn't set up on this server yet. Whoever runs it can
      add an AniList client with <code>./setup.sh plugins</code>; then each account links its own AniList here.</p>`;
    return;
  }
  const url = anilistAuthUrl(st.clientId);
  el.innerHTML = `
    <p class="body-medium muted">Link your AniList account, and every anime episode you finish here moves your list along: the episode you're on, watching, and completed after the last one.</p>
    <form class="anilist-link" id="anilist-form">
      <p class="body-medium">1. <a href="${esc(url)}" target="_blank" rel="noopener">Open AniList</a>, sign in there, and choose Approve. AniList then shows a long code.</p>
      <p class="body-medium">2. Copy all of it, paste it here, and choose Link.</p>
      <label class="field"><span>Code from AniList</span>
        <textarea name="token" rows="3" spellcheck="false" autocomplete="off" autocapitalize="none" required></textarea></label>
      <p class="error-text" id="anilist-err" role="alert"></p>
      <div class="actions">
        <a class="btn btn-tonal state" href="${esc(url)}" target="_blank" rel="noopener">Open AniList</a>
        <button class="btn btn-filled state" type="submit">Link</button>
      </div>
    </form>`;
  const form = $('#anilist-form');
  form.onsubmit = async e => {
    e.preventDefault();
    const err = $('#anilist-err');
    const token = anilistToken(form.token.value);
    if (!token) { err.textContent = "That isn't the whole code. Copy it again from AniList's page."; return; }
    const btn = form.querySelector('[type="submit"]');
    btn.disabled = true;
    err.textContent = '';
    const done = await authRequest('/auth/anilist/link', 'POST', { Token: token });
    if (!el.isConnected) return;
    btn.disabled = false;
    if (done.status === 200 && done.data?.linked) {
      snackbar(`Linked to AniList as ${done.data.name}.`);
      return anilistLinked(el, done.data);
    }
    err.textContent = done.data?.error === 'bad_token'
      ? "AniList didn't accept that code. Open AniList again for a fresh one."
      : "AniList didn't answer. Try again in a moment.";
  };
}

function anilistLinked(el, st) {
  const last = st.last;
  el.innerHTML = `
    <dl class="facts">
      <dt>Linked as</dt><dd id="anilist-name">${esc(st.name)}</dd>
      <dt>Last update</dt><dd id="anilist-last">${last
        ? `${last.ok ? '' : '<b>Not sent.</b> '}${esc(last.text)} · ${esc(ago(new Date(last.at * 1000).toISOString()))}`
        : 'None yet'}</dd>
    </dl>
    <div class="list">${toggleRow('anilist', { key: 'on', name: 'Update my AniList', help: 'Each anime episode you finish moves your AniList list along. Off: nothing is sent' })}</div>
    <p class="body-medium muted section-note">Only shows Jellyfin has matched on AniList are sent. Unlinking forgets the code on this server; to take wapa-box's access away on AniList as well, open AniList's Settings → Apps.</p>
    <div class="actions"><button class="btn btn-tonal state" type="button" id="anilist-unlink">Unlink</button></div>`;
  const toggle = el.querySelector('[data-anilist]');
  toggle.setAttribute('aria-pressed', String(!!st.on));
  toggle.onclick = async () => {
    const r = await authRequest('/auth/anilist/enable', 'POST', { On: !st.on });
    if (r.status !== 200 || !r.data) { snackbar("That didn't work. Try again in a moment."); return; }
    anilistLinked(el, r.data);
  };
  $('#anilist-unlink').onclick = async () => {
    const r = await authRequest('/auth/anilist/unlink', 'POST');
    if (r.status !== 204 && r.status !== 200) { snackbar("That didn't work. Try again in a moment."); return; }
    snackbar('AniList unlinked.');
    renderAnilistSettings(el);
  };
}
