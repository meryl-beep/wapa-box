// Server tools, Drives tab (#/tools?drives, admintools.js): a drive plugged in or attached since
// install, set up from here with no terminal. A new drive is erased and set up; a drive with files
// can be used as it is. Either way the admin picks what it's for:
//   media  More room for media: movies, shows and anime folders on it. It waits until the media
//          runs low, then takes over by itself (drives.sh check): new shows and movies go to it.
//   move   Downloads and media move here: copied over, then put back at the same paths.
// Like the rest of the page: admins with two-factor on, from home only, one action at a time, each
// in the server tools' log. The work is in drives.sh on the server, through system-trigger.sh;
// these patterns are the ones it checks (it checks again, and checks the disk's key against the
// disk itself, so an old page can't point at a disk that was swapped).

const DRIVE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;
const DRIVE_DISK_RE = /^(sd[a-z]{1,2}|vd[a-z]{1,2}|xvd[a-z]{1,2}|nvme[0-9]{1,2}n[0-9]{1,2}|mmcblk[0-9]{1,2})$/;
const DRIVE_PART_RE = /^(sd[a-z]{1,2}[0-9]{0,3}|vd[a-z]{1,2}[0-9]{0,3}|xvd[a-z]{1,2}[0-9]{0,3}|nvme[0-9]{1,2}n[0-9]{1,2}(p[0-9]{1,3})?|mmcblk[0-9]{1,2}(p[0-9]{1,3})?)$/;
const DRIVE_KEY_RE = /^[0-9a-f]{12}$/;
// Filesystems a drive can be used with as it is; the Windows ones hold media only (no Linux permissions).
const DRIVE_LINUX_FS = ['ext4', 'btrfs', 'xfs'];
const DRIVE_WINDOWS_FS = ['ntfs', 'ntfs3', 'exfat', 'vfat'];
const driveNameOk = n => typeof n === 'string' && DRIVE_NAME_RE.test(n);

// A name for a new drive's folder (/srv/disks/<name>), from its label or model: lower case,
// letters, digits and -, and not one that's taken.
function driveSuggestName(label, model, taken = []) {
  const clean = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20).replace(/-+$/, '');
  let base = clean(label) || clean(model) || 'drive';
  if (/^(virtual-disk|disk|usb-disk|drive)$/.test(base)) base = 'drive';
  if (!DRIVE_NAME_RE.test(base)) base = 'drive';
  let name = base;
  for (let i = 2; taken.includes(name); i++) name = `${base}-${i}`;
  return name;
}

// What a disk is, in a few words, and what can be done with it here.
function driveDiskInfo(d) {
  const usable = (d.partitions || []).filter(p => [...DRIVE_LINUX_FS, ...DRIVE_WINDOWS_FS].includes(p.fstype) && !(p.mounts || []).length);
  switch (d.state) {
    case 'system': return { label: 'System disk', note: 'wapa-box and Arch run from this one, so it stays as it is.', setup: false, adopt: [] };
    case 'drive': return { label: 'wapa-box drive', note: 'Set up: see Drives in use, below.', setup: false, adopt: [] };
    case 'in-use': return { label: 'In use', note: `Mounted at ${(d.partitions || []).flatMap(p => p.mounts || []).join(', ') || 'somewhere'}, outside wapa-box, so it's left alone.`, setup: false, adopt: [] };
    case 'files': return { label: 'Has files', note: usable.length ? 'Use it as it is (its files stay), or erase it and start over.' : "wapa-box can't use what's on it as it is; erasing it sets it up.", setup: true, adopt: usable };
    case 'blank': return { label: 'New, empty', note: 'Set it up to use it.', setup: true, adopt: [] };
    default: return { label: 'Unknown', note: '', setup: false, adopt: [] };
  }
}
// What a drive in use is for.
function driveUseText(drive) {
  if (drive.use === 'move') return 'Downloads and media';
  const kind = DRIVE_WINDOWS_FS.includes(drive.fstype) ? 'More room for media (a Windows drive)' : 'More room for media';
  if (drive.active) return `${kind}: in use, new shows and movies are saved here`;
  if (drive.standby) return `${kind}: waiting, takes over when the media runs low`;
  return kind;
}
// The words to type before a disk is erased.
const driveEraseWords = disk => `erase ${disk}`;

function driveSectionHtml() {
  return `
      <section class="sys-box" data-tools-tab="drives" aria-label="Drives" hidden>
        <div class="login-head" aria-hidden="true"><span>Drives</span><span>Laufwerke</span></div>
        <div id="drive-body" aria-live="polite"><p class="body-medium muted">Asking the server…</p></div>
      </section>`;
}

// ctx: { start(path, ask) for a long action (admintools.js), busy(), refreshLog() }.
function driveMount(page, ctx) {
  let data = null;     // GET /status/tools/drives
  let dialog = null;

  const size = n => (typeof bytes === 'function' ? bytes(n) : `${n} B`);
  async function load(scan = false) {
    const r = await sysRequest(scan ? '/status/tools/drives/scan' : '/status/tools/drives', scan ? 'POST' : 'GET');
    data = r.status === 200 ? r.data : { error: r.data?.error || "The server didn't answer." };
    render();
    if (scan) {
      ctx.refreshLog();
      const fresh = (data.disks || []).filter(d => d.state === 'blank' || d.state === 'files').length;
      snackbar(fresh ? `${fresh} drive${fresh === 1 ? '' : 's'} ready to set up` : 'No new drives. Plugged one in? Give it a moment and look again.');
    }
  }

  function render() {
    const box = page.querySelector('#drive-body');
    if (!box || !data) return;
    if (data.error) { box.innerHTML = `<p class="body-medium sys-status" data-tone="bad">${esc(data.error)}</p>`; return; }
    const disks = data.disks || [];
    const drives = data.drives || [];
    const busy = ctx.busy();
    box.innerHTML = `
      <p class="body-medium muted sys-note">
        Plug in a drive (or attach one to the VM), then look for it here. Setting one up mounts it at
        <b>${esc(data.folder)}/<i>name</i></b>, and the server still starts if it's unplugged later.
      </p>
      <div class="toolbar">
        <span class="body-medium muted">${data.checked ? `Checked ${esc(typeof ago === 'function' ? ago(data.checked) : data.checked)}` : ''}</span>
        <button class="btn btn-tonal btn-small state" type="button" id="drive-scan"${busy ? ' disabled' : ''}>
          <span class="material-symbols-sharp" aria-hidden="true">search</span><span>Look for new drives</span></button>
      </div>
      <h3 class="title-medium">Disks</h3>
      <div class="dl-list" id="drive-disks">
        ${disks.length ? disks.map(d => {
          const info = driveDiskInfo(d);
          return `
          <div class="dl-row drive-disk" data-disk="${esc(d.name)}" data-key="${esc(d.key)}" data-state="${esc(d.state)}">
            <div class="dl-head">
              <span class="dl-state">${esc(info.label)}</span>
              <span class="dl-name">${esc(d.model || d.name)}</span>
              <span class="dl-pct">${esc(size(d.size))}</span>
            </div>
            <div class="dl-foot">
              <span class="dl-meta">${esc(d.path)}${d.transport ? ` · ${esc(d.transport)}` : ''}${(d.partitions || []).length ? ` · ${esc(d.partitions.map(p => `${p.label || p.name} (${p.fstype})`).join(', '))}` : ''}<br>${esc(info.note)}</span>
              <span class="dl-acts">
                ${info.adopt.map(p => `<button class="btn btn-filled btn-small state" type="button" data-drive-adopt="${esc(p.name)}"${busy ? ' disabled' : ''}>Use as it is${info.adopt.length > 1 ? ` (${esc(p.label || p.name)})` : ''}</button>`).join('')}
                ${info.setup ? `<button class="btn ${d.state === 'blank' ? 'btn-filled' : 'btn-tonal'} btn-small state" type="button" data-drive-setup${busy ? ' disabled' : ''}>${d.state === 'blank' ? 'Set up' : 'Erase and set up'}</button>` : ''}
              </span>
            </div>
          </div>`;
        }).join('') : '<p class="body-medium muted">The disk report has no disks yet. Look for new drives, or wait for the next check (every 30 minutes).</p>'}
      </div>
      <h3 class="title-medium">Drives in use</h3>
      <div class="dl-list" id="drive-drives">
        ${drives.length ? drives.map(v => `
          <div class="dl-row drive-row" data-drive="${esc(v.name)}">
            <div class="dl-head">
              <span class="dl-state">${v.mounted ? 'mounted' : 'not there'}</span>
              <span class="dl-name">${esc(v.name)}</span>
              <span class="dl-pct">${v.mounted ? `${esc(size(v.free))} free of ${esc(size(v.size))}` : ''}</span>
            </div>
            <div class="dl-foot">
              <span class="dl-meta">${esc(v.mount)} · ${esc(driveUseText(v))} · ${esc(v.fstype || '')}${v.mounted ? '' : '<br>Not plugged in? Plug it back in: it mounts by itself.'}</span>
              <span class="dl-acts">
                ${(v.old || []).length ? `<button class="btn btn-tonal btn-small state" type="button" data-drive-free${busy ? ' disabled' : ''}>Free the old copies</button>` : ''}
                ${v.use === 'move' ? '' : `<button class="btn btn-tonal btn-small state" type="button" data-drive-remove${busy ? ' disabled' : ''}>Stop using</button>`}
              </span>
            </div>
          </div>`).join('') : '<p class="body-medium muted">No drives set up here yet.</p>'}
      </div>
      <p class="body-medium muted sys-note">
        More room for media waits until the media runs low (under 50 GB or 5% free), then takes over by itself: new shows and movies
        are saved on it, Sonarr moves the shows still airing to it, and its folders join Jellyfin's libraries once they have files.
        Files and Shares see it from the start. Downloads and media copies ${esc(data.downloads)} and ${esc(data.media)} onto the drive and puts
        them back at the same paths; the old copies stay on the system disk until you free them.
      </p>`;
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

  // The dialog for setting a drive up. part: the partition used as it is, or null to erase.
  function ask(disk, part) {
    const taken = (data.drives || []).map(v => v.name);
    const windows = part && DRIVE_WINDOWS_FS.includes(part.fstype);
    const name = driveSuggestName(part?.label, disk.model, taken);
    const words = driveEraseWords(disk.name);
    const f = form(`
      <form method="dialog" class="request-panel drive-form">
        <div class="login-head" aria-hidden="true"><span>Drives</span><span>${part ? 'Use as it is' : 'Set up'}</span></div>
        <h2 class="headline-small">${part ? `Use ${esc(part.label || part.name)} as it is` : `Set up ${esc(disk.model || disk.name)}`}</h2>
        <p class="body-medium muted">${esc(disk.path)} · ${esc(size(disk.size))}${part ? ` · ${esc(part.fstype)}, its files stay` : ''}</p>
        <label class="field"><span>Name</span><input name="name" required value="${esc(name)}" maxlength="24" autocomplete="off" autocapitalize="none" spellcheck="false" pattern="[a-z0-9][a-z0-9\\-]{0,23}"></label>
        <p class="body-medium muted">Its folder: ${esc(data.folder)}/<span data-drive-name>${esc(name)}</span>. Lower-case letters, digits and -.</p>
        <fieldset class="drive-uses">
          <legend class="title-small">What's it for?</legend>
          <label class="drive-use"><input type="radio" name="use" value="media" checked>
            <span><b>More room for media</b><br><span class="muted">It waits, then takes over by itself when the media runs low: new shows and movies go to it. Downloads stay where they are.</span></span></label>
          <label class="drive-use"><input type="radio" name="use" value="move"${windows ? ' disabled' : ''}>
            <span><b>Move downloads and media here</b><br><span class="muted">${windows
              ? `A ${esc(part.fstype)} drive keeps no Linux permissions, so it can't hold downloads.`
              : `${esc(data.downloads)} and ${esc(data.media)} are copied onto it and put back at the same paths. Playing and downloading stop while it copies.`}</span></span></label>
        </fieldset>
        ${part ? '' : `
        <details class="drive-more"><summary class="body-medium">More options</summary>
          <label class="field"><span>Filesystem</span><select name="fs">
            <option value="ext4" selected>ext4 (recommended)</option>
            <option value="btrfs">btrfs (snapshots and scrubs on the Backups tab)</option>
          </select></label>
        </details>
        <p class="body-medium sys-status" data-tone="bad"><b>Everything on ${esc(disk.path)} is erased.</b> Type <b>${esc(words)}</b> to go ahead.</p>
        <label class="field"><span>Type ${esc(words)}</span><input name="confirm" required autocomplete="off" autocapitalize="none" spellcheck="false"></label>`}
        <div class="actions">
          <button class="btn btn-filled state" type="submit" value="ok">${part ? 'Use it' : 'Erase and set up'}</button>
          <button class="btn btn-tonal state" value="close" formnovalidate>Cancel</button>
        </div>
      </form>`);
    f.addEventListener('input', () => {
      const n = f.querySelector('[data-drive-name]');
      if (n) n.textContent = f.name.value.trim() || '…';
    });
    f.onsubmit = ev => {
      if (ev.submitter?.value !== 'ok') return;
      ev.preventDefault();
      const n = f.name.value.trim();
      const use = f.use.value;
      if (!driveNameOk(n)) { snackbar('A name is 1 to 24 lower-case letters, digits and -, starting with a letter or digit.'); return; }
      if (taken.includes(n)) { snackbar(`There's a drive called ${n} already.`); return; }
      if (use !== 'media' && use !== 'move') return;
      if (!DRIVE_KEY_RE.test(disk.key)) return;
      let path;
      if (part) {
        if (!DRIVE_PART_RE.test(part.name)) return;
        path = `/status/tools/drives/adopt/${part.name}/${disk.key}/${n}/${use}`;
      } else {
        if (f.confirm.value.trim().toLowerCase() !== words) { snackbar(`Type ${words} to erase it.`); f.confirm.focus(); return; }
        const fs = f.fs.value === 'btrfs' ? 'btrfs' : 'ext4';
        if (!DRIVE_DISK_RE.test(disk.name)) return;
        path = `/status/tools/drives/setup/${disk.name}/${disk.key}/${n}/${fs}/${use}`;
      }
      dialog.close();
      ctx.start(path, { asked: true, action: part ? 'drive-adopt' : 'drive-setup', target: n });
    };
  }

  page.addEventListener('click', async e => {
    const b = e.target.closest('button');
    if (!b || b.disabled || !b.closest('#drive-body')) return;
    const disk = (data?.disks || []).find(d => d.name === b.closest('[data-disk]')?.dataset.disk);
    const drive = b.closest('[data-drive]')?.dataset.drive;
    if (b.id === 'drive-scan') {
      b.disabled = true;
      await load(true);
    } else if ('driveSetup' in b.dataset && disk) {
      ask(disk, null);
    } else if (b.dataset.driveAdopt && disk) {
      const part = (disk.partitions || []).find(p => p.name === b.dataset.driveAdopt);
      if (part) ask(disk, part);
    } else if ('driveRemove' in b.dataset && driveNameOk(drive)) {
      ctx.start(`/status/tools/drives/remove/${drive}`, { action: 'drive-remove', target: drive, button: 'Stop using',
        title: `Stop using ${drive}?`, text: 'Its folders leave the libraries, and it is unmounted so it can be unplugged. Nothing on it is deleted.' });
    } else if ('driveFree' in b.dataset && driveNameOk(drive)) {
      ctx.start(`/status/tools/drives/free-old/${drive}`, { action: 'drive-free-old', target: drive, button: 'Delete',
        title: 'Free the old copies?', text: 'The downloads and media left on the system disk by the move are deleted for good. The copies on the drive stay.' });
    }
  });

  let loaded = false;
  let lastKey = null;
  return {
    show(tab) { if (tab === 'drives' && !loaded) { loaded = true; load(); } },
    jobChanged(job) {
      const key = `${job?.id}|${job?.state}`;
      if (key === lastKey) return;
      const first = lastKey === null;
      lastKey = key;
      if (data && !data.error) render();
      if (!first && loaded && String(job?.action || '').startsWith('drive-') && !jobBusy(job)) load();
    },
    close() { dialog?.close(); },
  };
}

if (typeof module !== 'undefined') {
  module.exports = { driveNameOk, driveSuggestName, driveDiskInfo, driveUseText, driveEraseWords, DRIVE_NAME_RE, DRIVE_DISK_RE, DRIVE_PART_RE };
}
