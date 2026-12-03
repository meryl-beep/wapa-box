// Server tools → Files (#/tools?files): the media library folders and the download folder, for
// Jellyfin admins with two-factor on, from home only (the same gate as the packages). Browse,
// download, upload, new folder, rename, move, and delete (to a trash folder on the same drive,
// emptied from here). The work happens in files.py on the server, which checks every path again
// and keeps everything inside those folders; each change goes in the server tools' log, and
// Jellyfin rescans the library it touched. Moves to another drive, deleting for good and
// emptying the trash run in the background, as one server tool action at a time.

const FILES_PAGE = 200;
const FILES_PIECE = 8 * 1024 * 1024;   // an upload's piece; nginx takes up to 9 MB
const FILES_TRASH = '.wapa-trash';
const fileBytes = s => new TextEncoder().encode(s).length;

// Why a new name won't do, or '' when it will: the same rules files.py keeps.
function fileNameWhy(name) {
  if (typeof name !== 'string' || !name.trim()) return 'Give it a name.';
  if (fileBytes(name) > 255) return 'That name is too long.';
  if (name.includes('/') || /[\x00-\x1f\x7f]/.test(name)) return 'Names cannot have / or control characters in them.';
  if (name === '.' || name === '..') return 'That name is not allowed.';
  if (name.startsWith('.wapa-')) return 'Names starting with .wapa- are kept for wapa-box.';
  return '';
}
const joinPath = (dir, name) => (dir ? `${dir}/${name}` : name);
// The path as breadcrumbs: the root, then each folder (the trash reads as Trash).
function crumbs(rootName, dir) {
  const out = [{ name: rootName, path: '' }];
  let at = '';
  for (const part of dir ? dir.split('/') : []) {
    at = joinPath(at, part);
    out.push({ name: part === FILES_TRASH ? 'Trash' : part, path: at });
  }
  return out;
}
const fileWhen = secs => new Date(secs * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const FILE_ICON = { dir: 'folder', trash: 'delete', link: 'link', other: 'draft' };
const fileIcon = e => FILE_ICON[e.type] || (/\.(mkv|mp4|m4v|avi|webm|ts|mov)$/i.test(e.name) ? 'movie'
  : /\.(srt|ass|ssa|vtt|sub)$/i.test(e.name) ? 'subtitles' : /\.(jpe?g|png|webp|gif)$/i.test(e.name) ? 'image' : 'description');
const isDir = e => e.type === 'dir' || e.type === 'trash' || (e.type === 'link' && e.to === 'dir');

async function filesRequest(action, params, { method = 'GET', body } = {}) {
  const res = await fetch(`/status/tools/files/${action}?${new URLSearchParams(params)}`, {
    method, body, headers: { Authorization: authHeader(session?.token) }, cache: 'no-store',
  }).catch(() => null);
  if (!res) return { status: 0, data: { error: "The server isn't answering." } };
  return { status: res.status, data: await res.json().catch(() => null) };
}

// One file into a folder the file manager reaches, piece by piece, carrying on from what the
// server has. at: { root, path, name, size }. progress(fraction done); stopped(): true to give up.
// Returns '' once it's there, 'stopped', or what went wrong. The Games page uses it too.
async function filesUpload(at, file, { progress = () => {}, stopped = () => false } = {}) {
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
  const q = { ...at, id };
  const cancel = () => filesRequest('upload-cancel', { root: at.root, path: at.path, id }, { method: 'POST' });
  // Piece by piece; once all are there (offset = size), an empty piece finishes it if the
  // last one couldn't (another action held the lock).
  let offset = 0;
  let tries = 0;
  for (let rounds = 0; rounds < 100000; rounds++) {
    if (stopped()) { cancel(); return 'stopped'; }
    const end = Math.min(file.size, offset + FILES_PIECE);
    progress(file.size ? offset / file.size : 0);
    const r = await filesRequest('upload', { ...q, offset }, { method: 'POST', body: file.slice(offset, end) });
    if (r.status === 200) {
      if (r.data.done) { progress(1); return ''; }
      offset = r.data.have;
      tries = 0;
      continue;
    }
    // The server has another amount than thought: carry on from there.
    if (r.status === 409 && typeof r.data?.have === 'number' && !r.data.busy && r.data.have !== offset) { offset = r.data.have; continue; }
    // Busy, or the network blinked: the same piece again, a few times.
    if ((r.status === 409 && r.data?.busy) || r.status === 0 || r.status >= 502) {
      if (++tries > 6) break;
      await new Promise(ok => setTimeout(ok, 2000));
      continue;
    }
    cancel();
    return r.data?.error || "the upload didn't work.";
  }
  cancel();
  return 'the upload stopped. Try again.';
}

// The Files box on the Server tools page. tools: { jobStarted(id, action, target) } from the
// page, which follows the running action. Returns { stop, jobEnded(job), showJob(job) }.
function filesBox(box, tools) {
  let stopped = false;
  let rootList = [];
  let root = null;          // { id, name, ... }
  let dir = '';
  let listing = null;       // the server's answer for this folder, with every page so far
  let open = -1;            // the row whose actions show
  let busyJob = false;
  let uploading = false;

  box.innerHTML = `
    <div class="login-head" aria-hidden="true"><span>Files</span><span>Media and downloads</span></div>
    <p class="body-medium muted sys-note">
      The media library folders and the download folder, nothing else. Delete moves things to the
      trash (a hidden .wapa-trash folder on the same drive); empty the trash to free the space.
      Jellyfin rescans a library after each change in it.
    </p>
    <div class="chips files-roots" role="group" aria-label="Folders" id="files-roots"></div>
    <nav class="files-crumbs" aria-label="Where" id="files-crumbs"></nav>
    <div class="actions" id="files-acts">
      <button class="btn btn-tonal btn-small state" type="button" id="files-mkdir">
        <span class="material-symbols-sharp" aria-hidden="true">create_new_folder</span><span>New folder</span></button>
      <button class="btn btn-tonal btn-small state" type="button" id="files-upload">
        <span class="material-symbols-sharp" aria-hidden="true">upload</span><span>Upload</span></button>
      <input type="file" id="files-pick" multiple hidden>
      <button class="btn btn-tonal btn-small state" type="button" id="files-empty" hidden>
        <span class="material-symbols-sharp" aria-hidden="true">delete_forever</span><span>Empty trash</span></button>
    </div>
    <p class="body-medium sys-status" id="files-status" role="status"></p>
    <div class="dl-list" id="files-list" aria-live="polite"></div>
    <div class="actions"><button class="btn btn-tonal state" type="button" id="files-more" hidden>Show more</button></div>`;
  const $f = sel => box.querySelector(sel);
  const status = (text, tone = '') => { $f('#files-status').textContent = text; $f('#files-status').dataset.tone = tone; };

  function renderRoots() {
    $f('#files-roots').innerHTML = rootList.map(r => `<button class="chip state" type="button" data-root="${esc(r.id)}"
      aria-pressed="${r.id === root?.id}" title="${esc(r.path)}"><span class="chip-check material-symbols-sharp" aria-hidden="true">check</span>
      <span class="files-chip-name">${esc(r.name)}</span></button>`).join('');
  }
  function renderCrumbs() {
    const c = crumbs(root?.name || '', dir);
    $f('#files-crumbs').innerHTML = c.map((x, i) => i === c.length - 1
      ? `<span aria-current="location">${esc(x.name)}</span>`
      : `<button class="files-crumb state" type="button" data-crumb="${i}">${esc(x.name)}</button><span class="files-sep" aria-hidden="true">/</span>`).join('');
  }
  const row = (e, i) => {
    const meta = [e.type === 'trash' ? 'Deleted items' : '', e.size != null ? bytes(e.size) : '', e.type === 'link' ? `link${e.to === 'broken' ? ', broken' : ''}` : '',
      fileWhen(e.modified)].filter(Boolean).join(' · ');
    const canGet = e.type === 'file' || (e.type === 'link' && e.to === 'file');
    const fixed = e.type === 'trash' || e.odd;
    const off = busyJob ? ' disabled' : '';
    return `
    <div class="dl-row files-row" data-type="${esc(e.type)}" data-i="${i}">
      <div class="dl-head">
        <span class="material-symbols-sharp files-icon" aria-hidden="true">${fileIcon(e)}</span>
        ${isDir(e) && !e.odd ? `<button class="dl-name files-open state" type="button" data-open="${i}">${esc(e.type === 'trash' ? 'Trash' : e.name)}</button>`
          : `<span class="dl-name">${esc(e.name)}</span>`}
        ${fixed ? '' : `<button class="icon-btn state" type="button" data-more="${i}" aria-expanded="${open === i}" aria-label="Actions for ${esc(e.name)}">
          <span class="material-symbols-sharp" aria-hidden="true">more_vert</span></button>`}
      </div>
      <div class="dl-foot"><span class="dl-meta">${esc(meta)}${e.odd ? ' · its name is not UTF-8, so it can only be changed on the server' : ''}</span></div>
      ${fixed ? '' : `<div class="actions files-acts"${open === i ? '' : ' hidden'}>
        ${canGet ? `<button class="btn btn-tonal btn-small state" type="button" data-get="${i}">Download</button>` : ''}
        <button class="btn btn-tonal btn-small state" type="button" data-rename="${i}"${off}>Rename</button>
        <button class="btn btn-tonal btn-small state" type="button" data-move="${i}"${off}>Move</button>
        <button class="btn btn-tonal btn-small state" type="button" data-delete="${i}"${off}>${listing.inTrash ? 'Delete for good' : 'Delete'}</button>
      </div>`}
    </div>`;
  };
  function render() {
    renderRoots();
    renderCrumbs();
    const list = $f('#files-list');
    $f('#files-empty').hidden = !listing?.trashFolder || !listing.entries.length;
    $f('#files-empty').disabled = busyJob;
    $f('#files-mkdir').disabled = $f('#files-upload').disabled = uploading || !listing || !!listing.inTrash;
    if (!root) { list.innerHTML = emptyState('nosignal', 'No folders to manage', 'No media library or download folder was found on the server.'); return; }
    if (!listing) { list.innerHTML = '<p class="body-medium muted">Asking the server…</p>'; return; }
    list.innerHTML = listing.entries.length ? listing.entries.map(row).join('')
      : `<p class="body-medium muted">${listing.trashFolder ? 'The trash is empty.' : 'This folder is empty.'}</p>`;
    const left = listing.total - listing.entries.length;
    $f('#files-more').hidden = left <= 0;
    $f('#files-more').textContent = `Show more (${left})`;
  }

  async function load(more = false) {
    if (!root) return render();
    const offset = more ? listing.entries.length : 0;
    if (!more) { listing = null; open = -1; render(); }
    const r = await filesRequest('list', { root: root.id, path: dir, offset, limit: FILES_PAGE });
    if (stopped) return;
    if (r.status !== 200) {
      snackbar(r.data?.error || "Couldn't open that folder.");
      if (!more && dir) { dir = dir.split('/').slice(0, -1).join('/'); return load(); }
      listing = { entries: [], total: 0 };
      return render();
    }
    listing = more ? { ...r.data, entries: [...listing.entries, ...r.data.entries] } : r.data;
    render();
  }
  function go(newRoot, newDir) {
    root = newRoot;
    dir = newDir;
    load();
  }

  // A form in the page's dialog: resolves with the named field's value, or null.
  async function ask({ title, text = '', button, field = null, value = '' }) {
    const yes = await sysConfirm(`
      <form method="dialog" class="request-panel sys-confirm">
        <div class="login-head" aria-hidden="true"><span>Files</span><span>${field ? 'Name' : 'Confirm'}</span></div>
        <h2 class="headline-small files-dialog-title">${esc(title)}</h2>
        ${text ? `<p class="body-medium files-dialog-text">${esc(text)}</p>` : ''}
        ${field ? `<label class="field"><span>Name</span>
          <input name="${field}" value="${esc(value)}" autocomplete="off" spellcheck="false"></label>` : ''}
        <div class="actions">
          <button class="btn btn-filled state" type="submit" value="yes">${esc(button)}</button>
          <button class="btn btn-tonal state" value="no">Cancel</button>
        </div>
      </form>`);
    if (!yes) return null;
    return field ? sysDialog.querySelector(`[name="${field}"]`)?.value ?? null : true;
  }
  async function askName(opts) {
    // Asks until the name will do (or Cancel), showing why it won't.
    let value = opts.value || '';
    for (;;) {
      const p = ask({ ...opts, value });
      const input = sysDialog.querySelector(`[name="${opts.field}"]`);
      input?.focus();
      if (input && opts.value) {
        const dot = opts.value.lastIndexOf('.');
        input.setSelectionRange(0, dot > 0 ? dot : opts.value.length);
      }
      const name = await p;
      if (name == null) return null;
      const why = fileNameWhy(name);
      if (!why) return name;
      value = name;
      snackbar(why);
    }
  }

  // A change; job: what the page's action line says if it runs in the background (202).
  async function change(action, params, done, job = {}) {
    const r = await filesRequest(action, { root: root.id, ...params }, { method: 'POST' });
    if (stopped) return;
    if (r.status === 202) {
      tools.jobStarted(r.data.id, job.action, job.target);
      status(`${job.action === 'move' ? 'Moving' : 'Deleting'} ${job.target}… it runs on the server, so you can leave this page.`);
      return;
    }
    if (r.status !== 200) {
      snackbar(r.data?.error || "That didn't work.");
      return;
    }
    const scan = r.data?.rescan?.length ? ` Jellyfin is rescanning ${r.data.rescan.join(', ')}.` : '';
    status(done + scan);
    snackbar(done);
    load();
  }

  // Move: a small folder picker in the dialog, folders only, in any of the roots.
  async function pickFolder(entry) {
    let at = { root, dir };
    const show = async () => {
      const r = await filesRequest('list', { root: at.root.id, path: at.dir, limit: 500 });
      const dirs = (r.data?.entries || []).filter(e => isDir(e) && e.type !== 'trash' && !e.odd);
      const c = crumbs(at.root.name, at.dir);
      sysDialog.querySelector('.files-pick').innerHTML = `
        <div class="chips files-roots">${rootList.map(x => `<button class="chip state" type="button" data-pick-root="${esc(x.id)}" aria-pressed="${x.id === at.root.id}">
          <span class="files-chip-name">${esc(x.name)}</span></button>`).join('')}</div>
        <nav class="files-crumbs" aria-label="Move into">${c.map((x, i) => i === c.length - 1 ? `<span aria-current="location">${esc(x.name)}</span>`
          : `<button class="files-crumb state" type="button" data-pick-crumb="${esc(x.path)}">${esc(x.name)}</button><span class="files-sep" aria-hidden="true">/</span>`).join('')}</nav>
        <div class="files-pick-list">${dirs.length ? dirs.map(e => `<button class="files-pick-dir state" type="button" data-pick-dir="${esc(e.name)}">
          <span class="material-symbols-sharp" aria-hidden="true">folder</span><span>${esc(e.name)}</span></button>`).join('')
          : '<p class="body-medium muted">No folders in here.</p>'}</div>`;
    };
    const p = sysConfirm(`
      <form method="dialog" class="request-panel sys-confirm files-move">
        <div class="login-head" aria-hidden="true"><span>Files</span><span>Move</span></div>
        <h2 class="headline-small files-dialog-title">Move ${esc(entry.name)}</h2>
        <p class="body-medium">Open the folder to move it into, then choose Move here.</p>
        <div class="files-pick"></div>
        <div class="actions">
          <button class="btn btn-filled state" type="submit" value="yes">Move here</button>
          <button class="btn btn-tonal state" value="no">Cancel</button>
        </div>
      </form>`);
    sysDialog.querySelector('.files-pick').addEventListener('click', e => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.pickRoot) at = { root: rootList.find(x => x.id === b.dataset.pickRoot), dir: '' };
      else if (b.dataset.pickCrumb != null) at = { ...at, dir: b.dataset.pickCrumb };
      else if (b.dataset.pickDir) at = { ...at, dir: joinPath(at.dir, b.dataset.pickDir) };
      show();
    });
    await show();
    return (await p) ? at : null;
  }

  async function upload(file) {
    const why = fileNameWhy(file.name);
    if (why) { snackbar(`${file.name}: ${why}`); return false; }
    const problem = await filesUpload({ root: root.id, path: dir, name: file.name, size: file.size }, file, {
      progress: f => status(`Uploading ${file.name}: ${Math.floor(f * 100)}% of ${bytes(file.size)}`),
      stopped: () => stopped,
    });
    if (problem && problem !== 'stopped') snackbar(`${file.name}: ${problem}`);
    return !problem;
  }
  async function uploadAll(list) {
    if (!list.length || uploading) return;
    uploading = true;
    render();
    let n = 0;
    for (const file of list) if (await upload(file)) n++;
    uploading = false;
    if (stopped) return;
    status(n ? `Uploaded ${n} file${n === 1 ? '' : 's'}.` : '', n === list.length ? '' : 'bad');
    load();
  }

  box.addEventListener('click', async e => {
    const b = e.target.closest('button');
    if (!b || b.disabled || !box.contains(b)) return;
    const entry = listing?.entries?.[Number(b.dataset.open ?? b.dataset.more ?? b.dataset.get ?? b.dataset.rename ?? b.dataset.move ?? b.dataset.delete)];
    if (b.dataset.root) {
      go(rootList.find(r => r.id === b.dataset.root), '');
    } else if (b.dataset.crumb != null) {
      go(root, crumbs(root.name, dir)[Number(b.dataset.crumb)].path);
    } else if (b.dataset.open != null && entry) {
      go(root, joinPath(dir, entry.name));
    } else if (b.dataset.more != null) {
      open = open === Number(b.dataset.more) ? -1 : Number(b.dataset.more);
      render();
    } else if (b.dataset.get != null && entry) {
      const r = await filesRequest('ticket', { root: root.id, path: joinPath(dir, entry.name) }, { method: 'POST' });
      if (r.status !== 200) { snackbar(r.data?.error || "Couldn't download that."); return; }
      const a = document.createElement('a');
      a.href = r.data.url;
      a.download = entry.name;
      a.hidden = true;
      document.body.append(a);
      a.click();
      a.remove();
    } else if (b.dataset.rename != null && entry) {
      const name = await askName({ title: `Rename ${entry.name}`, button: 'Rename', field: 'name', value: entry.name });
      if (name != null && name !== entry.name) change('rename', { path: joinPath(dir, entry.name), name }, `Renamed to ${name}.`);
    } else if (b.dataset.move != null && entry) {
      const to = await pickFolder(entry);
      if (!to || stopped) return;
      const where = [to.root.name, ...(to.dir ? to.dir.split('/') : [])].join('/');
      const yes = await ask({ title: `Move ${entry.name}?`, text: `Into ${where}. Moving to another drive copies it first, in the background.`, button: 'Move' });
      if (yes) {
        change('move', { path: joinPath(dir, entry.name), toRoot: to.root.id, to: to.dir }, `Moved ${entry.name} to ${where}.`,
          { action: 'move', target: entry.name });
      }
    } else if (b.dataset.delete != null && entry) {
      const yes = listing.inTrash
        ? await ask({ title: `Delete ${entry.name} for good?`, text: 'It is deleted from the drive and cannot be brought back.', button: 'Delete for good' })
        : await ask({ title: `Delete ${entry.name}?`, text: 'It goes to the trash, which keeps it until the trash is emptied. Move it back out to keep it.', button: 'Delete' });
      if (yes) change('delete', { path: joinPath(dir, entry.name) }, `${entry.name} is in the trash.`, { action: 'delete forever', target: entry.name });
    } else if (b.id === 'files-mkdir') {
      const name = await askName({ title: 'New folder', button: 'Make', field: 'name' });
      if (name != null) change('mkdir', { path: dir, name }, `Made ${name}.`);
    } else if (b.id === 'files-upload') {
      $f('#files-pick').click();
    } else if (b.id === 'files-empty') {
      const yes = await ask({ title: 'Empty the trash?', text: `Deletes the ${listing.total} item${listing.total === 1 ? '' : 's'} in it from the drive, for good.`, button: 'Empty trash' });
      if (yes) change('empty-trash', { path: dir }, 'The trash is empty.', { action: 'empty trash', target: `${root.name} trash` });
    } else if (b.id === 'files-more') {
      load(true);
    }
  });
  $f('#files-pick').onchange = e => { const list = [...e.target.files]; e.target.value = ''; uploadAll(list); };

  (async () => {
    const r = await filesRequest('roots', {});
    if (stopped) return;
    rootList = r.status === 200 ? r.data.roots : [];
    if (r.status !== 200) snackbar(r.data?.error || "Couldn't get the folders.");
    root = rootList[0] || null;
    load();
  })();

  return {
    stop() { stopped = true; },
    showJob(job) {
      const was = busyJob;
      busyJob = jobBusy(job);
      if (was !== busyJob && listing) render();
    },
    jobEnded(job) {
      if (!['move', 'delete forever', 'empty trash'].includes(job.action)) return;
      status(job.detail || '', job.state === 'failed' ? 'bad' : '');
      load();
    },
  };
}

if (typeof module !== 'undefined') {
  module.exports = { fileNameWhy, joinPath, crumbs, fileWhen, fileIcon, FILES_PIECE };
}
