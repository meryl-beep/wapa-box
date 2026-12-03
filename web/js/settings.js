// Settings page: accessibility switches, theme editor (presets, the six base colors, CRT effects,
// a shareable theme code), playback preferences, sign-in security (security.js), AniList
// (anilist.js), and server details. Every change applies at once and is saved in this browser
// (see theme.js and prefs() in core.js).

// A select row for a preference. options are [value, label] pairs.
const selectRow = (key, label, options) => `
  <label class="field-row">
    <span class="title">${esc(label)}</span>
    <select class="pick" data-pref-select="${key}">
      ${options.map(([v, t]) => `<option value="${esc(v)}">${esc(t)}</option>`).join('')}
    </select>
  </label>`;

const PLAYBACK_PREFS = [
  { key: 'autoplayNext', name: 'Autoplay next episode', help: 'Start the next episode 10 seconds after one ends' },
  { key: 'autoSkip', name: 'Skip intros automatically', help: 'Jump past intros, recaps, and previews when the server marks them' },
  { key: 'nightMode', name: 'Night mode by default', help: 'Narrow the gap between loud and quiet parts, for late-night viewing' },
];

const BROWSE_PREFS = [
  { key: 'remoteNav', name: 'Arrow-key navigation', help: 'Arrow keys move between buttons and posters, for TV remotes and keyboards' },
  { key: 'dataSaver', name: 'Data saver', help: 'Auto capped at 8 Mbps and smaller artwork, for mobile or metered connections' },
];

const AUDIO_CHOICES = [['', 'File default'], ...LANGS];
// How to show styled subtitles (ASS/SSA, used by most anime releases).
const STYLED_SUB_CHOICES = [
  ['styled', 'Styled, drawn in the browser'],
  ['burn', 'Burned in by the server'],
  ['plain', 'Plain text'],
];

// A switch row. attr is the data attribute that names what it switches.
const toggleRow = (attr, { key, name, help }) => `
  <button class="list-item toggle state" type="button" data-${attr}="${key}" aria-pressed="false">
    <span class="toggle-box" aria-hidden="true"></span>
    <span class="list-text">
      <span class="title">${esc(name)}</span>
      <span class="support">${esc(help)}</span>
    </span>
  </button>`;

// Settings → System log.
function renderErrorLog(el) {
  const log = errorLog().slice().reverse();
  el.innerHTML = `
    ${log.length ? `<ol class="error-log">${log.map(e => `
      <li><time>${esc(new Date(e.at).toLocaleString())}</time> <b>${esc(e.kind)}</b> ${esc(e.message)}${e.detail ? ` <span>${esc(e.detail)}</span>` : ''}${e.page ? ` <span>${esc(e.page)}</span>` : ''}</li>`).join('')}</ol>`
      : '<p class="body-medium muted">Nothing logged. Good.</p>'}
    <div class="actions">
      <button class="btn btn-tonal state" type="button" data-log-copy ${log.length ? '' : 'disabled'}>Copy log</button>
      <button class="btn btn-tonal state" type="button" data-log-clear ${log.length ? '' : 'disabled'}>Clear log</button>
    </div>`;
  el.querySelector('[data-log-copy]').onclick = async () => {
    const text = [`wapa-box ${VERSION} · ${navigator.userAgent}`, ...log.map(e => `${e.at} [${e.kind}] ${e.message} ${e.detail} ${e.page}`.trim())].join('\n');
    try {
      await navigator.clipboard.writeText(text);
      snackbar('Log copied.');
    } catch {
      snackbar("Couldn't copy here; select the log and copy it.");
    }
  };
  el.querySelector('[data-log-clear]').onclick = () => {
    store.del(LOG_KEY);
    renderErrorLog(el);
  };
}

async function settings(view) {
  const root = document.documentElement;
  const info = await soft(api('/System/Info/Public'));
  const preview = c => `
    <span class="preset-view" aria-hidden="true"
      style="--p-bg:${c.bg};--p-accent:${c.accent};--p-text:${c.text};--p-dim:${c.dim}">
      <span></span><span></span><span></span>
    </span>`;

  view.innerHTML = `
    <div class="enter">
      <p class="kicker">// System · display calibration</p>
      <h1 class="headline-large">Settings</h1>
      <p class="body-medium muted">Changes apply right away and are saved in this browser.</p>
      <div class="settings-admin" id="settings-admin" hidden>
        <a class="dl-strip state" id="settings-system" href="#/system">
          ${px('wrench')}<b>System</b> · server status, hardware transcoding, updates
          <span class="material-symbols-sharp" aria-hidden="true">chevron_right</span>
        </a>
        <a class="dl-strip state" id="settings-accounts" href="#/accounts">
          ${px('idcard')}<b>Accounts</b> · who can sign in, and what they may do
          <span class="material-symbols-sharp" aria-hidden="true">chevron_right</span>
        </a>
        <a class="dl-strip state" id="settings-tools" href="#/tools">
          ${px('wrench')}<b>Server tools</b> · packages, for admins with two-factor
          <span class="material-symbols-sharp" aria-hidden="true">chevron_right</span>
        </a>
      </div>

      <section class="section">
        ${heading('Accessibility', 'eye', 'Barrierefreiheit')}
        <div class="list">${A11Y.map(f => toggleRow('a11y', f)).join('')}</div>
      </section>

      <section class="section">
        ${heading('Presets', 'flower', 'Vorlagen')}
        <div class="presets">
          ${Object.entries(THEMES).map(([id, t]) => `
            <button class="preset state" type="button" data-preset="${id}" aria-pressed="false">
              ${preview(t.colors)}
              <span class="title">${esc(t.name)}</span>
            </button>`).join('')}
        </div>
      </section>

      <section class="section">
        ${heading('Colors', 'eye', 'Farben')}
        <div class="color-fields">
          ${THEME_COLORS.map(c => `
            <label class="color-field">
              <input type="color" data-color="${c.key}">
              <span class="list-text">
                <span class="title">${esc(c.name)} <code data-hex="${c.key}"></code></span>
                <span class="support">${esc(c.help)}</span>
              </span>
            </label>`).join('')}
        </div>
        <p class="body-medium muted section-note" id="color-check" aria-live="polite"></p>
      </section>

      <section class="section">
        ${heading('Effects', 'nosignal', 'Effekte')}
        <div class="list">${THEME_FX.map(f => toggleRow('fx', f)).join('')}</div>
      </section>

      <section class="section">
        ${heading('Theme code', 'idcard', 'Code')}
        <p class="body-medium muted">Copy it to use this theme on another device, or paste a code and load it.</p>
        <textarea class="code" id="theme-code" rows="3" spellcheck="false" aria-label="Theme code"></textarea>
        <div class="actions">
          <button class="btn btn-tonal state" type="button" id="theme-copy">Copy</button>
          <button class="btn btn-filled state" type="button" id="theme-load">Load code</button>
          <button class="btn btn-tonal state" type="button" id="theme-reset">Reset to default</button>
        </div>
      </section>

      <section class="section">
        ${heading('Playback', 'radio', 'Wiedergabe')}
        <div class="list">${PLAYBACK_PREFS.map(f => toggleRow('pref', f)).join('')}</div>
        <div class="setting-grid">
          ${selectRow('quality', 'Default quality', QUALITY_CHOICES)}
          ${selectRow('audioLang', 'Audio language', AUDIO_CHOICES)}
          ${selectRow('subLang', 'Subtitle language', SUB_CHOICES)}
          ${selectRow('styledSubs', 'Anime subtitles (ASS)', STYLED_SUB_CHOICES)}
          ${selectRow('playerAccent', 'Player accent', PLAYER_ACCENTS)}
          ${selectRow('cueFont', 'Subtitle font', [['mono', 'Mono'], ['sans', 'Sans'], ['serif', 'Serif']])}
          ${selectRow('cueSize', 'Subtitle size', [['small', 'Small'], ['medium', 'Medium'], ['large', 'Large']])}
          ${selectRow('cueBg', 'Subtitle background', [['shadow', 'Shadow'], ['box', 'Box'], ['none', 'None']])}
          <label class="field-row">
            <span class="title">Subtitle color</span>
            <input type="color" data-pref-color="cueColor" aria-label="Subtitle color">
          </label>
        </div>
        <p class="body-medium muted section-note">Quality, audio, and subtitle picks in the player are remembered: for the whole show when it's an episode, and as the default when it's a movie.</p>
      </section>

      <section class="section">
        ${heading('Browsing and data', 'antenna', 'Anzeige')}
        <div class="list">
          ${toggleRow('tv-mode', { key: 'on', name: 'TV mode', help: 'For a TV and a remote: arrow keys always move, a strong focus outline, Backspace goes back, the mouse pointer hides, and links to other sites stay put' })}
          ${BROWSE_PREFS.map(f => toggleRow('pref', f)).join('')}
        </div>
        <div class="setting-grid">
          ${selectRow('homeGenres', 'Genre rows on home', [['0', 'Off'], ['3', '3 genres'], ['6', '6 genres']])}
        </div>
      </section>

      <section class="section">
        ${heading('Sign-in security', 'idcard', 'Zugang')}
        <div id="security-settings"></div>
      </section>

      <section class="section">
        ${heading('AniList', 'tape', 'Anime-Liste')}
        <div id="anilist-settings"></div>
      </section>

      <section class="section">
        ${heading('Requests', 'list', 'Anfragen')}
        <div id="seerr-settings"></div>
      </section>

      <section class="section">
        ${heading('Downloads', 'download', 'Empfang')}
        <div id="tr-settings"></div>
      </section>

      <section class="section">
        ${heading('Notifications', 'antenna', 'Meldungen')}
        <div id="notify-settings"></div>
      </section>

      <section class="section">
        ${heading('About', 'home', 'System')}
        <dl class="facts">
          <dt>wapa-box</dt><dd>${VERSION}</dd>
          <dt>Server</dt><dd>${info ? `${esc(info.ServerName)} · Jellyfin ${esc(info.Version)}` : 'Not available'}</dd>
          <dt>Signed in as</dt><dd>${esc(session.name)}</dd>
        </dl>
        <div id="update-status"></div>
      </section>

      <section class="section">
        ${heading('System log', 'nosignal', 'Protokoll')}
        <p class="body-medium muted section-note">Problems this browser ran into, newest first. Copy it into a bug report; sign-in tokens are left out.</p>
        <div id="error-log"></div>
      </section>
    </div>`;

  // Brings every control in line with the theme in effect.
  const sync = () => {
    const c = themeColors();
    view.querySelectorAll('[data-color]').forEach(i => {
      if (i.value !== c[i.dataset.color]) i.value = c[i.dataset.color];
    });
    view.querySelectorAll('[data-hex]').forEach(el => { el.textContent = c[el.dataset.hex]; });
    $('#color-check').textContent = colorCheck(c);
    view.querySelectorAll('[data-preset]').forEach(b => {
      const p = THEMES[b.dataset.preset].colors;
      b.setAttribute('aria-pressed', String(THEME_COLORS.every(({ key }) => p[key] === c[key])));
    });
    view.querySelectorAll('[data-fx]').forEach(b => {
      b.setAttribute('aria-pressed', String(root.dataset[b.dataset.fx] === 'on'));
    });
    view.querySelectorAll('[data-a11y]').forEach(b => {
      b.setAttribute('aria-pressed', String(root.dataset[b.dataset.a11y] === 'on'));
    });
    view.querySelector('[data-tv-mode]').setAttribute('aria-pressed', String(tvOn()));
    const p = prefs();
    view.querySelectorAll('[data-pref]').forEach(b => b.setAttribute('aria-pressed', String(!!p[b.dataset.pref])));
    view.querySelectorAll('[data-pref-select]').forEach(s => { s.value = String(p[s.dataset.prefSelect]); });
    view.querySelector('[data-pref-color]').value = p.cueColor;
    $('#theme-code').value = themeExport();
  };

  const update = change => {
    const t = themeLoad();
    change(t);
    themeSave(t);
    themeApply(t);
    sync();
  };

  view.querySelectorAll('[data-preset]').forEach(b => {
    b.onclick = () => update(t => { t.colors = { ...THEMES[b.dataset.preset].colors }; });
  });
  view.querySelectorAll('[data-color]').forEach(i => {
    i.oninput = () => update(t => { t.colors[i.dataset.color] = i.value; });
  });
  view.querySelectorAll('[data-fx]').forEach(b => {
    b.onclick = () => update(t => { t.fx[b.dataset.fx] = root.dataset[b.dataset.fx] !== 'on'; });
  });
  view.querySelector('[data-tv-mode]').onclick = () => {
    tvSave(!tvOn());
    tvApply(tvLoad());
    sync();
  };
  view.querySelectorAll('[data-a11y]').forEach(b => {
    b.onclick = () => {
      const a = a11yLoad();
      a[b.dataset.a11y] = !a[b.dataset.a11y];
      a11ySave(a);
      a11yApply(a);
      sync();
    };
  });
  view.querySelectorAll('[data-pref]').forEach(b => {
    b.onclick = () => {
      setPref(b.dataset.pref, !prefs()[b.dataset.pref]);
      sync();
    };
  });
  view.querySelectorAll('[data-pref-select]').forEach(s => {
    s.onchange = () => {
      const key = s.dataset.prefSelect;
      setPref(key, key === 'homeGenres' ? +s.value : s.value);
      sync();
    };
  });
  view.querySelector('[data-pref-color]').oninput = e => { setPref('cueColor', e.target.value); sync(); };

  $('#theme-copy').onclick = async () => {
    const code = $('#theme-code');
    try {
      await navigator.clipboard.writeText(code.value);
    } catch {
      // The Clipboard API needs HTTPS or localhost; plain LAN HTTP falls back to a selection copy.
      code.select();
      if (!document.execCommand('copy')) return snackbar('Select the code and copy it.');
    }
    snackbar('Theme code copied.');
  };
  $('#theme-load').onclick = () => {
    const t = themeParse($('#theme-code').value);
    if (!t) return snackbar('That theme code is not valid.');
    update(cur => { cur.colors = t.colors; cur.fx = t.fx; });
    snackbar('Theme loaded.');
  };
  $('#theme-reset').onclick = () => {
    update(t => { t.colors = {}; t.fx = {}; });
    snackbar('Theme reset to default.');
  };

  sync();
  renderSecuritySettings($('#security-settings'));
  renderAnilistSettings($('#anilist-settings'));
  renderSeerrSettings($('#seerr-settings'));
  renderTrSettings($('#tr-settings'));
  renderNotifySettings($('#notify-settings'));
  renderUpdates($('#update-status')).catch(() => {});
  sysState().then(r => { const a = $('#settings-admin'); if (a) a.hidden = r.status !== 200; });
  renderErrorLog($('#error-log'));
}
