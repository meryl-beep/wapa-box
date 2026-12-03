// Server tools, NAS parts (#/tools, admintools.js): the Shares tab (Samba shares on the home network,
// and their share users, who are separate from Jellyfin's accounts) and the Backups tab (settings
// backups, and btrfs snapshots when the server's disks are btrfs). Like the rest of the page: for
// admins with two-factor on, from home only, every action in the server tools' log. The work is in
// samba.sh and backup.sh on the server, through system-trigger.sh; these patterns are the same
// ones it checks (it checks again).

const SMB_USER_RE = /^[a-z][a-z0-9_-]{1,31}$/;
const SHARE_ID_RE = /^(media|downloads|lib-[a-z0-9-]{1,40})$/;
const BACKUP_NAME_RE = /^wapa-box-settings-[0-9]{8}-[0-9]{6}\.tar\.zst$/;
const SNAP_NAME_RE = /^wapa-[0-9]{8}-[0-9]{6}$/;
const smbUserOk = n => typeof n === 'string' && SMB_USER_RE.test(n);
const backupNameOk = n => typeof n === 'string' && BACKUP_NAME_RE.test(n);
const snapNameOk = n => typeof n === 'string' && SNAP_NAME_RE.test(n);

// What's wrong with a share user's new password, or '' when it's fine (the server checks again:
// 8 to 128 bytes, no line breaks or other control characters).
function smbPasswordProblem(pw, again) {
  const len = typeof TextEncoder === 'function' ? new TextEncoder().encode(pw).length : String(pw).length;
  if (len < 8) return 'Use at least 8 characters.';
  if (len > 128) return 'Use at most 128 characters.';
  if (/[\x00-\x1f\x7f]/.test(pw)) return 'No line breaks or tabs.';
  if (again !== undefined && pw !== again) return "Those passwords don't match.";
  return '';
}

// A size in bytes, for people (downloads.js has the same one; this works without it, for the tests).
const nasBytes = n => (typeof bytes === 'function' ? bytes(n) : `${n} B`);
// The scrub's state in a few words, from btrfs scrub status's fields.
function scrubLine(s) {
  if (!s || !Object.keys(s).length) return 'No scrub has run yet.';
  const status = s.Status || (s['no stats available'] !== undefined ? 'never run' : 'unknown');
  const errors = s['Error summary'] ? ` · ${s['Error summary']}` : '';
  const when = s['Scrub started'] ? ` · started ${s['Scrub started']}` : '';
  return `${status[0].toUpperCase()}${status.slice(1)}${when}${errors}`;
}

// The tab bar over the page's sections: each section with data-tools-tab is one tab.
function toolsTabs(page, onShow) {
  const bar = page.querySelector('#tools-tabs');
  const boxes = [...page.querySelectorAll('[data-tools-tab]')];
  if (!bar || boxes.length < 2) return;
  bar.innerHTML = boxes.map(b => `<button class="chip state" type="button" data-tools-show="${esc(b.dataset.toolsTab)}">${esc(b.getAttribute('aria-label'))}</button>`).join('');
  const show = id => {
    boxes.forEach(b => { b.hidden = b.dataset.toolsTab !== id; });
    bar.querySelectorAll('[data-tools-show]').forEach(c => c.setAttribute('aria-pressed', String(c.dataset.toolsShow === id)));
    try { sessionStorage.setItem('wapa-tools-tab', id); } catch {}
    onShow?.(id);
  };
  bar.addEventListener('click', e => { const c = e.target.closest('[data-tools-show]'); if (c) show(c.dataset.toolsShow); });
  let first = boxes[0].dataset.toolsTab;
  try { const was = sessionStorage.getItem('wapa-tools-tab'); if (boxes.some(b => b.dataset.toolsTab === was)) first = was; } catch {}
  show(first);
}

function nasSectionsHtml() {
  return `
      <section class="sys-box" data-tools-tab="shares" aria-label="Shares" hidden>
        <div class="login-head" aria-hidden="true"><span>Shares</span><span>Samba · home network</span></div>
        <div id="smb-body" aria-live="polite"><p class="body-medium muted">Asking the server…</p></div>
      </section>
      <section class="sys-box" data-tools-tab="backups" aria-label="Backups" hidden>
        <div class="login-head" aria-hidden="true"><span>Backups</span><span>Settings</span></div>
        <div id="bak-body" aria-live="polite"><p class="body-medium muted">Asking the server…</p></div>
        <div class="login-head" aria-hidden="true"><span>Snapshots</span><span>btrfs</span></div>
        <div id="btrfs-body" aria-live="polite"><p class="body-medium muted">Asking the server…</p></div>
      </section>`;
}

// ctx: { start(path, ask) for a long action (admintools.js), busy(), refreshLog() }.
// Returns { jobChanged() }, which the page calls when an action starts or ends.
function nasMount(page, ctx) {
  let shares = null;     // GET /status/tools/shares
  let backups = null;    // GET /status/tools/backup
  let btrfs = null;      // GET /status/tools/btrfs
  let lastJob = null;    // the running or last action (admintools.js polls it)
  let dialog = null;

  // POST, with a body only for a password (text, never in the address).
  async function post(path, body) {
    const headers = { Authorization: authHeader(session?.token) };
    if (body !== undefined) headers['Content-Type'] = 'text/plain; charset=utf-8';
    const res = await fetch(path, { method: 'POST', headers, body, cache: 'no-store' }).catch(() => null);
    if (!res) return { status: 0, data: null };
    const data = (res.headers.get('content-type') || '').includes('json') ? await res.json().catch(() => null) : null;
    return { status: res.status, data };
  }
  async function act(path, body, okText) {
    const r = await post(path, body);
    if (r.status >= 200 && r.status < 300) snackbar(okText || r.data?.detail || 'Done');
    else { snackbar(r.data?.error || "That didn't work."); logError('tools', r.data?.error || `${path}: HTTP ${r.status}`); }
    ctx.refreshLog();
    return r.status >= 200 && r.status < 300;
  }
  function form(html) {
    if (!dialog) {
      dialog = document.createElement('dialog');
      dialog.className = 'request-dialog';
      dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close(); });
      document.body.append(dialog);
    }
    dialog.innerHTML = html;
    if (!dialog.open) dialog.showModal();
    return dialog.querySelector('form');
  }
  const askYes = (title, text, button) => sysConfirm(`
      <form method="dialog" class="request-panel sys-confirm">
        <div class="login-head" aria-hidden="true"><span>Server tools</span><span>Confirm</span></div>
        <h2 class="headline-small">${esc(title)}</h2>
        <p class="body-medium">${esc(text)}</p>
        <div class="actions">
          <button class="btn btn-filled state" type="submit" value="yes">${esc(button)}</button>
          <button class="btn btn-tonal state" value="no">Cancel</button>
        </div>
      </form>`);

  // ---------- Shares ----------

  async function loadShares() {
    const r = await sysRequest('/status/tools/shares');
    shares = r.status === 200 ? r.data : { error: r.data?.error || "The server didn't answer." };
    renderShares();
  }
  function renderShares() {
    const box = page.querySelector('#smb-body');
    if (!box || !shares) return;
    if (shares.error) { box.innerHTML = `<p class="body-medium sys-status" data-tone="bad">${esc(shares.error)}</p>`; return; }
    if (!shares.installed) {
      box.innerHTML = `${emptyState('antenna', 'Shares are off', 'Samba shares the media and download folders with computers at home. Turn it on on the server: sudo ./install.sh --with-samba (or ./setup.sh install).')}
        <p class="body-medium muted sys-note">Only the home network can reach the shares, and only with a share user's name and password.</p>`;
      return;
    }
    const host = location.hostname || 'wapa-box';
    box.innerHTML = `
      <p class="body-medium muted sys-note">
        For computers at home only (SMB2 and newer, no guests). Open <b>\\\\${esc(host)}\\Media</b> on Windows, or
        <b>smb://${esc(host)}/Media</b> on a Mac or Linux, and sign in as a share user. Share users are separate from
        wapa-box's accounts. ${shares.running === false ? '<b>Samba isn\'t running</b>: sudo systemctl start smb.' : ''}
      </p>
      ${shares.handmade ? '<p class="body-medium sys-status" data-tone="bad">smb.conf on the server is your own, so wapa-box leaves it alone. The shares below are in /etc/samba/wapa-box-shares.conf: include it in smb.conf to use them.</p>' : ''}
      <div class="dl-list" id="smb-shares">
        ${shares.shares.map(s => `
          <div class="dl-row smb-share" data-share="${esc(s.id)}">
            <div class="dl-head">
              <span class="dl-state">${s.on ? (s.rw ? 'read-write' : 'read-only') : 'off'}</span>
              <span class="dl-name">${esc(s.name)}</span>
            </div>
            <div class="dl-foot">
              <span class="dl-meta">${esc(s.path)}${s.exists ? '' : ' · folder not there, so not shared'}</span>
              <span class="dl-acts chips">
                <button class="chip state" type="button" data-share-set="${s.on ? 'off' : 'on'}" aria-pressed="${s.on}">
                  <span class="material-symbols-sharp chip-check" aria-hidden="true">check</span>Shared</button>
                <button class="chip state" type="button" data-share-set="${s.rw ? 'ro' : 'rw'}" aria-pressed="${s.rw}"${s.on ? '' : ' disabled'}>
                  <span class="material-symbols-sharp chip-check" aria-hidden="true">check</span>Writable</button>
              </span>
            </div>
          </div>`).join('')}
      </div>
      <p class="body-medium muted sys-note">Writable lets share users add, change, and delete files there. The folder itself must also let the media group write.</p>
      <h3 class="title-medium">Share users</h3>
      <div class="dl-list" id="smb-users">
        ${shares.users.length ? shares.users.map(u => `
          <div class="dl-row smb-user" data-user="${esc(u.name)}">
            <div class="dl-head"><span class="dl-name">${esc(u.name)}</span><span class="dl-pct">${u.password ? 'password set' : 'no password yet'}</span></div>
            <div class="dl-foot"><span class="dl-meta"></span><span class="dl-acts">
              <button class="btn btn-tonal btn-small state" type="button" data-smb-passwd>Set password</button>
              <button class="btn btn-tonal btn-small state" type="button" data-smb-remove>Remove</button>
            </span></div>
          </div>`).join('') : '<p class="body-medium muted">No share users yet. Add one to open the shares from another computer.</p>'}
      </div>
      <div class="actions">
        <button class="btn btn-filled state" type="button" id="smb-add">
          <span class="material-symbols-sharp" aria-hidden="true">person_add</span><span>Add a share user</span>
        </button>
      </div>`;
  }
  function passwordForm(title, kicker, name) {
    return form(`
      <form method="dialog" class="request-panel">
        <div class="login-head" aria-hidden="true"><span>Shares</span><span>${esc(kicker)}</span></div>
        <h2 class="headline-small">${esc(title)}</h2>
        ${name ? '' : '<label class="field"><span>Name</span><input name="name" required autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="32" pattern="[a-z][a-z0-9_\\-]{1,31}"></label><p class="body-medium muted">Lower-case letters, digits, - and _, starting with a letter.</p>'}
        <label class="field"><span>Password</span><input name="pw" type="password" required autocomplete="new-password" maxlength="128"></label>
        <label class="field"><span>Password again</span><input name="pw2" type="password" required autocomplete="new-password"></label>
        <div class="actions">
          <button class="btn btn-filled state" type="submit" value="ok">${name ? 'Set password' : 'Add'}</button>
          <button class="btn btn-tonal state" value="close" formnovalidate>Cancel</button>
        </div>
      </form>`);
  }

  // ---------- Backups ----------

  async function loadBackups() {
    const [b, f] = await Promise.all([sysRequest('/status/tools/backup'), sysRequest('/status/tools/btrfs')]);
    backups = b.status === 200 ? b.data : { error: b.data?.error || "The server didn't answer." };
    btrfs = f.status === 200 ? f.data : { error: f.data?.error || "The server didn't answer." };
    renderBackups();
  }
  function renderBackups() {
    const box = page.querySelector('#bak-body');
    if (box && backups) {
      box.innerHTML = backups.error ? `<p class="body-medium sys-status" data-tone="bad">${esc(backups.error)}</p>` : `
        <p class="body-medium muted sys-note">
          One archive of wapa-box's settings: Jellyfin's database and settings, Jellyseerr, Sonarr, Radarr, Prowlarr,
          Shoko, Samba, and two-factor sign-in's secrets. Media isn't in it. Nothing is stopped while it runs.
        </p>
        <p class="body-medium sys-note"><b>It holds secrets</b> (two-factor secrets, API keys). On the server only root can read it;
          keep a downloaded copy just as private. Restoring is by hand: see the wapa-box wiki, "Restoring a settings backup".</p>
        <dl class="facts"><dt>Folder</dt><dd>${esc(backups.dir)}</dd><dt>Kept</dt><dd>the newest ${esc(backups.keep)}</dd></dl>
        <div class="toolbar">
          <div class="chips"><button class="chip state" type="button" id="bak-timer" aria-pressed="${!!backups.timer}">
            <span class="material-symbols-sharp chip-check" aria-hidden="true">check</span>Every night</button></div>
          <button class="btn btn-filled btn-small state" type="button" id="bak-now"${ctx.busy() ? ' disabled' : ''}>
            <span class="material-symbols-sharp" aria-hidden="true">backup</span><span>Back up now</span></button>
        </div>
        ${lastJob?.action === 'backup' ? (l => `<p class="body-medium sys-status" id="bak-status" role="status" data-tone="${l.tone}">${esc(l.text)}</p>`)(jobLine(lastJob)) : ''}
        <div class="dl-list" id="bak-list">
          ${backups.backups.length ? backups.backups.map(b => `
            <div class="dl-row bak-row" data-backup="${esc(b.name)}">
              <div class="dl-head"><span class="dl-name">${esc(b.name)}</span><span class="dl-pct">${esc(nasBytes(b.size))}</span></div>
              <div class="dl-foot"><span class="dl-meta">${esc(typeof ago === 'function' ? ago(b.date) : b.date)}</span><span class="dl-acts">
                <button class="btn btn-tonal btn-small state" type="button" data-bak-download>Download</button>
                <button class="btn btn-tonal btn-small state" type="button" data-bak-delete>Delete</button>
              </span></div>
            </div>`).join('') : '<p class="body-medium muted">No backups yet.</p>'}
        </div>`;
    }
    const fs = page.querySelector('#btrfs-body');
    if (fs && btrfs) {
      if (btrfs.error) { fs.innerHTML = `<p class="body-medium sys-status" data-tone="bad">${esc(btrfs.error)}</p>`; return; }
      fs.innerHTML = btrfs.filesystems.map(f => {
        const label = f.id === 'root' ? 'The system disk (/)' : `The media folder (${f.mount})`;
        if (!f.btrfs) return `<p class="body-medium muted sys-note">${esc(label)} is ${esc(f.type || 'not btrfs')}, not btrfs, so there are no snapshots here.</p>`;
        return `<div class="btrfs-fs" data-fs="${esc(f.id)}">
          <h3 class="title-medium">${esc(label)} · btrfs</h3>
          <dl class="facts"><dt>Subvolumes</dt><dd>${esc(f.subvolumes.map(s => s.path).join(', ') || 'only the top level')}</dd>
            <dt>Scrub</dt><dd class="btrfs-scrub">${esc(scrubLine(f.scrub))}</dd></dl>
          <div class="dl-list">${f.snapshots.length ? f.snapshots.map(s => `
            <div class="dl-row snap-row" data-snap="${esc(s.name)}">
              <div class="dl-head"><span class="dl-state">${s.ours ? 'wapa-box' : 'other'}</span><span class="dl-name">${esc(s.path)}</span></div>
              <div class="dl-foot"><span class="dl-meta">${esc(s.created || '')}</span><span class="dl-acts">
                ${s.ours && snapNameOk(s.name) ? '<button class="btn btn-tonal btn-small state" type="button" data-snap-delete>Delete</button>' : ''}
              </span></div>
            </div>`).join('') : '<p class="body-medium muted">No snapshots yet.</p>'}</div>
          <div class="actions">
            <button class="btn btn-tonal btn-small state" type="button" data-snap-take>Take a snapshot</button>
            <button class="btn btn-tonal btn-small state" type="button" data-scrub>Start a scrub</button>
          </div>
        </div>`;
      }).join('') + '<p class="body-medium muted sys-note">Snapshots are read-only, in .wapa-snapshots at the top of the filesystem; only those can be deleted here. A scrub reads everything and checks it, in the background.</p>';
    }
  }
  async function download(name) {
    if (!backupNameOk(name)) return;
    snackbar('Downloading…');
    const res = await fetch(`/status/tools/backup/download/${name}`, { headers: { Authorization: authHeader(session?.token) }, cache: 'no-store' }).catch(() => null);
    if (!res?.ok) { snackbar("The download didn't work."); return; }
    const url = URL.createObjectURL(await res.blob());
    const a = Object.assign(document.createElement('a'), { href: url, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    ctx.refreshLog();
  }

  // ---------- Clicks ----------

  page.addEventListener('click', async e => {
    const b = e.target.closest('button');
    if (!b || b.disabled) return;
    const share = b.closest('[data-share]')?.dataset.share;
    const user = b.closest('[data-user]')?.dataset.user;
    const backup = b.closest('[data-backup]')?.dataset.backup;
    const fsId = b.closest('[data-fs]')?.dataset.fs;
    if (b.dataset.shareSet && SHARE_ID_RE.test(share)) {
      if (b.dataset.shareSet === 'rw' && !await askYes('Make it writable?', 'Share users will be able to add, change, and delete files in this folder from their computers.', 'Make writable')) return;
      b.disabled = true;
      await act(`/status/tools/shares/${share}/${b.dataset.shareSet}`);
      loadShares();
    } else if (b.id === 'smb-add') {
      const f = passwordForm('Add a share user', 'New share user');
      f.onsubmit = async ev => {
        if (ev.submitter?.value !== 'ok') return;
        ev.preventDefault();
        const name = f.name.value.trim();
        if (!smbUserOk(name)) { snackbar('Names are 2 to 32 lower-case letters, digits, - and _, starting with a letter.'); return; }
        const problem = smbPasswordProblem(f.pw.value, f.pw2.value);
        if (problem) { snackbar(problem); return; }
        const pw = f.pw.value;
        dialog.close();
        await act(`/status/tools/smb/user/${name}`, pw, `Added ${name}`);
        loadShares();
      };
    } else if ('smbPasswd' in b.dataset && smbUserOk(user)) {
      const f = passwordForm(`New password for ${user}`, 'Password', user);
      f.onsubmit = async ev => {
        if (ev.submitter?.value !== 'ok') return;
        ev.preventDefault();
        const problem = smbPasswordProblem(f.pw.value, f.pw2.value);
        if (problem) { snackbar(problem); return; }
        const pw = f.pw.value;
        dialog.close();
        await act(`/status/tools/smb/passwd/${user}`, pw, `Changed ${user}'s password`);
        loadShares();
      };
    } else if ('smbRemove' in b.dataset && smbUserOk(user)) {
      if (!await askYes(`Remove ${user}?`, 'They can no longer open the shares. Files they added stay.', 'Remove')) return;
      await act(`/status/tools/smb/remove/${user}`, undefined, `Removed ${user}`);
      loadShares();
    } else if (b.id === 'bak-now') {
      ctx.start('/status/tools/backup/now', { action: 'backup', button: 'Back up', title: 'Back up the settings now?',
        text: 'It makes one archive of the settings and databases, while everything keeps running. It runs on the server, so you can leave this page.' });
    } else if (b.id === 'bak-timer') {
      b.disabled = true;
      await act(`/status/tools/backup/timer/${backups.timer ? 'off' : 'on'}`, undefined, backups.timer ? 'The nightly backup is off' : 'Backs up every night');
      loadBackups();
    } else if ('bakDownload' in b.dataset) {
      download(backup);
    } else if ('bakDelete' in b.dataset && backupNameOk(backup)) {
      if (!await askYes('Delete this backup?', `${backup} is deleted from the server for good.`, 'Delete')) return;
      await act(`/status/tools/backup/delete/${backup}`, undefined, 'Deleted');
      loadBackups();
    } else if ('snapTake' in b.dataset && (fsId === 'root' || fsId === 'media')) {
      b.disabled = true;
      await act(`/status/tools/btrfs/${fsId}/snapshot`);
      loadBackups();
    } else if ('snapDelete' in b.dataset && (fsId === 'root' || fsId === 'media')) {
      const snap = b.closest('[data-snap]').dataset.snap;
      if (!snapNameOk(snap) || !await askYes('Delete this snapshot?', `${snap} is deleted for good.`, 'Delete')) return;
      await act(`/status/tools/btrfs/${fsId}/delete/${snap}`);
      loadBackups();
    } else if ('scrub' in b.dataset && (fsId === 'root' || fsId === 'media')) {
      if (!await askYes('Start a scrub?', 'It reads the whole filesystem and checks every block, in the background. The disks are busier until it ends.', 'Start')) return;
      await act(`/status/tools/btrfs/${fsId}/scrub`);
      loadBackups();
    }
  });

  const loaded = {};
  let lastKey = null;
  return {
    show(tab) {
      if (tab === 'shares' && !loaded.shares) { loaded.shares = true; loadShares(); }
      if (tab === 'backups' && !loaded.backups) { loaded.backups = true; loadBackups(); }
    },
    // Called on each look at the running or last action: only a change does anything.
    jobChanged(job) {
      const key = `${job?.id}|${job?.state}`;
      if (key === lastKey) return;
      const first = lastKey === null;
      lastKey = key;
      lastJob = job;
      if (backups && !backups.error) renderBackups();
      if (!first && loaded.backups && job?.action === 'backup' && !jobBusy(job)) loadBackups();
    },
    close() { dialog?.close(); },
  };
}

if (typeof module !== 'undefined') {
  module.exports = { smbUserOk, smbPasswordProblem, backupNameOk, snapNameOk, scrubLine, SMB_USER_RE, SHARE_ID_RE, BACKUP_NAME_RE, SNAP_NAME_RE };
}
