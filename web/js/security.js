// Sign-in security: two-factor sign-in (a code from an authenticator app, or a recovery code)
// and QR login. The codes are checked by the sign-in service behind /auth/ (auth/wapa-auth.py);
// this file is its pages: the settings section, the admin's reset, exemptions and setup links,
// the "sign in a new device" page, and the page a setup link opens. QR login is Jellyfin's
// Quick Connect, reached through /jf/ like everything else.

const QUICK_POLL_MS = 2000;     // how often a waiting device asks whether it was approved
const QUICK_CODE_LENGTH = 6;    // Jellyfin's Quick Connect codes are six digits
const QR_QUIET = 4;             // empty modules around a QR code, which scanners need

// ---------- Helpers (no page needed; tests/security.test.js) ----------

// The QR encoder (web/vendor/qrcode): a global in the browser, a module in the unit tests.
const qrEncoder = () => globalThis.qrcode || require('../vendor/qrcode/qrcode.js');

// The modules of a QR code for text, as rows of booleans (true is a dark module).
function qrMatrix(text) {
  const q = qrEncoder()(0, 'M');    // 0: the smallest size the text fits in
  q.addData(text);
  q.make();
  const n = q.getModuleCount();
  return Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => q.isDark(r, c)));
}

// A QR code as inline SVG: dark modules on a light square with the quiet zone included, so it
// reads the same on any page background. Each run of dark modules in a row is one rectangle.
function qrSvg(text, { light = '#ffffff', dark = '#000000' } = {}) {
  const rows = qrMatrix(text);
  const size = rows.length + QR_QUIET * 2;
  let d = '';
  rows.forEach((row, r) => {
    for (let c = 0; c < row.length; c++) {
      if (!row[c]) continue;
      let n = 1;
      while (row[c + n]) n++;
      d += `M${c + QR_QUIET},${r + QR_QUIET}h${n}v1h-${n}z`;
      c += n;
    }
  });
  return `<svg class="qr" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" role="img" aria-label="QR code" focusable="false">`
    + `<rect width="${size}" height="${size}" fill="${light}"/><path d="${d}" fill="${dark}"/></svg>`;
}

// A typed Quick Connect code without its spaces: six digits, or '' when it can't be one.
function quickCode(typed) {
  const digits = String(typed ?? '').replace(/[\s-]/g, '');
  return new RegExp(`^\\d{${QUICK_CODE_LENGTH}}$`).test(digits) ? digits : '';
}

// The code in #/link?code=123456, or ''.
const linkCode = query => quickCode(new URLSearchParams(query || '').get('code'));

// The address a QR code on the sign-in screen holds. page is where wapa-box is served from.
const linkUrl = (page, code) => `${String(page).split(/[?#]/)[0]}#/link?code=${code}`;

// The address a one-time setup link opens (#/setup/<token>), and the token taken back out of
// it: '' when it can't be one (the service makes them 43 characters, secrets.token_urlsafe(32)).
const setupUrl = (page, token) => `${String(page).split(/[?#]/)[0]}#/setup/${token}`;
const setupToken = typed => (/^[A-Za-z0-9_-]{43}$/.test(String(typed ?? '')) ? String(typed) : '');
const SETUP_MIN_PASSWORD = 10;  // as the sign-in service checks it

// "123 456", easier to read across a room and to type.
const spacedCode = code => String(code).replace(/(\d{3})(?=\d)/g, '$1 ');
// An authenticator key in groups of four, for typing it into the app by hand.
const spacedKey = secret => String(secret).replace(/(.{4})(?=.)/g, '$1 ');

function waitText(seconds) {
  const s = Math.max(1, Math.round(+seconds || 60));
  if (s < 90) return `Too many tries. Wait ${s < 50 ? `${s} seconds` : 'a minute'}, then try again.`;
  return `Too many tries. Wait ${Math.ceil(s / 60)} minutes, then try again.`;
}

// What to tell someone when signing in or checking a code fails. err has .code (what the
// sign-in service answered) and .retryAfter.
function signInMessage(err) {
  switch (err?.code) {
    case 'bad_login': return 'Wrong username or password.';
    case 'code_required': return 'This account needs a code as well.';
    case 'bad_code': return "That code didn't match. Codes change every 30 seconds and work once: wait for the next one and try again.";
    case 'slow_down': return waitText(err.retryAfter);
    case 'twofactor_required': return "Signing in from outside your home network needs two-factor. Turn it on in Settings while you're at home, or use the setup link you were sent.";
    case 'https_required': return 'This server only takes sign-ins over a secure address. Open it with https:// and try again.';
    default: return 'Could not reach the server.';
  }
}

// What to tell someone on a setup link's page when the service turns it down. r is
// { status, data } from authRequest.
function setupMessage(r) {
  switch (r?.data?.error) {
    case 'bad_link': return "This link isn't valid any more. Ask whoever runs this server for a new one.";
    case 'setup_unavailable': return "Setup links aren't working on this server right now. Ask whoever runs it.";
    case 'weak_password': return `Use a password of at least ${+r.data.minLength || SETUP_MIN_PASSWORD} characters.`;
    case 'no_setup': return 'That took too long. Reload this page for a new key, and scan it again.';
    case 'https_required':
    case 'bad_code':
    case 'slow_down': return signInMessage({ code: r.data.error, retryAfter: r.data.retryAfter });
    default: return r?.status === 0 ? 'Could not reach the server.' : "That didn't work. Try again in a moment.";
  }
}

// The line the Accounts page shows about exemptions, so nobody forgets one is there. names:
// the accounts allowed to sign in from outside without two-factor.
function exemptSummary(names) {
  if (!names.length) return 'Every account needs two-factor to sign in from outside the home network.';
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return `${list} ${names.length === 1 ? 'signs' : 'sign'} in from outside with a password alone. Switch it off on each account once ${names.length === 1 ? 'it has' : 'they have'} two-factor.`;
}

// The names of the accounts that may sign in from outside without two-factor. users: Jellyfin's
// accounts; exempt: the set of ids the sign-in service exempts (written without dashes). Admins
// are never exempt (the service ignores it for them), so one is never named.
function exemptNames(users, exempt) {
  return users.filter(u => !u.Policy?.IsAdministrator && exempt.has(String(u.Id).replace(/-/g, '').toLowerCase())).map(u => u.Name);
}

// The same, as the one line the System page shows beside Jellyfin's lockdown.
function exemptLine(names) {
  return names.length ? `Sign in without two-factor: ${names.join(', ')}` : 'Every account needs two-factor from outside.';
}

// The warning Settings shows an admin who doesn't have two-factor on, or ''. Signing in isn't
// refused for it; the warning stays until they turn it on.
function adminWarning(status) {
  return status?.admin === true && !status.enabled
    ? 'Admin accounts should have two-factor on: an admin can change every account on this server, so a guessed password does the most harm here.'
    : '';
}

// Why the System page or packages can't be used away from home, from /auth/remote's answer, or
// null when they can (at home, open now, or not an admin: the pages' own checks say that).
// unlock: offer the second sign-in.
function remoteGate(state) {
  if (!state || state.home || !state.admin) return null;
  if (!state.super) {
    return { icon: 'wrench', title: 'This works from home only',
      text: 'Super admins can use the System page and packages from outside, after signing in again. A super admin at home can make you one on the Accounts page.' };
  }
  if (!state.twofactor) {
    return { icon: 'idcard', title: 'Turn on two-factor first', link: true,
      text: 'Using the server tools from outside needs two-factor on your account. Turn it on in Settings, under Sign-in security.' };
  }
  if (state.left > 0) return null;
  return { icon: 'idcard', title: 'Sign in again to use this from outside', unlock: true,
    text: "You're away from home, so the System page and packages need your password and a two-factor code again. They stay open for 20 minutes, on this device only." };
}

// "Open from outside for 14 more minutes", from the seconds left.
function remoteLeftText(left) {
  const m = Math.max(1, Math.ceil(left / 60));
  return `Open from outside for ${m} more minute${m === 1 ? '' : 's'}`;
}

// What to say when the second sign-in didn't work.
function remoteUnlockMessage(r) {
  switch (r?.data?.error) {
    case 'bad_login': return "That password isn't right.";
    case 'bad_code': return "That code isn't right, or it was used already. Wait for the next code in your app and try that.";
    case 'slow_down': return waitText(r.data.retryAfter);
    case 'not_super': return 'Only super admins can use the server tools from outside.';
    case 'twofactor_off': return 'Turn on two-factor first, in Settings.';
    case 'https_required': return 'This needs the secure (https) address.';
    default: return r?.status === 0 ? 'Could not reach the server.' : "That didn't work. Try again in a moment.";
  }
}

if (typeof module !== 'undefined') {
  module.exports = { qrMatrix, qrSvg, quickCode, linkCode, linkUrl, setupUrl, setupToken, spacedCode, spacedKey, waitText, signInMessage, setupMessage, exemptSummary, exemptNames, exemptLine, adminWarning, remoteGate, remoteLeftText, remoteUnlockMessage, QR_QUIET };
}

// ---------- Requests ----------

// A request to the sign-in service or to Quick Connect: { status, data }. Unlike api(), an
// answer of 401 doesn't end the session, because here it can also mean "Quick Connect is off".
async function authRequest(path, method = 'GET', body) {
  const headers = { Authorization: authHeader(session?.token) };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, cache: 'no-store' }).catch(() => null);
  if (!res) return { status: 0, data: null };
  const text = await res.text().catch(() => '');
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch {}
  // An older install has no sign-in service: nginx answers /auth/ with the app's own page, or
  // 405 for a POST to it. Both count as "not there".
  if (path.startsWith('/auth/') && (res.status === 405 || (res.status === 200 && data === null))) return { status: 404, data: null };
  return { status: res.status, data };
}

// The QR code in the theme's own colors when they'd scan (dark on light, with enough contrast),
// else black on white. Phone cameras read a light code on a dark ground badly, so the darker
// color always draws the modules.
function qrThemed(text) {
  const c = themeColors();
  const [dark, light] = luminance(c.bg) < luminance(c.text) ? [c.bg, c.text] : [c.text, c.bg];
  return contrast(dark, light) >= 7 ? qrSvg(text, { dark, light }) : qrSvg(text);
}

async function copyText(text, done) {
  try {
    await navigator.clipboard.writeText(text);
    snackbar(done);
  } catch {
    // The Clipboard API needs HTTPS or localhost.
    snackbar("Couldn't copy here; select the text and copy it.");
  }
}

// ---------- QR sign-in on a new device ----------

// Asks Jellyfin for a Quick Connect code and waits for a signed-in device to approve it.
// show is called with { state: 'waiting', code } once there is a code to show, then with
// 'done' (signed in; the session is set), 'off' (Quick Connect is switched off), 'expired'
// (nobody approved in time), or 'error'. Returns a function that stops the waiting.
function quickSignIn(show) {
  let stopped = false;
  let timer = null;
  const end = state => { if (!stopped) { stopped = true; show({ state }); } };
  const poll = async secret => {
    const r = await authRequest(`/jf/QuickConnect/Connect?secret=${encodeURIComponent(secret)}`);
    if (stopped) return;
    if (r.status === 404) return end('expired');
    if (r.status === 401) return end('off');
    if (r.status === 200 && r.data?.Authenticated) {
      const done = await authRequest('/jf/Users/AuthenticateWithQuickConnect', 'POST', { Secret: secret });
      if (stopped) return;
      if (done.status !== 200 || !done.data?.AccessToken) return end('error');
      startSession(done.data);
      return end('done');
    }
    // Not approved yet, or a request got lost: ask again.
    timer = setTimeout(poll, QUICK_POLL_MS, secret);
  };
  (async () => {
    const start = await authRequest('/jf/QuickConnect/Initiate', 'POST');
    if (stopped) return;
    if (start.status === 401) return end('off');
    if (start.status !== 200 || !start.data?.Secret) return end('error');
    show({ state: 'waiting', code: start.data.Code });
    timer = setTimeout(poll, QUICK_POLL_MS, start.data.Secret);
  })();
  return () => { stopped = true; clearTimeout(timer); };
}

// ---------- #/link: approve a new device from one that's signed in ----------

async function linkPage(view, query) {
  const code = linkCode(query);
  const typed = new URLSearchParams(query).get('code') || '';
  view.innerHTML = `
    <div class="enter link-page">
      <p class="kicker">// Access · New device</p>
      <h1 class="headline-large">${code ? 'Sign in a new device?' : 'Sign in another device'}</h1>
      ${code ? `
        <div class="sys-box link-box">
          <div class="login-head" aria-hidden="true"><span>Quick connect</span><span>Awaiting approval</span></div>
          <p class="body-medium">The device showing this code will be signed in as <b>${esc(session.name)}</b>, without a password.</p>
          <p class="quick-code" aria-label="Code ${esc(code.split('').join(' '))}">${esc(spacedCode(code))}</p>
          <p class="body-medium muted">Approve only if the code is on a screen in front of you. If someone sent you this link or the code, cancel.</p>
          <p class="error-text" id="link-err" role="alert"></p>
          <div class="actions">
            <button class="btn btn-filled btn-large state" type="button" id="link-approve">Approve</button>
            <button class="btn btn-tonal btn-large state" type="button" id="link-cancel">Cancel</button>
          </div>
        </div>` : `
        <p class="body-medium muted">On the new device, open wapa-box and choose <b>Sign in with a QR code</b>. Scan the QR code with this device's camera, or type the six-digit code it shows.</p>`}
      <form class="link-manual" id="link-manual">
        <label class="field">
          <span>${code ? 'A different code' : 'Code on the new device'}</span>
          <input name="code" inputmode="numeric" autocomplete="off" maxlength="9" placeholder="000 000" value="${code ? '' : esc(typed)}">
        </label>
        <p class="error-text" id="manual-err" role="alert">${typed && !code ? 'That is not a six-digit code.' : ''}</p>
        <div class="actions"><button class="btn btn-tonal state" type="submit">Continue</button></div>
      </form>
    </div>`;

  $('#link-manual').onsubmit = e => {
    e.preventDefault();
    const next = quickCode(e.target.code.value);
    if (!next) { $('#manual-err').textContent = 'Type the six digits shown on the new device.'; return; }
    location.hash = `#/link?code=${next}`;
  };
  if (!code) return;

  const leave = () => { if (routeCount > 1) history.back(); else location.hash = '#/'; };
  $('#link-cancel').onclick = leave;
  $('#link-approve').onclick = async () => {
    const btn = $('#link-approve');
    const err = $('#link-err');
    btn.disabled = true;
    err.textContent = '';
    const enabled = await authRequest('/jf/QuickConnect/Enabled');
    let r = { status: 401 };
    if (enabled.data !== false) r = await authRequest(`/jf/QuickConnect/Authorize?code=${code}`, 'POST');
    if (!btn.isConnected) return;               // left the page meanwhile
    if (r.status === 200 && r.data !== false) {
      view.querySelector('.link-box').innerHTML = `
        <div class="login-head" aria-hidden="true"><span>Quick connect</span><span>Approved</span></div>
        ${emptyState('antenna', 'Approved', 'The new device signs in within a few seconds.')}
        <div class="actions"><a class="btn btn-filled state" href="#/">Done</a></div>`;
      $('#link-manual').hidden = true;
      return;
    }
    btn.disabled = false;
    if (enabled.data === false) err.textContent = 'QR login is switched off on this server. Whoever runs it can turn on Quick Connect in Jellyfin.';
    else if (r.status === 401) { logout(); route(); }
    else if (r.status === 404) err.textContent = "No device is waiting with that code. Codes last ten minutes; check the digits, or get a new code on the device.";
    else if (r.status === 0) err.textContent = 'Could not reach the server.';
    else err.textContent = "That didn't work. Get a new code on the device and try again.";
  };
}

// ---------- Settings → Sign-in security ----------

// A dialog like the Accounts page's, but a click beside it doesn't close it: one of its steps
// shows recovery codes that can't be shown again.
let secDialog = null;
function secDialogShow(html) {
  if (!secDialog) {
    secDialog = document.createElement('dialog');
    secDialog.className = 'request-dialog';
    document.body.append(secDialog);
    // Closed means gone: the key and the recovery codes don't stay behind in the page.
    secDialog.addEventListener('close', () => { secDialog.innerHTML = ''; });
    window.addEventListener('hashchange', () => secDialog.close());
  }
  secDialog.innerHTML = html;
  if (!secDialog.open) secDialog.showModal();
  return secDialog.querySelector('form');
}

// What to say when the service turns a code down (enable, disable).
const codeProblem = r => (r.status === 429 ? waitText(r.data?.retryAfter)
  : r.data?.error === 'bad_code' ? signInMessage({ code: 'bad_code' })
  : r.status === 401 ? 'Your session ended. Sign in again.'
  : "That didn't work. Try again in a moment.");

async function renderSecuritySettings(el) {
  const other = `<a class="btn btn-tonal state" href="#/link" id="sec-link">Sign in another device</a>`;
  const r = await authRequest('/auth/2fa');
  if (!el.isConnected) return;
  if (r.status !== 200 || !r.data) {
    el.innerHTML = `
      <p class="body-medium muted">${r.status === 404
        ? "Two-factor sign-in isn't set up on this server. Updating wapa-box (<code>sudo ./install.sh</code>) adds it."
        : "The sign-in service isn't answering, so two-factor can't be changed right now."}</p>
      <div class="actions">${other}</div>`;
    return;
  }
  const { enabled, recoveryLeft } = r.data;
  const warning = adminWarning(r.data);
  el.innerHTML = `
    ${warning ? `<p class="error-text" id="sec-admin-warn" role="status">${esc(warning)}</p>` : ''}
    <dl class="facts">
      <dt>Two-factor</dt><dd id="sec-state">${enabled ? 'on' : 'off'}</dd>
      ${enabled ? `<dt>Recovery codes</dt><dd id="sec-left">${+recoveryLeft} left</dd>` : ''}
    </dl>
    <p class="body-medium muted">${enabled
      ? `Signing in asks for your password and then a code from your authenticator app.${recoveryLeft <= 2 ? ' You are nearly out of recovery codes: turn two-factor off and on again for a fresh set.' : ''}`
      : 'With two-factor on, signing in asks for your password and then a six-digit code from an authenticator app on your phone, so a guessed password is not enough.'}
      It covers wapa-box; whoever runs the server decides whether Jellyfin's own page stays reachable.</p>
    <div class="actions">
      <button class="btn ${enabled ? 'btn-tonal' : 'btn-filled'} state" type="button" id="sec-toggle">${enabled ? 'Turn off two-factor' : 'Turn on two-factor'}</button>
      ${other}
    </div>`;
  $('#sec-toggle').onclick = () => (enabled ? twoFactorOff(el) : twoFactorOn(el));
}

// Turning it on: show the key (as a QR code and as text), check one code, show the recovery codes.
async function twoFactorOn(el) {
  const setup = await authRequest('/auth/2fa/setup', 'POST');
  if (setup.status !== 200 || !setup.data?.secret) { snackbar(codeProblem(setup)); return; }
  const { secret, uri } = setup.data;
  const form = secDialogShow(`
    <form method="dialog" class="request-panel">
      <div class="login-head" aria-hidden="true"><span>Access</span><span>Two-factor</span></div>
      <h2 class="headline-small">Turn on two-factor</h2>
      <p class="body-medium">1. Scan this with an authenticator app on your phone (Aegis, Google Authenticator, a password manager), or type the key into it.</p>
      <div class="qr-box">${qrThemed(uri)}</div>
      <p class="sec-key"><span class="label-medium muted">Key</span> <code id="sec-secret">${esc(spacedKey(secret))}</code>
        <button class="btn btn-tonal btn-small state" type="button" id="sec-copy-key">Copy</button></p>
      <p class="body-medium">2. Type the six-digit code the app shows now.</p>
      <label class="field"><span>Code</span><input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="9" required></label>
      <p class="error-text" id="sec-err" role="alert"></p>
      <div class="actions">
        <button class="btn btn-filled state" type="submit" value="on">Turn on</button>
        <button class="btn btn-tonal state" value="close" formnovalidate>Cancel</button>
      </div>
    </form>`);
  form.querySelector('#sec-copy-key').onclick = () => copyText(secret, 'Key copied.');
  form.code.focus();
  form.onsubmit = async e => {
    if (e.submitter?.value !== 'on') return;
    e.preventDefault();
    const r = await authRequest('/auth/2fa/enable', 'POST', { Code: form.code.value });
    if (r.status !== 200 || !Array.isArray(r.data?.recoveryCodes)) {
      form.querySelector('#sec-err').textContent = r.data?.error === 'no_setup'
        ? 'That took too long. Close this and start again.' : codeProblem(r);
      form.code.select();
      return;
    }
    recoveryStep(r.data.recoveryCodes);
    renderSecuritySettings(el);
  };
}

// The recovery codes, shown this once. Escape doesn't close it; the button does.
function recoveryStep(codes) {
  const form = secDialogShow(`
    <form method="dialog" class="request-panel">
      <div class="login-head" aria-hidden="true"><span>Access</span><span>Recovery codes</span></div>
      <h2 class="headline-small">Two-factor is on</h2>
      <p class="body-medium">Save these recovery codes somewhere that isn't your phone. Each one signs you in once, in place of a code, if the phone is lost or broken. <b>They are not shown again.</b></p>
      <ol class="recovery-codes" id="sec-recovery">${codes.map(c => `<li><code>${esc(c)}</code></li>`).join('')}</ol>
      <div class="actions">
        <button class="btn btn-tonal state" type="button" id="sec-copy-codes">Copy codes</button>
        <button class="btn btn-filled state" type="submit" value="close">I've saved them</button>
      </div>
    </form>`);
  const keepOpen = e => e.preventDefault();
  secDialog.addEventListener('cancel', keepOpen);
  secDialog.addEventListener('close', () => secDialog.removeEventListener('cancel', keepOpen), { once: true });
  form.querySelector('#sec-copy-codes').onclick = () => copyText(codes.join('\n'), 'Recovery codes copied.');
}

function twoFactorOff(el) {
  const form = secDialogShow(`
    <form method="dialog" class="request-panel">
      <div class="login-head" aria-hidden="true"><span>Access</span><span>Two-factor</span></div>
      <h2 class="headline-small">Turn off two-factor?</h2>
      <p class="body-medium">After this, your password alone signs you in. Type a code from your authenticator app, or one of your recovery codes, to confirm.</p>
      <label class="field"><span>Code or recovery code</span><input name="code" autocomplete="one-time-code" autocapitalize="none" spellcheck="false" maxlength="40" required></label>
      <p class="error-text" id="sec-err" role="alert"></p>
      <div class="actions">
        <button class="btn btn-filled state" type="submit" value="off">Turn off</button>
        <button class="btn btn-tonal state" value="close" formnovalidate>Cancel</button>
      </div>
    </form>`);
  form.code.focus();
  form.onsubmit = async e => {
    if (e.submitter?.value !== 'off') return;
    e.preventDefault();
    const r = await authRequest('/auth/2fa/disable', 'POST', { Code: form.code.value });
    if (r.status !== 204 && r.status !== 200) {
      form.querySelector('#sec-err').textContent = codeProblem(r);
      form.code.select();
      return;
    }
    secDialog.close();
    snackbar('Two-factor is off.');
    renderSecuritySettings(el);
  };
}

// ---------- Accounts page ----------

// What the sign-in service knows about every account, for admins: { twofa (ids with two-factor
// on), exempt (ids allowed to sign in from outside without it), links ({ id: expires } of the
// setup links still out), setupAvailable (whether setup links can be made) }, or null when the
// server can't say. An older service only sends the two-factor list.
async function signInUsers() {
  const r = await authRequest('/auth/2fa/users');
  if (r.status !== 200 || !Array.isArray(r.data?.users)) return null;
  return {
    twofa: new Set(r.data.users),
    exempt: new Set(Array.isArray(r.data.exempt) ? r.data.exempt : []),
    links: r.data.setupLinks && typeof r.data.setupLinks === 'object' ? r.data.setupLinks : {},
    setupAvailable: r.data.setupAvailable === true,
    exemptKnown: Array.isArray(r.data.exempt),
    super: new Set(Array.isArray(r.data.super) ? r.data.super : []),
    superKnown: Array.isArray(r.data.super),
  };
}

// Super admins: admins who may use the System page and packages from outside, after signing in
// again there (password and code), for 20 minutes at a time. Made at home, by a super admin.
const superAccount = (userId, on) => authRequest(`/auth/super/${authId(userId)}`, 'POST', { On: on });
// { home, admin, super, twofactor, anySuper, left } for this sign-in, or null (an older install).
async function remoteState() {
  const r = await authRequest('/auth/remote');
  return r.status === 200 && r.data && typeof r.data.home === 'boolean' ? r.data : null;
}
// The second sign-in from outside: { status, data: { left } | { error, retryAfter } }.
const remoteUnlockRequest = (pw, code) => authRequest('/auth/remote/unlock', 'POST', { Pw: pw, Code: code });
const remoteLock = () => authRequest('/auth/remote/lock', 'POST');

const authId = userId => String(userId).replace(/-/g, '').toLowerCase();

// Lets an account (never an admin's) sign in from outside without two-factor, or stops it.
const exemptAccount = (userId, on) => authRequest(`/auth/2fa/exempt/${authId(userId)}`, 'POST', { Exempt: on });
// A one-time setup link for an account: { status, data: { token, expires } }. The token is only
// ever shown this once.
const newSetupLink = userId => authRequest(`/auth/setup/new/${authId(userId)}`, 'POST');
const cancelSetupLink = userId => authRequest(`/auth/setup/cancel/${authId(userId)}`, 'POST');

// For someone who lost their phone: an admin switches their two-factor off. true when done.
async function twoFactorReset(userId) {
  const r = await authRequest(`/auth/2fa/reset/${authId(userId)}`, 'POST');
  return r.status === 204 || r.status === 200;
}

// ---------- #/setup/<token>: a one-time setup link ----------

// Opened signed out, from anywhere: the person sets a new password and adds wapa-box to an
// authenticator app, confirming with a code. Laid out like the sign-in screen.
async function setupPage(view, typed) {
  const token = setupToken(typed);
  view.innerHTML = `
    <div class="login-wrap enter">
      <form class="login-card" id="setup">
        <div class="login-head" aria-hidden="true"><span>Auth terminal</span><span>Setup link</span></div>
        <div class="login-step" id="setup-step"><p class="body-medium muted" role="status">Checking the link…</p></div>
      </form>
    </div>`;
  const form = $('#setup');
  const step = $('#setup-step');
  form.onsubmit = e => e.preventDefault();
  const dead = message => {
    step.innerHTML = `
      <h1 class="headline-small">Setup link</h1>
      <p class="error-text" id="err" role="alert">${esc(message)}</p>
      <a class="btn btn-tonal btn-large state" href="#/">Go to sign-in</a>`;
  };
  if (!token) return dead(setupMessage({ status: 404, data: { error: 'bad_link' } }));
  const r = await authRequest('/auth/setup/start', 'POST', { Token: token });
  if (!step.isConnected) return;
  if (r.status !== 200 || !r.data?.secret) return dead(setupMessage(r));
  const { name, secret, uri } = r.data;
  step.innerHTML = `
    <h1 class="headline-small cursor">Set up your account</h1>
    <p class="body-medium muted">Choose a password, then add wapa-box to an authenticator app on your phone. This link works once.</p>
    <label class="field"><span>Username</span><input name="user" autocomplete="username" value="${esc(name)}" readonly></label>
    <label class="field"><span>New password</span><input name="pw" type="password" autocomplete="new-password" minlength="${SETUP_MIN_PASSWORD}" required></label>
    <label class="field"><span>Password again</span><input name="pw2" type="password" autocomplete="new-password" required></label>
    <p class="body-medium">Scan this with an authenticator app (Aegis, Google Authenticator, a password manager), or type the key into it.</p>
    <div class="qr-box">${qrThemed(uri)}</div>
    <p class="sec-key"><span class="label-medium muted">Key</span> <code id="setup-secret">${esc(spacedKey(secret))}</code>
      <button class="btn btn-tonal btn-small state" type="button" id="setup-copy-key">Copy</button></p>
    <label class="field"><span>Code the app shows now</span><input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="9" placeholder="000 000" required></label>
    <p class="error-text" id="err" role="alert"></p>
    <button class="btn btn-filled btn-large state" type="submit">Finish setup</button>`;
  $('#setup-copy-key').onclick = () => copyText(secret, 'Key copied.');
  form.pw.focus();
  form.onsubmit = async e => {
    e.preventDefault();
    const err = $('#err');
    err.textContent = '';
    if (form.pw.value.length < SETUP_MIN_PASSWORD) { err.textContent = setupMessage({ data: { error: 'weak_password' } }); form.pw.focus(); return; }
    if (form.pw.value !== form.pw2.value) { err.textContent = "Those passwords don't match."; form.pw2.select(); return; }
    const btn = form.querySelector('[type="submit"]');
    btn.disabled = true;
    const done = await authRequest('/auth/setup/finish', 'POST', { Token: token, Pw: form.pw.value, Code: form.code.value });
    if (!step.isConnected) return;
    btn.disabled = false;
    if (done.status !== 200 || !Array.isArray(done.data?.recoveryCodes)) {
      if (['bad_link', 'setup_unavailable', 'https_required'].includes(done.data?.error)) return dead(setupMessage(done));
      err.textContent = setupMessage(done);
      if (done.data?.error === 'bad_code') form.code.select();
      return;
    }
    const codes = done.data.recoveryCodes;
    step.innerHTML = `
      <h1 class="headline-small">You're set up</h1>
      <p class="body-medium">Sign in as <b>${esc(name)}</b> with your new password and a code from the app.</p>
      <p class="body-medium">Save these recovery codes somewhere that isn't your phone. Each one signs you in once, in place of a code, if the phone is lost or broken. <b>They are not shown again.</b></p>
      <ol class="recovery-codes" id="setup-recovery">${codes.map(c => `<li><code>${esc(c)}</code></li>`).join('')}</ol>
      <div class="actions">
        <button class="btn btn-tonal state" type="button" id="setup-copy-codes">Copy codes</button>
        <a class="btn btn-filled state" href="#/">I've saved them: sign in</a>
      </div>`;
    $('#setup-copy-codes').onclick = () => copyText(codes.join('\n'), 'Recovery codes copied.');
  };
}
