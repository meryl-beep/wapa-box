// Accounts: a page for Jellyfin admins to manage who can use wapa-box, so nobody needs Jellyfin's
// own dashboard for it. Accounts are Jellyfin's: add and remove people, reset passwords, make
// someone an admin, switch an account off, and choose its libraries. On top of that, wapa-box
// keeps what each account may do with downloads (none, watch, or manage), which the server
// enforces for every request (access.sh), whatever app or browser it comes from. It also shows
// who has two-factor sign-in on, and switches it off for someone who lost their phone; lets a
// non-admin account sign in from outside without two-factor (listed at the bottom, so it isn't
// forgotten); and makes one-time setup links (security.js).

const DL_LEVELS = [['none', 'No downloads'], ['view', 'Watch only'], ['manage', 'Add and manage']];
const DL_LEVEL_HELP = {
  none: "Doesn't see the Downloads page.",
  view: 'Sees what is downloading, but cannot add, pause, or remove anything.',
  manage: 'Adds, pauses, and removes downloads, and changes limits.',
};
const hexId = id => String(id).replace(/-/g, '').toLowerCase();

// What this account may do: { admin, downloads }, from the server. Asked once per sign-in.
let meState = null;
function me(refresh = false) {
  if (!meState || refresh) {
    meState = fetch('/status/me', { headers: { Authorization: authHeader(session?.token) }, cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .catch(() => null)
      // An older install has no /status/me: fall back to what the pages find out themselves.
      .then(m => m || { admin: null, downloads: null });
  }
  return meState;
}

let accDialog = null;
function accDialogShow(html) {
  if (!accDialog) {
    accDialog = document.createElement('dialog');
    accDialog.className = 'request-dialog';
    accDialog.addEventListener('click', e => { if (e.target === accDialog) accDialog.close(); });
    document.body.append(accDialog);
  }
  accDialog.innerHTML = html;
  if (!accDialog.open) accDialog.showModal();
  return accDialog.querySelector('form');
}

async function accountsPage(view) {
  const head = `
    <p class="kicker">// Personnel · Access control</p>
    <h1 class="headline-large">Accounts</h1>`;
  const who = await me(true);
  const permsRes = await sysRequest('/status/system/perms');
  if (who.admin === false || permsRes.status === 401 || permsRes.status === 403) {
    view.innerHTML = `<div class="enter">${head}${emptyState('idcard', 'Accounts are for admins',
      'Ask whoever runs this server if you need something changed on your account.')}</div>`;
    return;
  }
  let perms = permsRes.status === 200 && permsRes.data ? permsRes.data : null;   // null: an older install without them
  let users = [];
  let folders = [];
  let signin = null;     // what the sign-in service says per account (signInUsers); null when it can't say
  let seerrOn = false;   // Jellyseerr is set up: its level is shown (seerrjobs.js)
  let stopped = false;

  view.innerHTML = `
    <div class="enter">
      ${head}
      <p class="body-medium muted">Everyone signs in to wapa-box with one of these accounts, on any device. What an account may do is checked on the server, so it holds in every app and browser.</p>
      <div class="actions">
        <button class="btn btn-filled state" type="button" id="acc-add"><span class="material-symbols-sharp" aria-hidden="true">person_add</span>Add an account</button>
      </div>
      <div class="acc-list" id="acc-list"></div>
      <section class="section" id="acc-without"></section>
      <section class="section" id="acc-default"></section>
    </div>`;

  const levelSelect = (id, value, label) => `
    <label class="select acc-level"><span class="visually-hidden">${esc(label)}</span>
      <select data-level="${esc(id)}" aria-label="${esc(label)}">
        ${DL_LEVELS.map(([v, t]) => `<option value="${v}" ${v === value ? 'selected' : ''}>${t}</option>`).join('')}
      </select>
    </label>`;

  function render() {
    // While there's no super admin yet, any admin here may make the first; after that, only one.
    const superLocked = !!signin?.super.size && !signin.super.has(hexId(session.userId));
    $('#acc-list').innerHTML = users.map(u => {
      const id = hexId(u.Id);
      const p = u.Policy || {};
      const self = u.Id === session.userId;
      const level = p.IsAdministrator ? 'manage' : (perms?.users?.[id] ?? perms?.default ?? 'none');
      const own = perms?.users?.[id] !== undefined;
      // Admins are never exempt (the service ignores it for them), so it's never shown for one.
      const exempt = !p.IsAdministrator && signin?.exempt.has(id);
      const tags = [
        p.IsAdministrator ? '<span class="status-tag inline">Admin</span>' : '',
        p.IsAdministrator && signin?.super.has(id) ? '<span class="status-tag inline">Super admin</span>' : '',
        p.IsDisabled ? '<span class="status-tag inline tone-bad">Switched off</span>' : '',
        signin?.twofa.has(id) ? '<span class="status-tag inline tone-wait">Two-factor</span>' : '',
        exempt ? '<span class="status-tag inline tone-bad">No two-factor</span>' : '',
        signin?.links[id] ? '<span class="status-tag inline tone-wait">Setup link out</span>' : '',
        self ? '<span class="status-tag inline tone-wait">You</span>' : '',
      ].join('');
      const libs = p.EnableAllFolders !== false ? 'All libraries'
        : `${(p.EnabledFolders || []).length} of ${folders.length} libraries`;
      return `
        <article class="acc-row" data-id="${esc(u.Id)}">
          <div class="acc-main">
            <span class="acc-pic" aria-hidden="true">${px('idcard')}</span>
            <div class="acc-text">
              <p class="title-medium">${esc(u.Name)} ${tags}</p>
              <p class="body-medium muted">${esc(libs)} · ${u.LastActivityDate ? `last here ${esc(ago(u.LastActivityDate))}` : 'has not signed in yet'}</p>
            </div>
          </div>
          <div class="acc-perm">
            <span class="label-medium muted">Downloads</span>
            ${p.IsAdministrator ? '<span class="body-medium">Add and manage (admins always can)</span>'
              : perms ? `${levelSelect(id, level, `Downloads for ${u.Name}`)}${own ? '' : '<span class="label-medium muted">the default</span>'}`
              : '<span class="body-medium muted">Not available on this install</span>'}
          </div>
          ${seerrOn ? `
          <div class="acc-perm">
            <span class="label-medium muted">Jellyseerr</span>
            ${seerrLevelCell(u, perms)}
          </div>` : ''}
          ${signin?.superKnown && p.IsAdministrator ? `
          <div class="acc-perm acc-super">
            <label class="season"><input type="checkbox" data-super="${esc(id)}" ${signin.super.has(id) ? 'checked' : ''} ${superLocked ? 'disabled' : ''}><span>Super admin</span><span class="support">${superLocked ? 'Only a super admin can change this.' : 'May use the System page and packages from outside, after signing in again with a two-factor code.'}</span></label>
          </div>` : ''}
          ${signin?.exemptKnown && !p.IsAdministrator ? `
          <div class="acc-perm acc-exempt">
            <label class="season"><input type="checkbox" data-exempt="${esc(id)}" ${exempt ? 'checked' : ''}><span>Allow sign-in without two-factor</span><span class="support">From outside the home network, a password alone signs in.</span></label>
          </div>` : ''}
          <div class="acc-acts">
            <button class="btn btn-tonal btn-small state" type="button" data-acc="password">Password</button>
            ${signin?.twofa.has(id) && !self ? '<button class="btn btn-tonal btn-small state" type="button" data-acc="twofa">Reset two-factor</button>' : ''}
            ${signin?.exemptKnown && !self ? '<button class="btn btn-tonal btn-small state" type="button" data-acc="setup">Setup link</button>' : ''}
            <button class="btn btn-tonal btn-small state" type="button" data-acc="libraries" ${p.IsAdministrator ? 'disabled title="Admins see every library"' : ''}>Libraries</button>
            <button class="btn btn-tonal btn-small state" type="button" data-acc="admin" ${self ? 'disabled title="You can\'t change your own admin rights"' : ''}>${p.IsAdministrator ? 'Remove admin' : 'Make admin'}</button>
            <button class="btn btn-tonal btn-small state" type="button" data-acc="disable" ${self ? 'disabled' : ''}>${p.IsDisabled ? 'Switch on' : 'Switch off'}</button>
            <button class="btn btn-tonal btn-small state" type="button" data-acc="remove" ${self ? 'disabled' : ''}>Remove</button>
          </div>
        </article>`;
    }).join('');
    // Who may sign in from outside without two-factor, always in view, so an exemption that
    // was only meant for a while isn't forgotten.
    const exempted = signin ? exemptNames(users, signin.exempt) : [];
    $('#acc-without').innerHTML = signin?.exemptKnown ? `
      ${heading('Without two-factor', 'idcard', 'Ausnahmen')}
      <p class="body-medium ${exempted.length ? '' : 'muted'}" id="acc-exempt-list">${esc(exemptSummary(exempted))}</p>
      ${signin.setupAvailable ? '' : '<p class="body-medium muted">Setup links need a Jellyfin API key on the server (the sign-in service\'s <code>WAPA_JF_KEY_FILE</code>); updating wapa-box (<code>sudo ./install.sh</code>) sets one up.</p>'}` : '';
    $('#acc-default').innerHTML = perms ? `
      ${heading('New accounts', 'download', 'Standard')}
      <div class="acc-perm acc-perm-wide">
        <span class="body-medium">Downloads for accounts with no setting of their own</span>
        ${levelSelect('default', perms.default, 'Downloads for accounts with no setting of their own')}
      </div>
      <p class="body-medium muted">${esc(DL_LEVEL_HELP[perms.default] || '')} Requests have their own permissions in Jellyseerr, and system updates are for admins.</p>` : '';
  }

  async function load() {
    [, users, folders, signin] = await Promise.all([
      seerrStatus().then(s => { seerrOn = !!s.ready; }),
      api('/Users', { track: false }),
      api('/Library/MediaFolders', { track: false }).then(r => r.Items || []).catch(() => []),
      signInUsers(),
    ]);
    users.sort((a, b) => a.Name.localeCompare(b.Name));
    if (!stopped) render();
  }
  const policy = (u, change) => api(`/Users/${u.Id}/Policy`, { method: 'POST', body: { ...u.Policy, ...change }, track: false });
  const done = async (fn, msg) => {
    try { await fn(); if (msg) snackbar(msg); } catch (err) { snackbar(`That didn't work: ${err.message}`); }
    await load().catch(() => {});
  };
  const admins = () => users.filter(u => u.Policy?.IsAdministrator && !u.Policy?.IsDisabled).length;

  // Signing in from outside without two-factor. Allowing it asks first; stopping it doesn't.
  const setExempt = async (u, on) => {
    const r = await exemptAccount(u.Id, on);
    if (r.status === 200) snackbar(on ? `${u.Name} can sign in from outside without two-factor` : `${u.Name} needs two-factor from outside again`);
    else if (r.data?.error === 'admin_account') snackbar('Admin accounts always need two-factor from outside.');
    else snackbar("That didn't save.");
    await load().catch(() => {});
  };
  view.addEventListener('change', e => {
    const box = e.target.closest('[data-exempt]');
    if (!box) return;
    const u = users.find(x => hexId(x.Id) === box.dataset.exempt);
    if (!u) return;
    if (!box.checked) { setExempt(u, false); return; }
    box.checked = false;    // until it's confirmed
    const form = accDialogShow(`
      <form method="dialog" class="request-panel">
        <div class="login-head" aria-hidden="true"><span>Personnel</span><span>Two-factor</span></div>
        <h2 class="headline-small">Let ${esc(u.Name)} sign in without two-factor?</h2>
        <p class="body-medium">From outside the home network, their password alone will sign in, so a guessed or leaked password is enough to get in. They still get the limits on wrong tries, and the account shows <b>No two-factor</b> until you switch this off.</p>
        <p class="body-medium muted">A setup link is usually better: it lets them set up two-factor from anywhere.</p>
        <div class="actions">
          <button class="btn btn-filled state" type="submit" value="allow">Allow</button>
          <button class="btn btn-tonal state" value="close">Cancel</button>
        </div>
      </form>`);
    form.onsubmit = ev => {
      if (ev.submitter?.value !== 'allow') return;
      ev.preventDefault();
      accDialog.close();
      setExempt(u, true);
    };
  });

  // Super admins: asks first, since it opens server tools from outside.
  const setSuper = async (u, on) => {
    const r = await superAccount(u.Id, on);
    if (r.status === 200) snackbar(on ? `${u.Name} is a super admin` : `${u.Name} is no longer a super admin`);
    else if (r.data?.error === 'not_admin') snackbar('Only admin accounts can be super admins.');
    else if (r.data?.error === 'not_super') snackbar('Only a super admin can change this.');
    else if (r.data?.error === 'home_only') snackbar('This can only be changed from home.');
    else snackbar("That didn't save.");
    await load().catch(() => {});
  };
  view.addEventListener('change', e => {
    const box = e.target.closest('[data-super]');
    if (!box) return;
    const u = users.find(x => hexId(x.Id) === box.dataset.super);
    if (!u) return;
    if (!box.checked) { setSuper(u, false); return; }
    box.checked = false;    // until it's confirmed
    const form = accDialogShow(`
      <form method="dialog" class="request-panel">
        <div class="login-head" aria-hidden="true"><span>Personnel</span><span>Super admin</span></div>
        <h2 class="headline-small">Make ${esc(u.Name)} a super admin?</h2>
        <p class="body-medium">Away from home, they can then use the System page (updates, Repair, restarts) and install or remove packages, after signing in again with their password and a two-factor code. It stays open for 20 minutes each time. Everything else in the server tools stays home-only.</p>
        <p class="body-medium muted">They need two-factor on. Only super admins can make or remove super admins, and only from home.</p>
        <div class="actions">
          <button class="btn btn-filled state" type="submit" value="allow">Make super admin</button>
          <button class="btn btn-tonal state" value="close">Cancel</button>
        </div>
      </form>`);
    form.onsubmit = ev => {
      if (ev.submitter?.value !== 'allow') return;
      ev.preventDefault();
      accDialog.close();
      setSuper(u, true);
    };
  });

  // Download levels.
  view.addEventListener('change', async e => {
    const sel = e.target.closest('[data-level]');
    if (!sel) return;
    const r = await sysRequest(`/status/system/perms/${sel.dataset.level}/${sel.value}`, 'POST');
    if (r.status === 200 && r.data) {
      perms = r.data;
      snackbar(sel.dataset.level === 'default' ? 'Default changed' : `Changed. ${DL_LEVEL_HELP[sel.value]}`);
    } else {
      snackbar(r.data?.error || "That didn't save.");
    }
    render();
  });

  // Jellyseerr levels (seerrjobs.js): Jellyseerr's own permission first, then wapa-box's.
  view.addEventListener('change', async e => {
    const sel = e.target.closest('[data-seerr-level]');
    if (!sel) return;
    const u = users.find(x => hexId(x.Id) === sel.dataset.seerrLevel);
    if (!u) return;
    sel.disabled = true;
    try {
      const r = await setSeerrLevel(u, sel.value);
      perms = r.perms;
      snackbar(r.message);
    } catch (err) {
      snackbar(err.message);
    }
    render();
  });

  // A one-time setup link: made after a confirmation, shown once, never kept in the page.
  function setupLinkDialog(u) {
    const id = hexId(u.Id);
    const head = '<div class="login-head" aria-hidden="true"><span>Personnel</span><span>Setup link</span></div>';
    if (!signin?.setupAvailable) {
      accDialogShow(`
        <form method="dialog" class="request-panel">${head}
          <h2 class="headline-small">Setup links aren't available</h2>
          <p class="body-medium">To set a password for someone, the sign-in service needs a Jellyfin API key, and this server doesn't have one set up (<code>WAPA_JF_KEY_FILE</code>). Updating wapa-box (<code>sudo ./install.sh</code>) sets it up.</p>
          <div class="actions"><button class="btn btn-tonal state" value="close">Close</button></div>
        </form>`);
      return;
    }
    const out = signin.links[id];
    const form = accDialogShow(`
      <form method="dialog" class="request-panel">${head}
        <h2 class="headline-small">Setup link for ${esc(u.Name)}</h2>
        <p class="body-medium">Whoever opens the link sets a new password for this account and adds wapa-box to an authenticator app, from anywhere. It works once and lasts 48 hours. Send it to ${esc(u.Name)} only, somewhere private.</p>
        ${out ? `<p class="body-medium muted">A link made earlier works until ${esc(new Date(out * 1000).toLocaleString())}. A new one replaces it.</p>` : ''}
        <div class="actions">
          <button class="btn btn-filled state" type="submit" value="make">${out ? 'Make a new link' : 'Make link'}</button>
          ${out ? '<button class="btn btn-tonal state" type="submit" value="cancel">Cancel the old link</button>' : ''}
          <button class="btn btn-tonal state" value="close">Close</button>
        </div>
      </form>`);
    form.onsubmit = async ev => {
      const what = ev.submitter?.value;
      if (what !== 'make' && what !== 'cancel') return;
      ev.preventDefault();
      if (what === 'cancel') {
        accDialog.close();
        done(async () => { if ((await cancelSetupLink(u.Id)).status !== 204) throw new Error('the sign-in service refused'); }, `The setup link for ${u.Name} no longer works`);
        return;
      }
      const r = await newSetupLink(u.Id);
      if (r.status !== 200 || !r.data?.token) {
        snackbar(r.data?.error === 'setup_unavailable' ? "Setup links aren't working: the server's Jellyfin API key is missing or refused." : "Couldn't make a link.");
        return;
      }
      const url = setupUrl(location.href, r.data.token);
      accDialogShow(`
        <form method="dialog" class="request-panel">${head}
          <h2 class="headline-small">Setup link for ${esc(u.Name)}</h2>
          <p class="body-medium">Copy it now: <b>it isn't shown again.</b> It works once, until ${esc(new Date(r.data.expires * 1000).toLocaleString())}.</p>
          <p class="sec-key"><code id="acc-setup-url">${esc(url)}</code></p>
          <div class="actions">
            <button class="btn btn-filled state" type="button" id="acc-setup-copy">Copy link</button>
            <button class="btn btn-tonal state" value="close">Done</button>
          </div>
        </form>`);
      $('#acc-setup-copy').onclick = () => copyText(url, 'Setup link copied.');
      // Closed means gone: the link doesn't stay behind in the page.
      accDialog.addEventListener('close', () => { accDialog.innerHTML = ''; }, { once: true });
      load().catch(() => {});
    };
  }

  $('#acc-add').onclick = () => {
    const form = accDialogShow(`
      <form method="dialog" class="request-panel">
        <div class="login-head" aria-hidden="true"><span>Personnel</span><span>New account</span></div>
        <h2 class="headline-small">Add an account</h2>
        <label class="field"><span>Name</span><input name="name" required autocomplete="off" maxlength="60"></label>
        <label class="field"><span>Password</span><input name="pw" type="password" required autocomplete="new-password" minlength="4"></label>
        <label class="field"><span>Password again</span><input name="pw2" type="password" required autocomplete="new-password"></label>
        <p class="body-medium muted">They sign in with this name and password, and start with ${esc((DL_LEVELS.find(([v]) => v === (perms?.default || 'none')) || [])[1]?.toLowerCase() || 'no downloads')} for downloads.</p>
        <div class="actions">
          <button class="btn btn-filled state" type="submit" value="add">Add</button>
          <button class="btn btn-tonal state" value="close" formnovalidate>Cancel</button>
        </div>
      </form>`);
    form.onsubmit = e => {
      if (e.submitter?.value !== 'add') return;
      e.preventDefault();
      if (form.pw.value !== form.pw2.value) { snackbar("Those passwords don't match."); return; }
      const name = form.name.value.trim();
      if (users.some(u => u.Name.toLowerCase() === name.toLowerCase())) { snackbar('There is already an account with that name.'); return; }
      accDialog.close();
      done(() => api('/Users/New', { method: 'POST', body: { Name: name, Password: form.pw.value }, track: false }), `Added ${name}`);
    };
  };

  $('#acc-list').addEventListener('click', e => {
    const b = e.target.closest('[data-acc]');
    const u = b && users.find(x => x.Id === b.closest('.acc-row').dataset.id);
    if (!u || b.disabled) return;
    const act = b.dataset.acc;
    const p = u.Policy || {};
    if (act === 'password') {
      const form = accDialogShow(`
        <form method="dialog" class="request-panel">
          <div class="login-head" aria-hidden="true"><span>Personnel</span><span>Password</span></div>
          <h2 class="headline-small">New password for ${esc(u.Name)}</h2>
          <label class="field"><span>New password</span><input name="pw" type="password" required autocomplete="new-password" minlength="4"></label>
          <label class="field"><span>Again</span><input name="pw2" type="password" required autocomplete="new-password"></label>
          <div class="actions">
            <button class="btn btn-filled state" type="submit" value="set">Set password</button>
            <button class="btn btn-tonal state" value="close" formnovalidate>Cancel</button>
          </div>
        </form>`);
      form.onsubmit = ev => {
        if (ev.submitter?.value !== 'set') return;
        ev.preventDefault();
        if (form.pw.value !== form.pw2.value) { snackbar("Those passwords don't match."); return; }
        accDialog.close();
        done(() => api(`/Users/Password?userId=${u.Id}`, { method: 'POST', body: { NewPw: form.pw.value }, track: false }), `Password changed for ${u.Name}`);
      };
    } else if (act === 'setup') {
      setupLinkDialog(u);
    } else if (act === 'twofa') {
      const form = accDialogShow(`
        <form method="dialog" class="request-panel">
          <div class="login-head" aria-hidden="true"><span>Personnel</span><span>Two-factor</span></div>
          <h2 class="headline-small">Reset two-factor for ${esc(u.Name)}?</h2>
          <p class="body-medium">For someone who lost their phone and their recovery codes. Two-factor is switched off for this account, so the password alone signs in until they set it up again in Settings. Make sure it's really them asking.</p>
          <div class="actions">
            <button class="btn btn-filled state" type="submit" value="reset">Reset two-factor</button>
            <button class="btn btn-tonal state" value="close">Cancel</button>
          </div>
        </form>`);
      form.onsubmit = ev => {
        if (ev.submitter?.value !== 'reset') return;
        ev.preventDefault();
        accDialog.close();
        done(async () => { if (!await twoFactorReset(u.Id)) throw new Error('the sign-in service refused'); }, `Two-factor is off for ${u.Name}`);
      };
    } else if (act === 'libraries') {
      const all = p.EnableAllFolders !== false;
      const on = new Set(p.EnabledFolders || []);
      const form = accDialogShow(`
        <form method="dialog" class="request-panel">
          <div class="login-head" aria-hidden="true"><span>Personnel</span><span>Libraries</span></div>
          <h2 class="headline-small">Libraries for ${esc(u.Name)}</h2>
          <label class="season"><input type="checkbox" name="all" ${all ? 'checked' : ''}><span>All libraries</span><span class="support">Including ones added later.</span></label>
          <div class="acc-folders">
            ${folders.map(f => `<label class="season"><input type="checkbox" name="f" value="${esc(f.Id)}" ${all || on.has(f.Id) ? 'checked' : ''}><span>${esc(f.Name)}</span></label>`).join('')}
          </div>
          <div class="actions">
            <button class="btn btn-filled state" type="submit" value="save">Save</button>
            <button class="btn btn-tonal state" value="close">Cancel</button>
          </div>
        </form>`);
      const sync = () => form.querySelectorAll('[name="f"]').forEach(c => { c.disabled = form.all.checked; if (form.all.checked) c.checked = true; });
      form.all.onchange = sync;
      sync();
      form.onsubmit = ev => {
        if (ev.submitter?.value !== 'save') return;
        ev.preventDefault();
        const picked = [...form.querySelectorAll('[name="f"]:checked')].map(c => c.value);
        accDialog.close();
        done(() => policy(u, { EnableAllFolders: form.all.checked, EnabledFolders: form.all.checked ? [] : picked }), `Libraries changed for ${u.Name}`);
      };
    } else if (act === 'admin') {
      if (p.IsAdministrator && admins() <= 1) { snackbar('This is the only admin. Make someone else an admin first.'); return; }
      done(() => policy(u, { IsAdministrator: !p.IsAdministrator }), p.IsAdministrator ? `${u.Name} is no longer an admin` : `${u.Name} is now an admin`);
    } else if (act === 'disable') {
      if (!p.IsDisabled && p.IsAdministrator && admins() <= 1) { snackbar('This is the only admin, so it stays on.'); return; }
      done(() => policy(u, { IsDisabled: !p.IsDisabled }), p.IsDisabled ? `${u.Name} can sign in again` : `${u.Name} can no longer sign in`);
    } else if (act === 'remove') {
      if (p.IsAdministrator && admins() <= 1) { snackbar('This is the only admin, so it stays.'); return; }
      const form = accDialogShow(`
        <form method="dialog" class="request-panel">
          <div class="login-head" aria-hidden="true"><span>Personnel</span><span>Remove</span></div>
          <h2 class="headline-small">Remove ${esc(u.Name)}?</h2>
          <p class="body-medium">Their watch history and favorites go with the account, and can't be brought back. To stop someone signing in for a while, switch the account off instead.</p>
          <div class="actions">
            <button class="btn btn-filled state" type="submit" value="remove">Remove</button>
            <button class="btn btn-tonal state" value="close">Cancel</button>
          </div>
        </form>`);
      form.onsubmit = ev => {
        if (ev.submitter?.value !== 'remove') return;
        ev.preventDefault();
        accDialog.close();
        done(() => api(`/Users/${u.Id}`, { method: 'DELETE', track: false }), `Removed ${u.Name}`);
      };
    }
  });

  cleanup = () => { stopped = true; accDialog?.close(); };
  await load();
}
