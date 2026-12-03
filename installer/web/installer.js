// The USB installer's page (installer.py serves it): nine screens, usable by touch, a controller
// (remote.js: the D-pad moves, A chooses, B goes back a screen) or a keyboard, with wapa-box's own
// on-screen keyboard (osk.js) for typing. Each screen is its own address (#/wifi, #/disk, ...), so
// Back goes back a screen.

const SCREENS = ['welcome', 'wifi', 'disk', 'you', 'for', 'accounts', 'away', 'summary', 'install'];
const CHOICE_TEXT = {
  seerr: ['Requests', 'Ask for movies and shows that aren\'t there yet (Jellyseerr).'],
  transmission: ['Downloads', 'A Downloads page for torrents (Transmission), with wapa-box\'s sign-in.'],
  shoko: ['Anime', 'Better names and episode details for anime (Shoko).'],
  games: ['Games', 'Play old console games in the browser and on the TV, from your own game files.'],
  minecraft: ['Minecraft', 'A Minecraft server for your home, run from wapa-box.'],
};
const HOLD_MS = 3000;

const st = {
  info: null,                       // GET /api/state
  disk: '', confirmed: false,
  admin: '', hostname: 'wapa-box', tz: '',
  password: '', password2: '', second: false, osPassword: '', osPassword2: '',
  picks: ['seerr', 'transmission', 'shoko'],   // Games and Minecraft start off
  mcEula: false,
  anidbUser: '', anidbPassword: '', subsUser: '', subsPassword: '',
  vpnConf: '', vpnName: '', vpnFiles: null,   // Proton VPN's WireGuard file, from a USB stick or a file picked
  away: false, domain: '', name: '', token: '', email: '', cfOk: '',   // cfOk: the domain|token Cloudflare accepted
  tokenFile: null,   // { id, name, where, token }: the token came from this file on a USB stick (erased once accepted)
  restoring: false, backups: null, backup: '',   // moving from another wapa-box: its backups on the USB sticks, and the one picked
};
const pickedBackup = () => st.restoring ? (st.backups || []).find(b => b.id === st.backup) : null;
const $ = s => document.querySelector(s);
const screenNow = () => (location.hash.match(/^#\/(\w+)/) || [])[1] || 'welcome';

async function api(path, body) {
  const opts = body === undefined ? { cache: 'no-store' } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  const res = await fetch(path, opts).catch(() => null);
  if (!res) return { status: 0, data: { error: "The installer didn't answer." } };
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

async function refresh() {
  const r = await api('/api/state');
  if (r.status === 200) st.info = r.data;
  if (!st.disk && st.info?.disks?.length) st.disk = st.info.disks[0].path;
  if (!st.tz) {
    let guess = 'UTC';
    try { guess = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch {}
    st.tz = st.info?.zones?.includes(guess) ? guess : 'UTC';
  }
}

// How strong a password looks: 0 too short, 1 weak, 2 good, 3 strong.
function strength(pw) {
  const min = st.info?.minPassword || 12;
  if (pw.length < min) return 0;
  const kinds = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter(r => r.test(pw)).length;
  const score = (pw.length >= 16 ? 2 : 1) + (kinds >= 3 ? 1 : 0) - (new Set(pw).size < 6 ? 1 : 0);
  return Math.max(1, Math.min(3, score));
}
const STRENGTH = ['Too short', 'Weak', 'Good', 'Strong'];

function show(screen) {
  if (screenNow() !== screen) location.hash = `#/${screen}`;
  else draw();
}

function dots() {
  const at = SCREENS.indexOf(screenNow());
  $('#dots').innerHTML = SCREENS.map((s, i) => `<li class="${i < at ? 'done' : i === at ? 'now' : ''}" aria-current="${i === at ? 'step' : 'false'}"><span class="sr">${s}</span></li>`).join('');
}

function nav(back, next, nextText = 'Next', nextAttrs = '') {
  return `<div class="inst-nav">
    ${back ? `<button class="btn btn-tonal state" type="button" data-go="${back}">Back</button>` : '<span></span>'}
    ${next ? `<button class="btn btn-filled state" type="button" data-next="${next}" ${nextAttrs}>${nextText}</button>` : ''}
  </div>`;
}

// ---------- Screens ----------

const draw_ = {
  welcome() {
    return `
      <h1 class="inst-title">Let's set up wapa-box</h1>
      <p class="inst-lead">This puts wapa-box on this computer: your own place for movies, shows and anime, on your TV and every
      phone and computer at home. It takes a few questions and then about half an hour on its own.</p>
      <p class="inst-warn"><span class="material-symbols-sharp" aria-hidden="true">warning</span>
      It replaces everything on this computer's disk, Windows included. Keep anything you need somewhere else first.</p>
      ${nav('', 'wifi', 'Start')}`;
  },

  wifi() {
    const w = st.info?.wifi || {};
    const online = st.info?.online;
    const nets = w.networks || [];
    const now = w.current?.ssid;
    return `
      <h1 class="inst-title">Internet</h1>
      <p class="inst-lead">${online ? (w.wired ? 'Connected with a cable. ' : now ? `Connected to <b>${esc(now)}</b>. ` : 'Connected. ') + 'wapa-box downloads what it needs from here.'
        : 'wapa-box downloads what it needs while it installs, so it needs the internet. Pick your Wi-Fi.'}</p>
      ${w.device ? `
      <div class="inst-list" role="list">
        ${nets.map(n => `
          <button class="inst-row state" type="button" role="listitem" data-ssid="${esc(n.ssid)}" data-secure="${n.secure ? 1 : 0}" ${n.inUse ? 'aria-current="true"' : ''}>
            <span class="material-symbols-sharp" aria-hidden="true">${n.signal >= 70 ? 'signal_wifi_4_bar' : n.signal >= 45 ? 'network_wifi_3_bar' : 'network_wifi_2_bar'}</span>
            <span class="inst-row-name">${esc(n.ssid)}</span>
            <span class="inst-row-meta">${n.inUse ? 'Connected' : n.secure ? '<span class="material-symbols-sharp" aria-label="needs a password">lock</span>' : 'open'}</span>
          </button>`).join('') || '<p class="body-medium muted">No networks found yet.</p>'}
      </div>
      <button class="btn btn-tonal btn-small state" type="button" id="wifi-scan">Look again</button>`
      : (online ? '' : '<p class="inst-warn">This computer has no Wi-Fi adapter that works here. Plug in a network cable.</p>')}
      ${nav('welcome', 'disk', 'Next', online ? '' : 'disabled')}`;
  },

  disk() {
    const ds = st.info?.disks || [];
    if (!ds.length) return `<h1 class="inst-title">No disk found</h1><p class="inst-lead">There's no disk big enough (16 GB or more) to install on.</p>${nav('wifi', '')}`;
    const d = ds.find(x => x.path === st.disk) || ds[0];
    return `
      <h1 class="inst-title">Where to install</h1>
      <div class="inst-list" role="radiogroup" aria-label="Disk">
        ${ds.map(x => `
          <button class="inst-row state" type="button" role="radio" aria-checked="${x.path === d.path}" data-disk="${esc(x.path)}">
            <span class="material-symbols-sharp" aria-hidden="true">${x.path === d.path ? 'radio_button_checked' : 'radio_button_unchecked'}</span>
            <span class="inst-row-name">${esc(x.model)} <span class="muted">· ${esc(x.size)}</span></span>
            <span class="inst-row-meta">${esc(x.parts)}</span>
          </button>`).join('')}
      </div>
      <p class="inst-warn"><span class="material-symbols-sharp" aria-hidden="true">delete_forever</span>
        Everything on <b>${esc(d.model)} (${esc(d.size)})</b> is erased${/windows/i.test(d.parts) ? ', <b>including Windows</b>' : ''}. This can't be undone.</p>
      <div class="inst-confirm">
        <button class="btn btn-tonal state inst-hold" type="button" id="hold" style="--held: ${st.confirmed ? 1 : 0}">
          <span>${st.confirmed ? 'Confirmed: erase it' : 'Hold to erase (3 seconds)'}</span></button>
        <label class="field inst-type"><span>or type <b>erase</b></span>
          <input id="erase" type="text" autocomplete="off" autocapitalize="none" spellcheck="false" value="${st.confirmed ? 'erase' : ''}"></label>
      </div>
      ${nav('wifi', 'you', 'Next', st.confirmed ? '' : 'disabled')}`;
  },

  you() {
    const zones = st.info?.zones || ['UTC'];
    const s = strength(st.password);
    const b = pickedBackup();
    const radio = (on, attr, name, meta) => `
          <button class="inst-row state" type="button" role="radio" aria-checked="${on}" ${attr}>
            <span class="material-symbols-sharp" aria-hidden="true">${on ? 'radio_button_checked' : 'radio_button_unchecked'}</span>
            <span class="inst-row-name">${name}</span><span class="inst-row-meta">${meta}</span></button>`;
    return `
      <h1 class="inst-title">You</h1>
      <div class="inst-list" role="radiogroup" aria-label="New or moving">
        ${radio(!st.restoring, 'data-from="new"', 'A new wapa-box', 'Start fresh')}
        ${radio(st.restoring, 'data-from="backup"', 'Moving from another wapa-box', 'Bring back its accounts, watch history and settings from a backup')}
      </div>
      ${st.restoring ? `
      <details class="inst-help-box"><summary>How to get the backup</summary>
        <ol class="inst-steps">
          <li>On the old wapa-box: <b>Server tools</b> → <b>Backups</b> → <b>Back up now</b>, then download it: a <b>wapa-box-settings-….tar.zst</b> file.</li>
          <li>Copy it onto any USB stick, plug the stick into this computer, and press <b>Look on USB sticks</b>.</li>
          <li>Movies and shows aren't in the backup: copy them over afterwards, or plug their drive in.</li>
        </ol></details>
      <div class="inst-list" role="radiogroup" aria-label="Backup">
        ${(st.backups || []).map(x => radio(x.id === st.backup, `data-backup="${esc(x.id)}"`, esc(x.date), `${esc(x.name)} · ${esc(x.where)}`)).join('')}
      </div>
      <div class="inst-nav" style="justify-content:flex-start">
        <button class="btn btn-tonal btn-small state" type="button" id="backup-look">Look on USB sticks</button>
      </div>` : ''}
      <form class="inst-form" id="you" autocomplete="off" onsubmit="return false">
        ${st.restoring ? (b ? `
        <h2 class="inst-sub-title">Which account is yours?</h2>
        <div class="inst-list" role="radiogroup" aria-label="Your account">
          ${b.admins.map(a => radio(a === st.admin, `data-admin="${esc(a)}"`, esc(a), 'An admin on the old box')).join('')}
        </div>` : '') : `
        <label class="field"><span>Your name, for signing in (lowercase, like sam)</span>
          <input name="admin" type="text" value="${esc(st.admin)}" maxlength="32" autocapitalize="none" spellcheck="false" required></label>`}
        <label class="field"><span>The server's name on your network</span>
          <input name="hostname" type="text" value="${esc(st.hostname)}" maxlength="63" autocapitalize="none" spellcheck="false" required></label>
        <label class="field"><span>Time zone</span>
          <select name="tz" class="select">${zones.map(z => `<option${z === st.tz ? ' selected' : ''}>${esc(z)}</option>`).join('')}</select></label>
        ${st.restoring ? `
        <label class="field"><span>${st.admin ? `${esc(st.admin)}'s` : 'Your'} password on the old box</span>
          <input name="password" type="password" value="${esc(st.password)}" maxlength="128" required></label>
        <p class="body-medium muted">The same password as before, for wapa-box, Jellyfin, Jellyseerr, Shoko and the Downloads page.</p>` : `
        <label class="field"><span>One strong password, for everything (at least ${st.info?.minPassword || 12} characters)</span>
          <input name="password" type="password" value="${esc(st.password)}" maxlength="128" required></label>
        <div class="inst-meter" data-level="${s}"><span></span><span></span><span></span><b>${STRENGTH[s]}</b></div>
        <label class="field"><span>The same password again</span>
          <input name="password2" type="password" value="${esc(st.password2)}" maxlength="128" required></label>
        <p class="body-medium muted">It's the one password for wapa-box, Jellyfin, Jellyseerr, Shoko and the Downloads page, so write it down somewhere safe.</p>`}
        <label class="inst-check"><input type="checkbox" name="second"${st.second ? ' checked' : ''}> Use a second password for the server's own Linux login</label>
        ${st.second ? `
        <label class="field"><span>Second password: the Linux login and sudo</span>
          <input name="osPassword" type="password" value="${esc(st.osPassword)}" maxlength="128"></label>
        <label class="field"><span>The second password again</span>
          <input name="osPassword2" type="password" value="${esc(st.osPassword2)}" maxlength="128"></label>` : ''}
      </form>
      ${nav('disk', 'for')}`;
  },

  for() {
    return `
      <h1 class="inst-title">What it's for</h1>
      <p class="inst-lead">Movies, shows and the TV screen are always there. Switch on what you want; the rest stays out of the way.</p>
      <div class="inst-list">
        ${(st.info?.choices || Object.keys(CHOICE_TEXT)).map(k => `
          <button class="inst-row state" type="button" role="switch" aria-checked="${st.picks.includes(k)}" data-pick="${k}">
            <span class="material-symbols-sharp" aria-hidden="true">${st.picks.includes(k) ? 'toggle_on' : 'toggle_off'}</span>
            <span class="inst-row-name">${CHOICE_TEXT[k][0]}</span>
            <span class="inst-row-meta">${CHOICE_TEXT[k][1]}</span>
          </button>`).join('')}
      </div>
      ${st.picks.includes('minecraft') ? `
      <label class="inst-check"><input type="checkbox" name="mcEula"${st.mcEula ? ' checked' : ''}>
        I accept Mojang's Minecraft EULA (minecraft.net/eula), which Minecraft servers need.</label>` : ''}
      ${nav('you', 'accounts')}`;
  },

  accounts() {
    const anime = st.picks.includes('shoko'), dl = st.picks.includes('transmission');
    const files = st.vpnFiles || [];
    return `
      <h1 class="inst-title">Accounts for the extras</h1>
      <p class="inst-lead">All of these are free to skip: leave a box empty and that part just isn't used.
        Make the accounts on your phone or a computer, then type them here.</p>
      <form class="inst-form" id="accounts" autocomplete="off" onsubmit="return false">
        ${anime ? `
        <h2 class="inst-sub-title">AniDB, for Anime</h2>
        <p class="body-medium muted">Gives Shoko the names, episodes and pictures of your anime. A free account from <b>anidb.net</b> → Sign up.</p>
        <label class="field"><span>AniDB username</span>
          <input name="anidbUser" type="text" value="${esc(st.anidbUser)}" maxlength="64" autocapitalize="none" spellcheck="false"></label>
        <label class="field"><span>AniDB password</span>
          <input name="anidbPassword" type="password" value="${esc(st.anidbPassword)}" maxlength="128"></label>` : ''}
        <h2 class="inst-sub-title">Subtitles</h2>
        <p class="body-medium muted">Finds subtitles for movies and shows. A free account from <b>opensubtitles.com</b> → Sign up.</p>
        <label class="field"><span>OpenSubtitles.com username</span>
          <input name="subsUser" type="text" value="${esc(st.subsUser)}" maxlength="64" autocapitalize="none" spellcheck="false"></label>
        <label class="field"><span>OpenSubtitles.com password</span>
          <input name="subsPassword" type="password" value="${esc(st.subsPassword)}" maxlength="128"></label>
        ${dl ? `
        <h2 class="inst-sub-title">A VPN for downloads</h2>
        <p class="body-medium muted">Downloads can go through Proton VPN (a paid Proton plan), so your internet provider doesn't see them.</p>
        <details class="inst-help-box"><summary>How to get Proton's file</summary>
          <ol class="inst-steps">
            <li>On a computer, sign in at <b>account.protonvpn.com</b> → <b>Downloads</b> → <b>WireGuard configuration</b>.</li>
            <li>Platform: <b>Router</b>. Pick a server marked <b>P2P</b>, then <b>Create</b> and <b>Download</b>: a small <b>.conf</b> file.</li>
            <li>Copy it onto any USB stick, plug the stick into this computer, and press <b>Look on USB sticks</b>.</li>
          </ol></details>
        <div class="inst-list" role="radiogroup" aria-label="VPN file">
          <button class="inst-row state" type="button" role="radio" aria-checked="${!st.vpnConf}" data-vpn="">
            <span class="material-symbols-sharp" aria-hidden="true">${!st.vpnConf ? 'radio_button_checked' : 'radio_button_unchecked'}</span>
            <span class="inst-row-name">No VPN</span><span class="inst-row-meta">Downloads go straight out</span></button>
          ${files.map((f, i) => `
          <button class="inst-row state" type="button" role="radio" aria-checked="${st.vpnName === f.name}" data-vpn="${i}">
            <span class="material-symbols-sharp" aria-hidden="true">${st.vpnName === f.name ? 'radio_button_checked' : 'radio_button_unchecked'}</span>
            <span class="inst-row-name">${esc(f.name)}</span><span class="inst-row-meta">${esc(f.where)}</span></button>`).join('')}
          ${st.vpnConf && !files.some(f => f.name === st.vpnName) ? `
          <button class="inst-row state" type="button" role="radio" aria-checked="true" data-vpn="keep">
            <span class="material-symbols-sharp" aria-hidden="true">radio_button_checked</span>
            <span class="inst-row-name">${esc(st.vpnName)}</span><span class="inst-row-meta">picked</span></button>` : ''}
        </div>
        <div class="inst-nav" style="justify-content:flex-start">
          <button class="btn btn-tonal btn-small state" type="button" id="vpn-look">Look on USB sticks</button>
          <label class="btn btn-text btn-small state">Pick a file<input type="file" id="vpn-file" accept=".conf" hidden></label>
        </div>` : ''}
      </form>
      ${nav('for', 'away')}`;
  },

  away() {
    const ok = st.cfOk && st.cfOk === `${st.domain}|${st.token}`;
    return `
      <h1 class="inst-title">Away from home</h1>
      <p class="inst-lead">At home, wapa-box opens on every phone, computer and TV right away. To use it anywhere else too,
        it needs a web address of its own.</p>
      <div class="inst-list" role="radiogroup" aria-label="Away from home">
        <button class="inst-row state" type="button" role="radio" aria-checked="${!st.away}" data-away="0">
          <span class="material-symbols-sharp" aria-hidden="true">${!st.away ? 'radio_button_checked' : 'radio_button_unchecked'}</span>
          <span class="inst-row-name">Only at home</span><span class="inst-row-meta">Nothing more to set up</span></button>
        <button class="inst-row state" type="button" role="radio" aria-checked="${st.away}" data-away="1">
          <span class="material-symbols-sharp" aria-hidden="true">${st.away ? 'radio_button_checked' : 'radio_button_unchecked'}</span>
          <span class="inst-row-name">At home and away</span><span class="inst-row-meta">A domain (about $10 a year) on Cloudflare (free)</span></button>
      </div>
      ${st.away ? `
      <details class="inst-help-box" open><summary>What to do first, on your phone or a computer</summary>
        <ol class="inst-steps">
          <li>Go to <b>dash.cloudflare.com</b> and make a free account.</li>
          <li>Get a domain (your own web address, like <i>smithfamily.net</i>): <b>Domain Registration</b> → <b>Register Domains</b>.
            Have one somewhere else already? Use <b>Add a domain</b> instead and follow Cloudflare's steps.</li>
          <li>Make a token, the key that lets wapa-box set up its address and its padlock (HTTPS):
            <b>dash.cloudflare.com/profile/api-tokens</b> → <b>Create Token</b> → <b>Edit zone DNS</b> → <b>Use template</b> →
            Zone Resources: <b>Include · Specific zone · your domain</b> → <b>Continue to summary</b> → <b>Create Token</b>.</li>
          <li>Cloudflare shows the token once. Either type it below, or the easy way: on the computer, paste it into a new text
            file (Notepad: paste, then save as <b>cloudflare.txt</b>) on any USB stick, plug the stick in here and press
            <b>Look on USB sticks</b>. Once Cloudflare accepts the token, the file is deleted from the stick.</li>
        </ol></details>
      <form class="inst-form" id="away" autocomplete="off" onsubmit="return false">
        <label class="field"><span>Your domain (like smithfamily.net)</span>
          <input name="domain" type="text" value="${esc(st.domain)}" maxlength="253" autocapitalize="none" spellcheck="false"></label>
        <label class="field"><span>wapa-box's address</span>
          <input name="name" type="text" value="${esc(st.name)}" maxlength="253" autocapitalize="none" spellcheck="false" placeholder="wapa.your-domain"></label>
        <label class="field"><span>Cloudflare token</span>
          <input name="token" type="text" value="${esc(st.token)}" maxlength="100" autocapitalize="none" spellcheck="false" autocomplete="off"></label>
        <div class="inst-nav" style="justify-content:flex-start; align-items:center">
          <button class="btn btn-tonal btn-small state" type="button" id="token-look">Look on USB sticks</button>
          <span class="body-medium muted">${st.tokenFile ? `From <b>${esc(st.tokenFile.name)}</b> on the ${esc(st.tokenFile.where)}: deleted from it once Cloudflare accepts the token.` : 'A text file with the token in it.'}</span>
        </div>
        <label class="field"><span>Email for notices about the padlock certificate (optional)</span>
          <input name="email" type="email" value="${esc(st.email)}" maxlength="254" autocapitalize="none" spellcheck="false"></label>
        <div class="inst-nav" style="justify-content:flex-start; align-items:center">
          <button class="btn btn-tonal state" type="button" id="cf-check">Check with Cloudflare</button>
          <span class="inst-ok" id="cf-ok">${ok ? '✓ Cloudflare accepted it' : ''}</span>
        </div>
        <p class="body-medium muted">One more step comes after the setup, on your router (forwarding two ports to wapa-box).
          The last screen explains it with this computer's own address.</p>
      </form>` : ''}
      ${nav('accounts', 'summary')}`;
  },

  summary() {
    const d = (st.info?.disks || []).find(x => x.path === st.disk);
    const rows = [
      ['Disk (erased)', d ? `${d.model} · ${d.size}` : st.disk],
      ['Internet', st.info?.wifi?.wired ? 'Cable' : st.info?.wifi?.current?.ssid || 'Connected'],
      ...(pickedBackup() ? [['Bringing back', `The backup from ${pickedBackup().date}`]] : []),
      ['You', st.admin], ['Server', st.hostname], ['Time zone', st.tz],
      ['Password', st.second ? 'One for wapa-box, a second for the Linux login' : 'One for everything'],
      ['Also', st.picks.map(p => CHOICE_TEXT[p][0]).join(', ') || 'Nothing else'],
      ...(st.picks.includes('shoko') ? [['AniDB', st.anidbUser || 'Skipped']] : []),
      ['Subtitles', st.subsUser || 'Skipped'],
      ...(st.picks.includes('transmission') ? [['VPN', st.vpnConf ? `Proton VPN (${st.vpnName})` : 'None']] : []),
      ['Away from home', st.away ? `https://${st.name}` : 'Only at home'],
    ];
    return `
      <h1 class="inst-title">Ready</h1>
      <dl class="inst-summary">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
      <p class="inst-lead">When you press Install, the disk is erased and wapa-box goes on. Keep the computer plugged in.</p>
      ${nav('away', 'install', 'Install')}`;
  },

  install() {
    return `
      <h1 class="inst-title" id="inst-head">Installing</h1>
      <div class="inst-progress"><div class="inst-bar"><div id="bar"></div></div><p id="step" class="inst-lead">Starting…</p></div>
      <div id="inst-end"></div>`;
  },
};

function draw() {
  const s = screenNow();
  if (!draw_[s]) { show('welcome'); return; }
  // Nothing before the install is skipped: an address typed by hand goes back to the start.
  if (s === 'install' && !installing) { show('summary'); return; }
  $('#screen').innerHTML = `<section class="inst-screen enter" data-screen="${s}">${draw_[s]()}</section>`;
  dots();
  const first = $('#screen [data-next]:not([disabled])') || $('#screen .inst-row[aria-current], #screen .inst-row[aria-checked="true"], #screen .inst-row, #screen input, #screen button');
  first?.focus?.();
  if (first?.matches?.('input')) first.dataset.remote = 'parked';
  if (s === 'install') poll();
}

// ---------- Checks before moving on ----------

function readYou() {
  const f = $('#you');
  if (!f) return;
  for (const k of ['admin', 'hostname', 'tz', 'password', 'password2', 'osPassword', 'osPassword2']) if (f[k]) st[k] = f[k].value;
  st.second = f.second.checked;
}
function youProblem() {
  const b = pickedBackup();
  if (st.restoring && !b) return 'Pick the backup to bring back (Look on USB sticks), or choose A new wapa-box.';
  if (b && !b.admins.includes(st.admin)) return 'Pick which account is yours.';
  if (!b && !/^[a-z_][a-z0-9_-]{0,31}$/.test(st.admin)) return 'Your name: lowercase letters and digits, starting with a letter (like sam).';
  if (!/^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(st.hostname)) return "The server's name: letters, digits and dashes (like wapa-box).";
  const min = st.info?.minPassword || 12;
  if (b && !st.password) return `Type ${st.admin}'s password on the old box.`;
  if (!b && st.password.length < min) return `The password needs at least ${min} characters.`;
  if (!b && st.password !== st.password2) return "The two passwords aren't the same.";
  if (st.second) {
    if (st.osPassword.length < min) return `The second password needs at least ${min} characters too.`;
    if (st.osPassword !== st.osPassword2) return "The second password and its repeat aren't the same.";
  }
  return '';
}

function readForm(id, keys) {
  const f = $(`#${id}`);
  if (!f) return;
  for (const k of keys) if (f[k]) st[k] = f[k].value.trim();
}
const readAccounts = () => readForm('accounts', ['anidbUser', 'anidbPassword', 'subsUser', 'subsPassword']);
function readAway() {
  const before = st.domain;
  readForm('away', ['domain', 'name', 'token', 'email']);
  if (st.tokenFile && st.token !== st.tokenFile.token) st.tokenFile = null;   // typed over: not that file's token any more
  st.domain = st.domain.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
  st.name = st.name.toLowerCase();
  // The address follows the domain until it's changed by hand.
  if (st.domain && (!st.name || st.name === `wapa.${before}`)) st.name = `wapa.${st.domain}`;
}
function accountsProblem() {
  if (st.anidbUser && !st.anidbPassword) return 'Type the AniDB password too, or leave its username empty.';
  if (st.subsUser && !st.subsPassword) return 'Type the OpenSubtitles password too, or leave its username empty.';
  return '';
}

let installing = false;
async function next(to) {
  const s = screenNow();
  if (s === 'you') {
    readYou();
    const p = youProblem();
    if (p) { snackbar(p); return; }
    // The old password, checked against the backup now rather than at the end.
    if (pickedBackup()) {
      const r = await api('/api/backupcheck', { id: st.backup, admin: st.admin, password: st.password });
      if (r.status !== 200) { snackbar(r.data.error || "That password couldn't be checked."); return; }
    }
  }
  if (s === 'accounts') {
    readAccounts();
    const p = accountsProblem();
    if (p) { snackbar(p); return; }
  }
  if (s === 'away' && to !== 'accounts' && st.away) {
    readAway();
    if (st.cfOk !== `${st.domain}|${st.token}`) { snackbar('Press Check with Cloudflare first (or pick Only at home).'); return; }
  }
  if (s === 'for' && st.picks.includes('minecraft') && !st.mcEula) {
    snackbar("Minecraft needs Mojang's EULA accepted. Tick the box, or switch Minecraft off.");
    return;
  }
  if (to === 'install') {
    const r = await api('/api/install', {
      disk: st.disk, confirm: st.confirmed ? 'erase' : '', admin: st.admin, hostname: st.hostname, tz: st.tz,
      password: st.password, osPassword: st.second ? st.osPassword : '', picks: st.picks, mcEula: st.mcEula,
      anidbUser: st.anidbUser, anidbPassword: st.anidbPassword, subsUser: st.subsUser, subsPassword: st.subsPassword,
      vpnConf: st.picks.includes('transmission') ? st.vpnConf : '',
      restore: pickedBackup() ? st.backup : '',
      outside: st.away ? { domain: st.domain, name: st.name, token: st.token, email: st.email } : null,
    });
    if (r.status !== 200) { snackbar(r.data.error || "That didn't work."); return; }
    installing = true;
    // Not kept in the page.
    st.password = st.password2 = st.osPassword = st.osPassword2 = st.anidbPassword = st.subsPassword = st.token = st.vpnConf = '';
  }
  show(to);
}

// ---------- Install progress ----------

let pollTimer = 0;
async function poll() {
  clearTimeout(pollTimer);
  const r = await api('/api/progress');
  const j = r.data || {};
  const bar = $('#bar');
  if (!bar) return;
  bar.style.width = `${Math.round(((j.done ? j.total : Math.max(0, (j.step || 1) - 1)) / (j.total || 6)) * 100)}%`;
  $('#step').textContent = j.done ? 'Done.' : j.title ? `${j.step} of ${j.total}: ${j.title}` : 'Starting…';
  if (j.done) {
    $('#inst-head').textContent = 'wapa-box is installed';
    $('#inst-end').innerHTML = `
      <p class="inst-lead">Take out the USB stick, then restart. wapa-box sets itself up on the first start
      (about twenty minutes; keep it connected to the internet), then shows its sign-in on the screen.</p>
      <div class="inst-nav"><span></span><button class="btn btn-filled state" type="button" id="reboot">Restart</button></div>`;
    $('#reboot').focus();
    return;
  }
  if (j.error) {
    $('#inst-head').textContent = 'The install stopped';
    $('#inst-end').innerHTML = `<p class="inst-warn">${esc(j.error)}</p>${(j.tail || []).length ? `<pre class="inst-log">${esc(j.tail.join('\n'))}</pre>` : ''}
      <p class="inst-lead">Restart from the USB stick to try again.</p>`;
    return;
  }
  pollTimer = setTimeout(poll, 1000);
}

// ---------- Hold to erase: a finger, the mouse, Enter or the controller's A, for 3 seconds ----------

let holdStart = 0, holdFrame = 0;
function holdTick() {
  const b = $('#hold');
  if (!b || !holdStart) return;
  const pad = [...(navigator.getGamepads?.() || [])].some(p => p?.buttons?.[0]?.pressed);
  if (holdStart < 0 && pad) holdStart = performance.now();   // the controller: from when A goes down
  const held = holdStart > 0 ? (performance.now() - holdStart) / HOLD_MS : 0;
  b.style.setProperty('--held', Math.min(1, held));
  if (held >= 1) { holdStart = 0; confirmErase(); return; }
  if (holdStart > 0 && holdSource === 'pad' && !pad) { holdEnd(); return; }
  holdFrame = requestAnimationFrame(holdTick);
}
let holdSource = '';
function holdBegin(source) {
  if (st.confirmed || holdStart) return;
  holdSource = source;
  holdStart = source === 'pad' ? -1 : performance.now();
  holdFrame = requestAnimationFrame(holdTick);
}
function holdEnd() {
  if (!holdStart) return;
  holdStart = 0;
  cancelAnimationFrame(holdFrame);
  $('#hold')?.style.setProperty('--held', 0);
}
function confirmErase() {
  st.confirmed = true;
  snackbar('Confirmed.');
  draw();
}

// ---------- Events ----------

document.addEventListener('click', async e => {
  const b = e.target.closest('button');
  if (!b || b.disabled) return;
  if (b.dataset.go) { readYou(); readAccounts(); readAway(); show(b.dataset.go); return; }
  if (b.dataset.next) { next(b.dataset.next); return; }
  if (b.dataset.disk) { if (st.disk !== b.dataset.disk) { st.disk = b.dataset.disk; st.confirmed = false; } draw(); $(`[data-disk="${CSS.escape(st.disk)}"]`)?.focus(); return; }
  if (b.dataset.pick) {
    const k = b.dataset.pick;
    st.picks = st.picks.includes(k) ? st.picks.filter(p => p !== k) : [...st.picks, k];
    draw();
    $(`[data-pick="${k}"]`)?.focus();
    return;
  }
  if (b.dataset.away !== undefined) { readAway(); st.away = b.dataset.away === '1'; draw(); $(`[data-away="${b.dataset.away}"]`)?.focus(); return; }
  if (b.dataset.vpn !== undefined) {
    readAccounts();
    const f = (st.vpnFiles || [])[+b.dataset.vpn];
    if (b.dataset.vpn === '') { st.vpnConf = st.vpnName = ''; } else if (f) { st.vpnConf = f.text; st.vpnName = f.name; }
    draw();
    $(`[data-vpn="${CSS.escape(b.dataset.vpn)}"]`)?.focus();
    return;
  }
  if (b.dataset.from !== undefined) {
    readYou();
    st.restoring = b.dataset.from === 'backup';
    if (!st.restoring) st.backup = '';
    st.admin = st.password = st.password2 = '';
    draw();
    $(`[data-from="${b.dataset.from}"]`)?.focus();
    return;
  }
  if (b.dataset.backup !== undefined) {
    readYou();
    st.backup = b.dataset.backup;
    const x = pickedBackup();
    st.admin = x && x.admins.length === 1 ? x.admins[0] : '';
    draw();
    $(`[data-backup="${CSS.escape(b.dataset.backup)}"]`)?.focus();
    return;
  }
  if (b.dataset.admin !== undefined) {
    readYou();
    st.admin = b.dataset.admin;
    draw();
    $(`[data-admin="${CSS.escape(b.dataset.admin)}"]`)?.focus();
    return;
  }
  if (b.id === 'backup-look') {
    readYou();
    b.disabled = true;
    const r = await api('/api/backupfiles', {});
    st.backups = r.data.files || [];
    if (r.status !== 200) snackbar(r.data.error || "Couldn't look on the USB sticks.");
    else if (!st.backups.length) snackbar('No wapa-box backup (wapa-box-settings-….tar.zst) on the USB sticks. Is the stick plugged in?');
    else snackbar(st.backups.length === 1 ? 'Found a backup.' : `Found ${st.backups.length} backups: pick one.`);
    if (!st.backups.some(x => x.id === st.backup)) { st.backup = st.backups.length === 1 ? st.backups[0].id : ''; st.admin = ''; }
    const x = pickedBackup();
    if (x && x.admins.length === 1) st.admin = x.admins[0];
    draw();
    $('#backup-look')?.focus();
    return;
  }
  if (b.id === 'vpn-look') {
    readAccounts();
    b.disabled = true;
    const r = await api('/api/vpnfiles', {});
    st.vpnFiles = r.data.files || [];
    if (r.status !== 200) snackbar(r.data.error || "Couldn't look on the USB sticks.");
    else if (!st.vpnFiles.length) snackbar('No .conf file from Proton on the USB sticks. Is the stick plugged in?');
    else if (st.vpnFiles.length === 1) { st.vpnConf = st.vpnFiles[0].text; st.vpnName = st.vpnFiles[0].name; snackbar(`Found ${st.vpnName}.`); }
    draw();
    return;
  }
  if (b.id === 'token-look') {
    readAway();
    b.disabled = true;
    const r = await api('/api/tokenfiles', {});
    b.disabled = false;
    const files = r.data.files || [];
    if (r.status !== 200) { snackbar(r.data.error || "Couldn't look on the USB sticks."); return; }
    if (!files.length) { snackbar('No text file with a Cloudflare token on the USB sticks. Is the stick plugged in?'); return; }
    st.tokenFile = files[0];
    st.token = files[0].token;
    draw();
    $('#cf-check')?.focus();
    snackbar(files.length > 1 ? `Found ${files.length} token files; using ${files[0].name}.` : `Found the token in ${files[0].name}. Now press Check with Cloudflare.`);
    return;
  }
  if (b.id === 'cf-check') {
    readAway();
    if (!st.domain || !st.token) { snackbar('Type your domain and the token first.'); return; }
    b.disabled = true;
    $('#cf-ok').textContent = 'Asking Cloudflare…';
    const r = await api('/api/cloudflare', { domain: st.domain, token: st.token, file: st.tokenFile?.id || '' });
    b.disabled = false;
    if (r.status === 200) {
      const from = st.tokenFile;
      st.cfOk = `${st.domain}|${st.token}`;
      st.tokenFile = null;
      draw();
      $('[data-next]')?.focus();
      snackbar(!from ? 'Cloudflare accepted it.' : r.data.erased ? `Cloudflare accepted it, and ${from.name} is deleted from the USB stick.`
        : `Cloudflare accepted it, but ${from.name} couldn't be deleted from the USB stick: delete it yourself.`);
    }
    else { st.cfOk = ''; $('#cf-ok').textContent = ''; snackbar(r.data.error || "Cloudflare didn't accept it."); }
    return;
  }
  if (b.id === 'wifi-scan') { b.disabled = true; await api('/api/wifi/scan', {}); await refresh(); draw(); return; }
  if (b.dataset.ssid !== undefined) { joinWifi(b.dataset.ssid, b.dataset.secure === '1', b.getAttribute('aria-current') === 'true'); return; }
  if (b.id === 'reboot') { b.disabled = true; await api('/api/reboot', {}); $('#inst-end').innerHTML = '<p class="inst-lead">Restarting…</p>'; }
});

// The hold button: a press held (pointer), Enter held (keyboard), or A held (the pad, which
// remote.js turns into one Enter on the way down).
document.addEventListener('pointerdown', e => { if (e.target.closest('#hold')) holdBegin('pointer'); });
document.addEventListener('pointerup', holdEnd);
document.addEventListener('pointercancel', holdEnd);
document.addEventListener('keydown', e => {
  if (e.key !== 'Enter' || document.activeElement?.id !== 'hold') return;
  e.preventDefault();
  e.stopPropagation();
  holdBegin(e.isTrusted ? 'key' : 'pad');
}, true);
document.addEventListener('keyup', e => { if (e.key === 'Enter') holdEnd(); });

document.addEventListener('input', e => {
  if (e.target.id === 'erase') {
    if (e.target.value.trim().toLowerCase() === 'erase' && !st.confirmed) confirmErase();
    return;
  }
  if (e.target.closest('#away') && e.target.name === 'domain') {
    readAway();
    const n = $('#away [name="name"]');
    if (n && n.value !== st.name) n.value = st.name;
  }
  if (e.target.closest('#you')) {
    readYou();
    const m = $('.inst-meter');
    if (m && e.target.name === 'password') {
      const s = strength(st.password);
      m.dataset.level = s;
      m.querySelector('b').textContent = STRENGTH[s];
    }
  }
});
document.addEventListener('change', async e => {
  if (e.target.id === 'vpn-file' && e.target.files?.[0]) {
    readAccounts();
    const f = e.target.files[0];
    if (f.size > 16384) { snackbar("That file is too big: Proton's .conf file is small."); return; }
    st.vpnConf = await f.text();
    st.vpnName = f.name;
    draw();
    return;
  }
  if (e.target.name === 'second') { readYou(); draw(); $('[name="second"]')?.focus(); }
  if (e.target.name === 'tz') st.tz = e.target.value;
  if (e.target.name === 'mcEula') st.mcEula = e.target.checked;
});

function joinWifi(ssid, secure, inUse) {
  if (inUse) return;
  const d = document.createElement('dialog');
  d.className = 'request-dialog';
  d.innerHTML = `
    <form method="dialog" class="request-panel">
      <h2 class="headline-small">Join ${esc(ssid)}</h2>
      ${secure ? '<label class="field"><span>Wi-Fi password</span><input name="pw" type="password" minlength="8" maxlength="63" autocomplete="off" autocapitalize="none" spellcheck="false"></label>' : '<p class="body-medium">An open network: no password.</p>'}
      <div class="actions">
        <button class="btn btn-filled state" type="submit" value="ok">Join</button>
        <button class="btn btn-tonal state" value="close" formnovalidate>Cancel</button>
      </div>
    </form>`;
  document.body.append(d);
  d.addEventListener('close', () => d.remove());
  d.showModal();
  const f = d.querySelector('form');
  const box = f.pw;
  if (box) startTyping(box);
  f.addEventListener('submit', async ev => {
    if (ev.submitter && ev.submitter.value !== 'ok') return;   // none: Enter, or the on-screen keyboard's Done
    ev.preventDefault();
    const pw = box ? box.value : '';
    if (secure && (pw.length < 8 || pw.length > 63)) { snackbar('A Wi-Fi password is 8 to 63 characters.'); return; }
    f.querySelector('[value="ok"]').disabled = true;
    snackbar(`Joining ${ssid}…`);
    const r = await api('/api/wifi/join', { ssid, password: pw });
    if (r.status !== 200) { snackbar(r.data.error || "Couldn't join."); f.querySelector('[value="ok"]').disabled = false; return; }
    d.close();
    snackbar(`Connected to ${ssid}.`);
    await refresh();
    draw();
  });
}

addEventListener('hashchange', draw);
(async () => {
  await refresh();
  if (screenNow() !== 'welcome') location.replace('#/welcome');
  draw();
})();

if (typeof module !== 'undefined') module.exports = { strength };
