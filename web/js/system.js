// System: a page for Jellyfin admins, for a server that may have no screen. One box shows the
// server's health and whether Jellyfin transcodes on the GPU; the next Jellyfin's lockdown and who
// signs in without two-factor; the next runs every update on the
// server (Arch packages, wapa-box and Shoko Server, Jellyseerr from the AUR), or wapa-box alone,
// and shows the output as it runs; then automatic wapa-box updates and what they last did; the
// last shows what the importer (autoimport.sh) did with finished downloads. The work happens in system-update.sh and autoupdate.sh on the server, so leaving the
// page doesn't stop it. nginx refuses these requests from everyone but admins (see nginx.conf).

const SYS_POLL_MS = 2000;
const SYS_IDLE_POLL_MS = 15000;
const SYS_LOG_LINES = 1500;   // the page shows the last lines; the server keeps the whole log
const SYS_STEP_MARK = { running: '>>', done: 'OK', skipped: '--', failed: '!!' };
const ARCH_NEWS = 'https://archlinux.org/news/';
const SYS_HEALTH_MS = 15000;
const CODEC_NAMES = {
  h264: 'H.264', hevc: 'HEVC', av1: 'AV1', vp9: 'VP9', vp8: 'VP8', mpeg2video: 'MPEG-2', vc1: 'VC-1',
  hevc10: 'HEVC 10-bit', vp910: 'VP9 10-bit',
};
const HW_METHODS = { qsv: 'Intel Quick Sync', vaapi: 'VA-API', nvenc: 'NVIDIA NVENC', amf: 'AMD AMF', v4l2m2m: 'V4L2', rkmpp: 'Rockchip MPP' };
// Warm, by kind: past these the tile says so.
const HOT = { CPU: 85, GPU: 85, Drive: 60 };

// The server's answers as { status, data }, where data is the JSON body (or null). Never throws:
// status 0 means the server didn't answer at all, as while it restarts.
async function sysRequest(path, method = 'GET') {
  const res = await fetch(path, { method, headers: { Authorization: authHeader(session?.token) }, cache: 'no-store' }).catch(() => null);
  if (!res) return { status: 0, data: null };
  const data = (res.headers.get('content-type') || '').includes('json') ? await res.json().catch(() => null) : null;
  return { status: res.status, data };
}
const sysState = () => sysRequest('/status/system/state');

// ---------- From outside: super admins (security.js has the requests and the words) ----------

// The second sign-in away from home, in a dialog: resolves true once it worked.
let remoteDialog = null;
function remoteUnlockDialog() {
  if (!remoteDialog) {
    remoteDialog = document.createElement('dialog');
    remoteDialog.className = 'request-dialog';
    remoteDialog.addEventListener('click', e => { if (e.target === remoteDialog) remoteDialog.close(); });
    document.body.append(remoteDialog);
  }
  remoteDialog.innerHTML = `
    <form method="dialog" class="request-panel" id="remote-form">
      <div class="login-head" aria-hidden="true"><span>Away from home</span><span>Sign in again</span></div>
      <h2 class="headline-small">Sign in again</h2>
      <p class="body-medium">The System page and packages change the server itself, so from outside they need your password and a two-factor code once more. They stay open for 20 minutes, on this device only. Each code works once, so if you just signed in, wait for the next code in your app.</p>
      <label class="field"><span class="label-medium">Password for ${esc(session?.name || 'your account')}</span>
        <input name="pw" type="password" autocomplete="current-password" required maxlength="256"></label>
      <label class="field"><span class="label-medium">Two-factor code</span>
        <input name="code" type="text" inputmode="numeric" autocomplete="one-time-code" required maxlength="64" spellcheck="false"></label>
      <p class="body-medium sys-status" id="remote-msg" role="status" data-tone="bad"></p>
      <div class="actions">
        <button class="btn btn-filled state" type="submit" value="go">Sign in</button>
        <button class="btn btn-tonal state" type="button" value="close" id="remote-cancel">Cancel</button>
      </div>
    </form>`;
  if (!remoteDialog.open) remoteDialog.showModal();
  const form = remoteDialog.querySelector('form');
  return new Promise(resolve => {
    let done = false;
    const finish = ok => { if (!done) { done = true; resolve(ok); } };
    remoteDialog.querySelector('#remote-cancel').onclick = () => remoteDialog.close();
    remoteDialog.onclose = () => finish(false);
    form.onsubmit = async e => {
      e.preventDefault();
      const btn = form.querySelector('[type=submit]');
      btn.disabled = true;
      const r = await remoteUnlockRequest(form.pw.value, form.code.value.trim());
      btn.disabled = false;
      if (r.status === 200) { finish(true); remoteDialog.close(); return; }
      form.code.value = '';
      if (r.data?.error === 'bad_login') form.pw.value = '';
      $('#remote-msg').textContent = remoteUnlockMessage(r);
    };
  });
}

// A page that remoteGate says can't be used yet: the reason, and the sign-in button when it
// helps. again(): the page from the start, once it's open.
function remoteGateShow(view, head, gate, again) {
  view.innerHTML = `<div class="enter">${head}${emptyState(gate.icon, gate.title, gate.text)}
    ${gate.unlock ? '<div class="actions"><button class="btn btn-filled state" type="button" id="remote-unlock"><span class="material-symbols-sharp" aria-hidden="true">lock_open</span>Sign in again</button></div>' : ''}
    ${gate.link ? '<p class="body-medium section-note"><a href="#/settings">Settings → Sign-in security</a></p>' : ''}</div>`;
  const b = view.querySelector('#remote-unlock');
  if (b) b.onclick = async () => { if (await remoteUnlockDialog()) again(); };
}

// While open from outside: a line at the top of the page, with Close now, and the page again
// when the time is up (it then asks to sign in again). page: its name in the address.
function remoteBarShow(view, state, page, again) {
  if (!state || state.home || !(state.left > 0)) return;
  const bar = document.createElement('p');
  bar.className = 'notice remote-bar';
  bar.innerHTML = `<span class="material-symbols-sharp" aria-hidden="true">lock_open</span>
    <span>${esc(remoteLeftText(state.left))}</span>
    <button class="btn btn-tonal btn-small state" type="button">Close now</button>`;
  view.querySelector('.enter h1')?.after(bar);
  bar.querySelector('button').onclick = async () => { await remoteLock(); again(); };
  const timer = setTimeout(() => { if (bar.isConnected && document.body.dataset.page === page) again(); }, state.left * 1000 + 1000);
  const tick = setInterval(() => {
    if (!bar.isConnected) { clearInterval(tick); clearTimeout(timer); return; }
    state.left = Math.max(0, state.left - 30);
    bar.querySelector('span:nth-child(2)').textContent = remoteLeftText(state.left);
  }, 30000);
}
const sysStatus = async () => (await sysRequest('/status/system-update.json')).data;

// Reads the update's output a piece at a time: only what's new since the last read.
function sysLogReader() {
  let offset = 0;
  let decoder = new TextDecoder();
  return {
    reset() { offset = 0; decoder = new TextDecoder(); },
    // Returns { text, whole } (whole: start the display over), or null when nothing came.
    async read() {
      const res = await fetch('/status/system-update.log', {
        headers: { Authorization: authHeader(session?.token), Range: `bytes=${offset}-` }, cache: 'no-store',
      }).catch(() => null);
      if (!res || !(res.status === 200 || res.status === 206)) return null;   // 416: nothing new
      const whole = res.status === 200;
      if (whole) this.reset();
      const buf = await res.arrayBuffer();
      offset += buf.byteLength;
      return { text: decoder.decode(buf, { stream: true }), whole };
    },
  };
}

// The few words a notification or status line needs about a finished run.
function sysSummary(s) {
  const bad = s.steps.find(x => x.state === 'failed');
  if (bad) return `${bad.name}: ${bad.detail}`;
  if (s.mode === 'wapa') return s.steps.find(x => x.name === 'wapa-box')?.detail || 'wapa-box is up to date';
  return s.steps.filter(x => x.state === 'done' && !/^(Already|Nothing|The list|Up to date)/.test(x.detail))
    .map(x => x.detail).join(' · ') || 'Everything was already up to date';
}

// What a run was, for its status line and notification: every update, or wapa-box alone.
const sysWhat = s => s?.mode !== 'wapa' ? 'System update' : s.by === 'auto' ? 'Automatic wapa-box update' : 'wapa-box update';

// Automatic wapa-box updates (autoupdate.sh): the setting in words, and what the last run did.
const AUTO_MODES = [['off', 'Off'], ['nightly', 'Every night'], ['asap', 'As soon as found']];
const hourText = h => `${String(h).padStart(2, '0')}:00`;
function autoSettingText(a) {
  if (!a || a.mode === 'off') return 'Off';
  const when = a.mode === 'nightly' ? `Every night at ${hourText(a.hour)}` : 'As soon as found';
  return a.requireChecks ? `${when}, once GitHub's tests pass` : when;
}
const AUTO_BAD = ['skipped', 'stopped', 'failed', 'rolled-back'];

const sysDuration = (from, to) => {
  const min = Math.round((Date.parse(to) - Date.parse(from)) / 60000);
  return min < 1 ? 'under a minute' : `${min} min`;
};

// One line of output, coloured by what it says. Progress bars rewrite their line with \r.
function sysLine(raw) {
  // install.sh colours its "::" marks for a terminal; here the codes would show as text.
  const line = raw.slice(raw.lastIndexOf('\r') + 1).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  const cls = /^== .* ==$/.test(line) ? 'sys-l-step'
    : /^====/.test(line) ? 'sys-l-head'
    : /\b(error|failed|fatal)\b/i.test(line) ? 'sys-l-bad'
    : /\bwarning\b/i.test(line) ? 'sys-l-warn' : '';
  return cls ? `<span class="${cls}">${esc(line)}</span>` : esc(line);
}

const codecList = list => (list || []).map(c => CODEC_NAMES[c] || c).join(', ');
function uptimeText(sec) {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return d ? `${d} day${d === 1 ? '' : 's'}, ${h} h` : h ? `${h} h ${m} min` : `${m} min`;
}

// What to say about hardware transcoding: the last graphics card test (gpu.sh) against what
// Jellyfin is set to. action: 'on' (use the GPU that works), 'off' (stop using one that doesn't),
// or none.
function hwState(gpu, enc) {
  const cur = enc?.HardwareAccelerationType || 'none';
  if (!gpu) return { tone: '', title: 'Not tested yet', text: 'The server tests its graphics cards when wapa-box installs (sudo ./install.sh).' };
  const used = (gpu.cards || []).find(c => c.method === gpu.method && c.name === gpu.card);
  const what = used ? `Encodes ${codecList(used.encode)}; decodes ${codecList(used.decode)}${used.tonemap ? '; HDR tone mapping' : ''}.` : '';
  if (gpu.method !== 'none' && cur === gpu.method) {
    return { tone: 'ok', title: `On: ${gpu.card}`, text: `${HW_METHODS[cur] || cur}. ${what}` };
  }
  if (gpu.method !== 'none') {
    return {
      tone: 'warn', action: 'on',
      title: cur === 'none' ? 'Available, but off' : `Set to ${HW_METHODS[cur] || cur}`,
      text: `${gpu.card} passed the test with ${HW_METHODS[gpu.method] || gpu.method}, but Jellyfin ${cur === 'none' ? 'transcodes on the CPU' : 'is set to something else'}. ${what}`,
    };
  }
  const why = (gpu.problems || []).join(' ');
  if (cur !== 'none') return { tone: 'bad', action: 'off', title: `Set to ${HW_METHODS[cur] || cur}, but it doesn't work`, text: `${why} Until it's fixed, videos that need transcoding can fail.` };
  return { tone: '', title: 'Off: Jellyfin transcodes on the CPU', text: why };
}

// ---------- Imports ----------

// What the importer (autoimport.sh, every 10 minutes) did with finished downloads that Sonarr and
// Radarr didn't send themselves: /status/autoimport.json, which nginx only serves to admins.
// Each outcome as [how its line is marked, what it's called].
const IMPORT_OUTCOMES = {
  imported: ['done', 'Imported'],
  'added+imported': ['done', 'Added and imported'],
  skipped: ['skipped', 'Skipped'],
  'not recognised': ['failed', 'Not recognised'],
  failed: ['failed', 'Failed'],
};
const IMPORT_BAD = ['not recognised', 'failed'];   // the ones someone has to look at
const IMPORT_HEADS = { ok: 'OK', off: 'Off', failed: 'Failed' };
const IMPORT_SHOWN = 15;
const IMPORT_POLL_MS = 60e3;
const IMPORT_NOTICE_DAYS = 7;

// The report's downloads, newest first, each once: a failed import is tried again on later runs,
// and only its latest result says where it stands.
function importItems(report) {
  const seen = new Set();
  return (Array.isArray(report?.items) ? report.items : []).filter(i => i?.hash && !seen.has(i.hash) && seen.add(i.hash));
}

// One download's result in words: { state, label, text }. text says where it went, or why not.
function importLine(i) {
  const [state, label] = IMPORT_OUTCOMES[i.outcome] || ['skipped', String(i.outcome || 'Unknown')];
  if (state === 'done') return { state, label, text: i.target ? `to ${i.target}` : '' };
  const why = i.reason || 'The importer gave no reason.';
  return { state, label, text: i.target ? `${why} (${i.target})` : why };
}

// The downloads the importer couldn't place that this account hasn't been told about: seen is
// the list of hashes already told. Old ones are left out, so a first sign-in isn't a pile of
// last month's news.
function importProblems(report, seen, now = Date.now()) {
  return importItems(report).filter(i => IMPORT_BAD.includes(i.outcome) && !seen.includes(i.hash)
    && !(now - Date.parse(i.at) > IMPORT_NOTICE_DAYS * 86400e3));
}

// ---------- Disks ----------

// Free space and disk health (diskhealth.sh, every 30 minutes): /status/disks.json, which nginx
// only serves to admins at home.
const DISK_POLL_MS = 5 * 60e3;

// One disk's SMART reading in words: { state, label, text }, marked like an update's steps.
function diskLine(d) {
  const s = d?.smart || {};
  const n = x => Number(x).toLocaleString('en');
  const facts = [];
  if (s.temperature != null) facts.push(`${s.temperature} °C`);
  if (s.powerOnHours != null) facts.push(`${n(s.powerOnHours)} hours on`);
  if (s.reallocated != null) facts.push(`${n(s.reallocated)} reallocated`);
  if (s.pending) facts.push(`${n(s.pending)} pending`);
  if (s.uncorrectable) facts.push(`${n(s.uncorrectable)} uncorrectable`);
  if (s.nvmeUsed != null) facts.push(`${s.nvmeUsed}% worn`);
  if (s.mediaErrors != null) facts.push(`${n(s.mediaErrors)} media error${s.mediaErrors === 1 ? '' : 's'}`);
  if (s.available && s.asleep) facts.push(`asleep, read ${ago(s.at)}`);
  if (!s.available) return { state: 'skipped', label: s.asleep ? 'Asleep' : 'No SMART', text: s.reason || 'Not available' };
  if (s.health === 'failed') return { state: 'failed', label: 'Failing', text: facts.join(' · ') };
  if (s.pending > 0 || s.nvmeUsed >= 90) return { state: 'failed', label: 'Needs attention', text: facts.join(' · ') };
  return { state: 'done', label: 'Healthy', text: facts.join(' · ') };
}

// The warnings this account hasn't been told about: seen holds "id@since" of the ones told, so a
// problem that's fixed and comes back is told again.
function diskProblems(report, seen) {
  return (Array.isArray(report?.warnings) ? report.warnings : [])
    .filter(w => w?.id && w.since && !seen.includes(`${w.id}@${w.since}`));
}

// ---------- Repair ----------

// The Repair button (repair.sh on the server, through system-trigger.sh): wapa-box set up again
// with its saved settings, the apps' setup steps that are safe to repeat, then the same checks as
// automatic updates. GET /status/system/repair says what the last one did (running: it's going).
const REPAIR_POLL_MS = 2000;
const REPAIR_MARK = { ...SYS_STEP_MARK, needs: '??' };
const repairWhen = r => new Date(r.finished || r.started).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
// The status line under the steps: { tone, text }. tone: ok, warn, bad, or none.
function repairSummary(r) {
  if (!r || !r.state || r.state === 'none') return { tone: '', text: '' };
  if (r.state === 'running' && r.running) {
    return { tone: '', text: `Repairing since ${new Date(r.started).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}. It takes a few minutes; you can leave this page and it carries on.` };
  }
  if (r.state === 'running') return { tone: 'bad', text: 'The repair stopped before it finished. Press Repair to try again.' };
  const needs = Array.isArray(r.needs) ? r.needs.length : 0;
  const also = needs === 1 ? '1 thing needs you (below)' : `${needs} things need you (below)`;
  if (r.state === 'failed') {
    const bad = r.problem || (r.steps || []).find(s => s.state === 'failed')?.detail || 'something stopped';
    return { tone: 'bad', text: `Repaired ${repairWhen(r)}, but something still doesn't work: ${bad.replace(/\.$/, '')}.${needs ? ` Also, ${also}.` : ''} The details are below.` };
  }
  if (needs) return { tone: 'warn', text: `Repaired ${repairWhen(r)}. Everything it could fix works; ${also}.` };
  return { tone: 'ok', text: `Repaired ${repairWhen(r)}. Everything works.` };
}
// The end of the output is shown only when something went wrong.
const repairShowLog = r => !!r && (r.state === 'failed' || (r.state === 'running' && !r.running) || (r.steps || []).some(s => s.state === 'failed'));

let sysDialog = null;
// Jellyfin's lockdown as the daily check found it: a heading, the checks, and what to run for
// the ones that aren't right. Each check is ok, bad, or unknown (couldn't tell).
const LOCK_STEP = { ok: 'done', bad: 'failed', unknown: 'skipped' };
function lockdownState(u) {
  const checks = u?.lockdown?.checks;
  if (!checks?.length) {
    return { head: '', checks: null, fixes: [],
      title: u ? "The daily check doesn't look at Jellyfin's lockdown yet. Run sudo ./install.sh on the server to add it."
        : 'No lockdown check yet. The server checks once a day.' };
  }
  const bad = checks.filter(c => c.state === 'bad');
  const unknown = checks.filter(c => c.state === 'unknown');
  const head = bad.length ? 'Needs attention' : unknown.length ? 'Not sure' : 'OK';
  const title = bad.length ? `${bad.length} need${bad.length === 1 ? 's' : ''} attention`
    : unknown.length ? `Couldn't check ${unknown.length}` : 'Locked down';
  // One line per command, naming what it fixes; then the fixes that aren't a command.
  const fixes = [];
  for (const group of [bad, unknown]) {
    const tone = group === bad ? 'bad' : '';
    const runs = [...new Set(group.filter(c => c.run).map(c => c.run))];
    for (const run of runs) {
      const names = group.filter(c => c.run === run).map(c => c.name).join(', ');
      fixes.push({ tone, html: `${group === bad ? 'To fix' : 'To look closer at'} ${esc(names)}: run <code>${esc(run)}</code> in the wapa-box folder on the server.` });
    }
    for (const c of group.filter(c => !c.run && c.fix)) fixes.push({ tone, html: `${esc(c.name)}: ${esc(c.fix)}` });
  }
  return { head, title, checks, fixes };
}

function sysConfirm(html) {
  if (!sysDialog) {
    sysDialog = document.createElement('dialog');
    sysDialog.className = 'request-dialog';
    sysDialog.addEventListener('click', e => { if (e.target === sysDialog) sysDialog.close(); });
    document.body.append(sysDialog);
  }
  sysDialog.innerHTML = html;
  if (!sysDialog.open) sysDialog.showModal();
  return new Promise(resolve => {
    sysDialog.querySelector('form').onsubmit = e => resolve(e.submitter?.value === 'yes');
    sysDialog.onclose = () => resolve(false);
  });
}

async function systemPage(view) {
  const head = `
    <p class="kicker">// Maintenance · Server</p>
    <h1 class="headline-large">System</h1>`;
  const [first, away] = await Promise.all([sysState(), remoteState()]);
  if (first.status === 401 || first.status === 403) {
    const gate = remoteGate(away);
    if (gate) { remoteGateShow(view, head, gate, () => route()); return; }
    view.innerHTML = `<div class="enter">${head}${emptyState('idcard', 'System updates are for admins',
      'Ask whoever runs this server to make your Jellyfin account an administrator.')}</div>`;
    return;
  }

  view.innerHTML = `
    <div class="enter">
      ${head}
      <section class="sys-box srv-box" aria-label="Server status">
        <div class="login-head" aria-hidden="true"><span>Server status</span><span id="srv-name"></span></div>
        <div class="srv-grid" id="srv-grid"><p class="body-medium muted">Asking the server…</p></div>
        <div class="srv-hw" id="srv-hw"></div>
        <ul class="srv-services" id="srv-services" aria-label="Services"></ul>
      </section>
      <section class="sys-box" aria-label="Jellyfin lockdown" id="lock-box">
        <div class="login-head" aria-hidden="true"><span>Jellyfin lockdown</span><span id="lock-state"></span></div>
        <div id="lock-body"></div>
        <p class="body-medium sys-note" id="lock-twofa" hidden></p>
      </section>
      <section class="sys-box" aria-label="System update">
        <div class="login-head" aria-hidden="true"><span>Maintenance terminal</span><span id="sys-linkstate">Link: standby</span></div>
        <div class="sys-waiting" id="sys-waiting"></div>
        <p class="body-medium muted sys-note">
          Updates the Arch system (pacman -Syu), wapa-box, Shoko Server, and Jellyseerr, then restarts what was updated.
          If Jellyfin was updated, anything playing stops for a minute. Arch now and then needs a step by hand,
          so glance at the <a href="${ARCH_NEWS}" target="_blank" rel="noopener">Arch news</a> first.
        </p>
        <div class="actions">
          <button class="btn btn-filled state" type="button" id="sys-run">
            <span class="material-symbols-sharp" aria-hidden="true">system_update_alt</span><span>Run all updates</span>
          </button>
          <button class="btn btn-tonal state" type="button" id="sys-wapa">
            <span class="material-symbols-sharp" aria-hidden="true">update</span><span>Update wapa-box</span>
          </button>
          <button class="btn btn-tonal state" type="button" id="sys-check">Check again</button>
          <button class="btn btn-tonal state" type="button" id="sys-repair">
            <span class="material-symbols-sharp" aria-hidden="true">build</span><span>Repair</span>
          </button>
        </div>
        <p class="body-medium muted sys-note">
          Something not working right? Repair sets wapa-box up again with the settings it already has, and checks
          that every part answers. Nothing is deleted or updated.
        </p>
        <div class="sys-restart" id="sys-restart" hidden>
          ${px('antenna', 'px-live')}
          <div>
            <p class="title-medium">Restart needed</p>
            <p class="body-medium muted">A new kernel was installed. Restart the server to start using it. Playback and downloads stop for two or three minutes.</p>
          </div>
          <button class="btn btn-filled state" type="button" id="sys-reboot">Restart server</button>
        </div>
        <ol class="sys-steps" id="sys-steps" aria-label="Steps"></ol>
        <p class="body-medium sys-status" id="sys-status" role="status"></p>
        <pre class="sys-log" id="sys-log" tabindex="0" aria-label="Update output" hidden></pre>
        <div class="sys-repair-panel" id="rep-panel" aria-label="Repair" hidden>
          <p class="label-large sys-label">${px('wrench')}Repair</p>
          <ol class="sys-steps" id="rep-steps" aria-label="Repair steps"></ol>
          <p class="body-medium sys-status" id="rep-status" role="status"></p>
          <div class="rep-needs" id="rep-needs"></div>
          <pre class="sys-log" id="rep-log" tabindex="0" aria-label="The end of the repair's output" hidden></pre>
        </div>
      </section>
      <section class="sys-box" aria-label="Automatic updates" id="auto-box">
        <div class="login-head" aria-hidden="true"><span>Automatic updates</span><span>wapa-box only</span></div>
        <p class="body-medium muted sys-note">
          Installs new versions of wapa-box by itself, from the branch your copy follows on GitHub. Only wapa-box:
          Arch packages, Shoko Server, and Jellyseerr wait for Run all updates. It only moves forward, waits while
          someone is watching, and if something stops working afterwards, goes back to the version before.
        </p>
        <div class="actions">
          <label class="select" title="Automatic wapa-box updates">
            <span class="material-symbols-sharp" aria-hidden="true">schedule</span>
            <select id="auto-mode" aria-label="Automatic wapa-box updates">
              ${AUTO_MODES.map(([v, t]) => `<option value="${v}">${t}</option>`).join('')}
            </select>
          </label>
          <label class="select" title="At" id="auto-hour-box">
            <span class="visually-hidden">At</span>
            <select id="auto-hour" aria-label="At">
              ${Array.from({ length: 24 }, (_, h) => `<option value="${h}">${hourText(h)}</option>`).join('')}
            </select>
          </label>
        </div>
        <div class="list">${toggleRow('auto', { key: 'requireChecks', name: "Only once GitHub's tests pass",
          help: "Waits while they run, and skips a version whose tests failed. When they can't be read, it waits and says why" })}</div>
        <p class="body-medium muted sys-note" id="auto-note"></p>
        <p class="body-medium sys-status" id="auto-last" role="status"></p>
      </section>
      <section class="sys-box" aria-label="Imports" id="imp-box">
        <div class="login-head" aria-hidden="true"><span>Imports</span><span lang="de" aria-hidden="true">Einsortierung</span></div>
        <p class="body-medium muted sys-note">
          Finished downloads that Sonarr and Radarr didn't send (Nyaa search, added links) are sorted into Anime, Shows,
          or Movies every 10 minutes. Nothing is moved or deleted: the downloads stay where they are and keep seeding.
        </p>
        <div class="sys-imports" id="imp-body"></div>
        <p class="body-medium sys-status" id="grab-line" role="status" hidden></p>
      </section>
      <section class="sys-box" aria-label="Disks" id="disk-box">
        <div class="login-head" aria-hidden="true"><span>Disks</span><span lang="de" aria-hidden="true">Speicher</span></div>
        <div class="sys-imports" id="disk-body"><p class="body-medium muted">Asking the server…</p></div>
      </section>
      <section class="sys-box" aria-label="VPN for downloads" id="vpn-box" hidden>
        <div class="login-head" aria-hidden="true"><span>VPN for downloads</span><span>Proton VPN</span></div>
        <div class="sys-imports" id="vpn-sys-body"></div>
      </section>
      <section class="sys-box" aria-label="Server tools log" id="tools-box">
        <div class="login-head" aria-hidden="true"><span>Server tools log</span><span>admin-tools.log</span></div>
        <p class="body-medium muted sys-note">What admins did with the <a href="#/tools">server tools</a> (packages): who, what, and how it went.</p>
        <div id="sys-tools-log"></div>
      </section>
    </div>`;
  remoteBarShow(view, away, 'system', () => route());

  const els = {
    link: $('#sys-linkstate'), waiting: $('#sys-waiting'), run: $('#sys-run'), wapa: $('#sys-wapa'), check: $('#sys-check'),
    restart: $('#sys-restart'), reboot: $('#sys-reboot'), steps: $('#sys-steps'), status: $('#sys-status'), log: $('#sys-log'),
    repair: $('#sys-repair'),
  };
  let sysLast = null;         // the last system-update.json
  let rep = null;             // the last repair (repair.json, with running and the end of its log), or null
  let repTimer = null;
  const reader = sysLogReader();
  let raw = '';               // the output so far (its tail, once long)
  let started = null;         // which run the steps and output belong to
  let live = first.data;      // { running, restartNeeded } from the server, or null
  let restarting = false;
  let wasRunning = !!first.data?.running;
  let stopped = false;
  let timer = null;

  function showWaiting(u) {
    const items = updateItems(u);
    els.waiting.innerHTML = !u ? '<p class="body-medium muted">No update report yet. The server checks once a day.</p>'
      : `<p class="label-large sys-label">${px('wrench')}${items.length ? 'Waiting' : 'Up to date'} <span class="muted">· checked ${esc(ago(u.checked))}</span></p>
         ${items.length ? `<ul class="sys-items">${items.map(t => `<li>${esc(t)}</li>`).join('')}</ul>` : ''}
         ${u.errors?.length ? `<p class="body-medium muted">The check couldn't reach ${esc(u.errors.join(', '))}.</p>` : ''}`;
    showLockdown(u);
  }

  // Jellyfin's lockdown, from the same daily check (check-updates.sh).
  function showLockdown(u) {
    const l = lockdownState(u);
    $('#lock-state').textContent = l.head;
    $('#lock-body').innerHTML = !l.checks ? `<p class="body-medium muted">${esc(l.title)}</p>`
      : `<p class="label-large sys-label">${px('eye')}${esc(l.title)} <span class="muted">· checked ${esc(ago(u.checked))}</span></p>
         <ol class="sys-steps" aria-label="Lockdown checks">${l.checks.map(c => `
           <li class="sys-step" data-state="${LOCK_STEP[c.state] || 'skipped'}" data-lock="${esc(c.id)}">
             <span class="sys-mark" aria-hidden="true">[${SYS_STEP_MARK[LOCK_STEP[c.state] || 'skipped']}]</span>
             <span class="sys-step-text"><b>${esc(c.name)}</b><span class="muted">${esc(c.text)}</span></span>
           </li>`).join('')}
         </ol>
         ${l.fixes.map(f => `<p class="body-medium sys-status" data-tone="${f.tone}">${f.html}</p>`).join('')}`;
  }

  function showLog(chunk) {
    if (!chunk) return;
    raw = (chunk.whole ? '' : raw) + chunk.text;
    if (raw.length > 400e3) raw = raw.slice(-300e3);
    const atEnd = els.log.scrollTop + els.log.clientHeight >= els.log.scrollHeight - 8;
    els.log.innerHTML = raw.replace(/\n$/, '').split('\n').slice(-SYS_LOG_LINES).map(sysLine).join('\n');
    els.log.hidden = false;
    if (atEnd || chunk.whole) els.log.scrollTop = els.log.scrollHeight;
  }

  function showRun(s) {
    const running = !!live?.running;
    const unreachable = !live;
    const repairing = !!rep?.running;
    els.run.disabled = running || unreachable || restarting;
    els.run.querySelector('span:last-child').textContent = running && !repairing ? 'Updating…' : 'Run all updates';
    els.repair.disabled = running || unreachable || restarting;
    els.repair.querySelector('span:last-child').textContent = repairing ? 'Repairing…' : 'Repair';
    els.wapa.disabled = running || unreachable || restarting;
    els.check.disabled = running || unreachable || restarting;
    els.link.textContent = restarting ? 'Link: lost' : unreachable ? 'Link: offline' : running ? 'Link: active' : 'Link: standby';
    els.link.parentElement.classList.toggle('sys-live', running || restarting);
    els.restart.hidden = !(live?.restartNeeded && !running) && !restarting;
    els.reboot.disabled = restarting;

    els.steps.innerHTML = (s?.steps || []).map(x => `
      <li class="sys-step" data-state="${esc(x.state)}">
        <span class="sys-mark" aria-hidden="true">[${SYS_STEP_MARK[x.state] || '..'}]</span>
        <span class="sys-step-text"><b>${esc(x.name)}</b>${x.detail ? `<span class="muted">${esc(x.detail)}</span>` : ''}</span>
      </li>`).join('');

    let line = '';
    const who = s?.mode === 'wapa' ? `${sysWhat(s)}: ` : '';
    if (restarting) line = 'Restarting the server. This page reconnects by itself when it\'s back.';
    else if (unreachable) line = "The server's update service isn't answering. If this install is older, run sudo ./install.sh on the server to add it.";
    else if (!s && running && !repairing) line = 'Starting the update…';
    else if (!s) line = 'No update has been run from here yet.';
    else if (s.state === 'running' && running) line = `${who}Updating since ${new Date(s.started).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}. You can leave this page; it carries on.`;
    else if (s.state === 'running') line = who + 'The update stopped before it finished. The output below shows how far it got.';
    else {
      const when = `${new Date(s.finished).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}, took ${sysDuration(s.started, s.finished)}`;
      line = who + (s.state === 'done' ? `Finished ${when}. ${sysSummary(s)}.` : `Finished with problems ${when}. ${sysSummary(s)}`);
    }
    els.status.textContent = line;
    els.status.dataset.tone = s?.state === 'failed' || (s?.state === 'running' && !running) ? 'bad' : '';
  }

  async function refresh() {
    if (stopped) return;
    const st = await sysState();
    if (stopped) return;
    if (restarting) {
      // Back once the server answers again and the new kernel is running.
      if (st.status === 200 && st.data && !st.data.restartNeeded) {
        restarting = false;
        snackbar('The server is back');
      }
    }
    live = st.status === 200 ? st.data : null;
    const s = await sysStatus();
    if (stopped) return;
    if (s && s.started !== started) { started = s.started; reader.reset(); raw = ''; }
    // A run this browser started: the bell hears about the end unless this page shows it.
    const watch = store.get(notifyKey('sysWatch'));
    if (s?.state === 'running' && watch === 'pending') store.set(notifyKey('sysWatch'), s.started);
    else if (s && s.state !== 'running' && watch === s.started) store.set(notifyKey('sysWatch'), null);
    if (s) showLog(await reader.read());
    sysLast = s;
    showRun(s);
    // A repair someone started (here or elsewhere) shows as it goes.
    if (live?.running && !rep?.running && !wasRunning) refreshRepair();
    // A run just ended: its last step checked for updates again, so show the new list. It may
    // have been the automatic update, which says what it did.
    if (wasRunning && !live?.running) {
      showWaiting(await fetchUpdates());
      refreshAuto();
    }
    wasRunning = !!live?.running;
    // Quick while something happens; slowly otherwise, in case someone else starts an update.
    clearTimeout(timer);
    timer = setTimeout(refresh, live?.running || restarting ? SYS_POLL_MS : SYS_IDLE_POLL_MS);
  }

  els.run.onclick = async () => {
    const items = updateItems(updatesState);
    const yes = await sysConfirm(`
      <form method="dialog" class="request-panel sys-confirm">
        <div class="login-head" aria-hidden="true"><span>Maintenance</span><span>Confirm</span></div>
        <h2 class="headline-small">Run all updates now?</h2>
        <p class="body-medium">${items.length ? `Waiting: ${esc(items.join(' · '))}.` : 'Nothing is known to be waiting, but the update looks again.'}</p>
        <p class="body-medium muted">It runs on the server, so you can leave this page. If Jellyfin was updated, anything playing stops for a minute while it restarts.</p>
        <div class="actions">
          <button class="btn btn-filled state" type="submit" value="yes">Run updates</button>
          <button class="btn btn-tonal state" value="no">Cancel</button>
        </div>
      </form>`);
    if (!yes || stopped) return;
    startRun('/status/system/update');
  };

  els.wapa.onclick = async () => {
    const w = updatesState?.wapa;
    const yes = await sysConfirm(`
      <form method="dialog" class="request-panel sys-confirm">
        <div class="login-head" aria-hidden="true"><span>Maintenance</span><span>Confirm</span></div>
        <h2 class="headline-small">Update wapa-box now?</h2>
        <p class="body-medium">${w?.behind > 0 ? `Waiting: ${w.behind} new change${w.behind === 1 ? '' : 's'}, the latest "${esc(w.latest)}".` : 'No new version is known, but it looks again.'}</p>
        <p class="body-medium muted">Only wapa-box: Arch packages, Shoko Server, and Jellyseerr stay as they are. Nothing playing stops. If the new version needs a new Arch package, it stops and says to run all updates instead.</p>
        <div class="actions">
          <button class="btn btn-filled state" type="submit" value="yes">Update wapa-box</button>
          <button class="btn btn-tonal state" value="no">Cancel</button>
        </div>
      </form>`);
    if (!yes || stopped) return;
    startRun('/status/system/update-wapa');
  };

  // Starts a run on the server (every update, or wapa-box alone) and follows it.
  async function startRun(path) {
    const r = await sysRequest(path, 'POST');
    if (r.status !== 202) {
      snackbar(r.data?.error || "The update didn't start.");
      logError('system', r.data?.error || `Starting the update: HTTP ${r.status}`);
      return;
    }
    store.set(notifyKey('sysWatch'), 'pending');
    live = { ...live, running: true };
    showRun(null);
    setTimeout(refresh, 600);
  }

  els.check.onclick = async () => {
    const before = updatesState?.checked;
    els.check.disabled = true;
    els.check.textContent = 'Checking…';
    const r = await sysRequest('/status/system/check', 'POST');
    if (r.status !== 202) {
      snackbar(r.data?.error || "The check didn't start.");
      els.check.textContent = 'Check again';
      els.check.disabled = false;
      return;
    }
    // The check takes a few seconds to a minute; the report's time changes when it's done.
    for (let i = 0; i < 30 && !stopped; i++) {
      await new Promise(res => setTimeout(res, 2000));
      const u = await fetchUpdates();
      if (u?.checked !== before) break;
    }
    if (stopped) return;
    els.check.textContent = 'Check again';
    els.check.disabled = false;
    showWaiting(updatesState);
  };

  els.reboot.onclick = async () => {
    const yes = await sysConfirm(`
      <form method="dialog" class="request-panel sys-confirm">
        <div class="login-head" aria-hidden="true"><span>Maintenance</span><span>Restart</span></div>
        <h2 class="headline-small">Restart the server?</h2>
        <p class="body-medium">Everything stops for two or three minutes: playback, downloads, and this page. wapa-box comes back by itself.</p>
        <div class="actions">
          <button class="btn btn-filled state" type="submit" value="yes">Restart</button>
          <button class="btn btn-tonal state" value="no">Cancel</button>
        </div>
      </form>`);
    if (!yes || stopped) return;
    const r = await sysRequest('/status/system/restart', 'POST');
    if (r.status !== 202) { snackbar(r.data?.error || "The restart didn't start."); return; }
    restarting = true;
    showRun(null);
    // Give the server time to go down before asking whether it's back.
    clearTimeout(timer);
    timer = setTimeout(refresh, 8000);
  };

  // ---------- Repair ----------

  function showRepair() {
    const panel = $('#rep-panel');
    const r = rep;
    panel.hidden = !r || r.state === 'none';
    if (panel.hidden) return;
    $('#rep-steps').innerHTML = (r.steps || []).map(x => `
      <li class="sys-step" data-state="${esc(x.state)}" data-rep-step="${esc(x.id)}">
        <span class="sys-mark" aria-hidden="true">[${REPAIR_MARK[x.state] || '..'}]</span>
        <span class="sys-step-text"><b>${esc(x.name)}</b>${x.detail ? `<span class="muted">${esc(x.detail)}</span>` : ''}</span>
      </li>`).join('');
    const sum = repairSummary(r);
    $('#rep-status').textContent = sum.text;
    $('#rep-status').dataset.tone = sum.tone;
    // What only the owner can do. The one that needs the Jellyfin password takes it right here.
    const idle = !r.running && !live?.running;
    $('#rep-needs').innerHTML = r.running ? '' : (r.needs || []).map(n => `
      <div class="rep-need" data-need="${esc(n.id)}">
        <p class="title-medium">${esc(n.title)}</p>
        <p class="body-medium">${esc(n.text)}</p>
        ${n.steps?.length ? `<p class="body-medium muted">For: ${esc(n.steps.join(', '))}</p>` : ''}
        ${n.password ? `
          <form class="rep-login" data-rep-login>
            <label class="field"><span>Jellyfin password for ${esc(session?.name || 'your account')}</span>
              <input name="pw" type="password" required maxlength="128" autocomplete="current-password"></label>
            <div class="actions"><button class="btn btn-filled state" type="submit" ${idle ? '' : 'disabled'}>Repair with it</button></div>
          </form>` : ''}
      </div>`).join('');
    const log = $('#rep-log');
    log.hidden = !repairShowLog(r) || !r.log;
    if (!log.hidden) {
      log.innerHTML = r.log.replace(/\n$/, '').split('\n').map(sysLine).join('\n');
      log.scrollTop = log.scrollHeight;
    }
  }

  async function refreshRepair() {
    if (stopped) return;
    const r = await sysRequest('/status/system/repair');
    if (stopped) return;
    const was = rep?.running;
    rep = r.status === 200 && r.data ? r.data : null;
    if (was && !rep?.running) {
      // It just ended: the update box's buttons come back, and the bell says how it went.
      const st = await sysState();
      if (stopped) return;
      live = st.status === 200 ? st.data : live;
      snackbar(repairSummary(rep).tone === 'ok' ? 'Repair finished: everything works' : 'Repair finished. See what it says');
    }
    showRepair();
    showRun(sysLast);
    clearTimeout(repTimer);
    if (rep?.running) repTimer = setTimeout(refreshRepair, REPAIR_POLL_MS);
  }

  // Starts a repair; login is { user, password } when the page has to send the Jellyfin password.
  async function startRepair(login) {
    const res = await fetch('/status/system/repair', {
      method: 'POST', cache: 'no-store',
      headers: { Authorization: authHeader(session?.token), ...(login ? { 'Content-Type': 'application/json' } : {}) },
      body: login ? JSON.stringify(login) : undefined,
    }).catch(() => null);
    const data = res && (res.headers.get('content-type') || '').includes('json') ? await res.json().catch(() => null) : null;
    if (res?.status !== 202) {
      snackbar(data?.error || "The repair didn't start.");
      logError('system', data?.error || `Starting the repair: HTTP ${res?.status || 0}`);
      return false;
    }
    rep = { ...(rep || {}), state: 'running', running: true, started: new Date().toISOString(), steps: [], needs: [], log: '' };
    live = { ...live, running: true };
    showRepair();
    showRun(sysLast);
    clearTimeout(repTimer);
    repTimer = setTimeout(refreshRepair, 600);
    return true;
  }

  els.repair.onclick = async () => {
    const yes = await sysConfirm(`
      <form method="dialog" class="request-panel sys-confirm">
        <div class="login-head" aria-hidden="true"><span>Maintenance</span><span>Repair</span></div>
        <h2 class="headline-small">Repair wapa-box now?</h2>
        <p class="body-medium">It sets wapa-box up again with the settings it already has: its services, the web pages,
          the TV screen, and the links between Jellyfin, Jellyseerr, Shoko, and the rest. Then it checks that every part answers.</p>
        <p class="body-medium muted">Nothing is deleted, and nothing is updated. It takes a few minutes. Something playing may pause
          for a moment if a service has to start again. If a part needs a password wapa-box doesn't keep, it says so at the end.</p>
        <div class="actions">
          <button class="btn btn-filled state" type="submit" value="yes">Repair</button>
          <button class="btn btn-tonal state" value="no">Cancel</button>
        </div>
      </form>`);
    if (!yes || stopped) return;
    startRepair(null);
  };

  $('#rep-needs').addEventListener('submit', async e => {
    const form = e.target.closest('[data-rep-login]');
    if (!form) return;
    e.preventDefault();
    const pw = form.elements.pw.value;
    if (!pw) { snackbar('Type your Jellyfin password first.'); return; }
    form.querySelector('button').disabled = true;
    const ok = await startRepair({ user: session?.name || '', password: pw });
    form.elements.pw.value = '';
    if (!ok && form.isConnected) form.querySelector('button').disabled = false;
  });

  // ---------- Automatic updates ----------

  let auto = null;      // the setting (system-trigger.sh): { mode, hour, requireChecks, watchCheck }
  let autoLast = null;   // what autoupdate.sh last did (autoupdate.json)

  function showAuto() {
    const mode = $('#auto-mode');
    const hour = $('#auto-hour');
    const checks = $('[data-auto="requireChecks"]');
    mode.disabled = hour.disabled = checks.disabled = !auto;
    if (auto) {
      mode.value = auto.mode;
      hour.value = String(auto.hour);
      checks.setAttribute('aria-pressed', String(!!auto.requireChecks));
    }
    $('#auto-hour-box').hidden = auto?.mode !== 'nightly';
    $('#auto-note').textContent = !auto
      ? "The server's update service isn't answering. If this install is older, run sudo ./install.sh on the server to add automatic updates."
      : auto.watchCheck ? 'Before updating, it asks Jellyfin whether anyone is watching, and waits until nobody is.'
      : "It can't see whether anyone is watching, so it doesn't wait for them. ./setup.sh jellyfin on the server gives it a Jellyfin key for that.";
    const a = autoLast;
    let line = a ? `Last looked ${ago(a.checked)}: ${a.message}` : auto?.mode === 'off' ? '' : "It hasn't looked yet; it does every 15 minutes.";
    if (a?.updated?.at && a.result !== 'updated') line += ` Last update ${ago(a.updated.at)}: ${a.updated.subject}.`;
    $('#auto-last').textContent = line;
    $('#auto-last').dataset.tone = AUTO_BAD.includes(a?.result) ? 'bad' : '';
  }

  async function refreshAuto() {
    const [a, last] = await Promise.all([sysRequest('/status/system/auto'), sysRequest('/status/autoupdate.json')]);
    if (stopped) return;
    auto = a.status === 200 ? a.data : null;
    autoLast = last.status === 200 ? last.data : null;
    showAuto();
  }

  // ---------- Imports ----------

  let impTimer = null;

  function showImports(r) {
    const body = $('#imp-body');
    $('#imp-box').dataset.state = r.status === 200 && r.data ? r.data.result || '' : 'none';
    if (r.status !== 200 || !r.data) {
      body.innerHTML = `<p class="body-medium muted">${r.status === 404
        ? "The importer isn't set up on this server. It comes with Automation (Sonarr and Radarr): run <code>./setup.sh arr</code> in the wapa-box folder on the server."
        : "The importer's report isn't available right now."}</p>`;
      return;
    }
    const d = r.data;
    const items = importItems(d);
    const bad = items.some(i => IMPORT_BAD.includes(i.outcome));
    body.innerHTML = `
      <p class="label-large sys-label">${px('download')}${esc(IMPORT_HEADS[d.result] || 'Unknown')} <span class="muted">· last ran ${esc(ago(d.checked))}</span></p>
      <p class="body-medium sys-status" id="imp-message" data-tone="${d.result === 'failed' ? 'bad' : ''}">${esc(d.message || '')}</p>
      ${items.length ? `
        <ol class="sys-steps" aria-label="Recent imports">${items.slice(0, IMPORT_SHOWN).map(i => {
          const l = importLine(i);
          return `
          <li class="sys-step" data-state="${l.state}" data-import="${esc(i.outcome)}">
            <span class="sys-mark" aria-hidden="true">[${SYS_STEP_MARK[l.state]}]</span>
            <span class="sys-step-text"><b>${esc(l.label)}</b><span>${esc(i.name || i.hash)}</span><span class="muted">${esc([l.text, ago(i.at)].filter(Boolean).join(' · '))}</span></span>
          </li>`;
        }).join('')}
        </ol>
        ${items.length > IMPORT_SHOWN ? `<p class="body-medium muted">And ${items.length - IMPORT_SHOWN} earlier.</p>` : ''}`
        : '<p class="body-medium muted">Nothing has been imported yet.</p>'}
      ${bad ? '<p class="body-medium muted">The ones that weren\'t recognised or failed are still on the <a href="#/downloads?show=done">Downloads page</a>, and play from Downloads in the library. A failed one is tried again a few times.</p>' : ''}`;
  }

  async function refreshImports() {
    if (stopped) return;
    const r = await sysRequest('/status/autoimport.json');
    if (stopped) return;
    showImports(r);
    // Auto-download's last run (airing.js), when this server has downloads.
    autograbSystemLine($('#grab-line')).catch(() => {});
    // They're on screen now, so the bell needn't tell them.
    if (r.status === 200) tellImports(r.data);
    clearTimeout(impTimer);
    impTimer = setTimeout(refreshImports, IMPORT_POLL_MS);
  }

  // ---------- Disks ----------

  let diskTimer = null;

  function showDisks(r) {
    const body = $('#disk-body');
    const d = r.status === 200 ? r.data : null;
    $('#disk-box').dataset.state = !d ? 'none' : d.warnings?.length ? 'warn' : 'ok';
    if (!d) {
      body.innerHTML = `<p class="body-medium muted">${r.status === 404
        ? "The disk check isn't on this server yet. Run <code>sudo ./install.sh</code> in the wapa-box folder on the server to add it."
        : "The disk report isn't available right now."}</p>`;
      return;
    }
    const fs = Array.isArray(d.filesystems) ? d.filesystems : [];
    const disks = Array.isArray(d.disks) ? d.disks : [];
    const warnings = Array.isArray(d.warnings) ? d.warnings : [];
    const t = d.thresholds || {};
    body.innerHTML = `
      <p class="label-large sys-label">${px('tape')}${warnings.length ? `${warnings.length} need${warnings.length === 1 ? 's' : ''} attention` : 'OK'} <span class="muted">· checked ${esc(ago(d.checked))}</span></p>
      ${warnings.length ? `<ol class="sys-steps" aria-label="Disk warnings">${warnings.map(w => `
        <li class="sys-step" data-state="failed" data-disk-warning="${esc(w.kind || '')}">
          <span class="sys-mark" aria-hidden="true">[${SYS_STEP_MARK.failed}]</span>
          <span class="sys-step-text"><span>${esc(w.text || '')}</span>${w.kind === 'drive' ? '<a href="#/tools?drives">Set it up</a>' : ''}<span class="muted">since ${esc(ago(w.since))}</span></span>
        </li>`).join('')}</ol>` : ''}
      ${fs.length ? `<div class="srv-grid" aria-label="Free space">${fs.map(f => `
        <div class="srv-tile" data-tone="${f.low ? 'warn' : ''}" data-mount="${esc(f.mount)}">
          <span class="label-medium muted">${esc(f.mount)}</span>
          <span class="body-medium srv-value">${bytes(f.free)} free of ${bytes(f.size)}${f.low ? ' · low' : ''}</span>
          <span class="srv-meter" aria-hidden="true"><span style="width:${Math.min(100, Math.max(0, Number(f.percent) || 0)).toFixed(1)}%"></span></span>
          <span class="label-medium muted">${esc([f.device, f.fstype].filter(Boolean).join(' · '))}</span>
        </div>`).join('')}</div>` : ''}
      ${disks.length ? `<ol class="sys-steps" aria-label="Disk health">${disks.map(k => {
        const l = diskLine(k);
        return `
        <li class="sys-step" data-state="${l.state}" data-disk="${esc(k.name || '')}">
          <span class="sys-mark" aria-hidden="true">[${SYS_STEP_MARK[l.state]}]</span>
          <span class="sys-step-text"><b>${esc(l.label)}</b><span>${esc(k.model || k.name || 'Disk')}</span><span class="muted">${esc([k.path, k.size ? bytes(k.size) : '', k.serial ? `serial ${k.serial}` : ''].filter(Boolean).join(' · '))}</span>${l.text ? `<span class="muted">${esc(l.text)}</span>` : ''}</span>
        </li>`;
      }).join('')}</ol>` : '<p class="body-medium muted">No disks found.</p>'}
      ${d.smart === false ? '<p class="body-medium muted">Health needs smartmontools: run <code>sudo ./install.sh</code> on the server to add it.</p>' : ''}
      <p class="body-medium muted">Added a drive? Set it up in <a href="#/tools?drives">Server tools, Drives</a>.</p>
      <p class="body-medium muted">Warns under ${esc(String(t.percent ?? 10))}% or ${esc(String(t.gb ?? 20))} GB free. Change it with <code>DISK_WARN_PCT</code> and <code>DISK_WARN_GB</code> in <code>/etc/wapa-box.conf</code>.</p>`;
  }

  async function refreshDisks() {
    if (stopped) return;
    const r = await sysRequest('/status/disks.json');
    if (stopped) return;
    showDisks(r);
    if (r.status === 200) tellDisks(r.data);   // on screen now, so the bell needn't tell them
    clearTimeout(diskTimer);
    diskTimer = setTimeout(refreshDisks, DISK_POLL_MS);
  }

  // ---------- VPN for downloads ----------

  // Only while it's on (vpn.py's report, /status/vpn.json, is there): like the TV screen's tile,
  // nothing shows when it's off. Turning it on or off is in Server tools, VPN.
  let vpnTimer = null;
  async function refreshVpn() {
    if (stopped) return;
    const r = await sysRequest('/status/vpn.json');
    if (stopped) return;
    const box = $('#vpn-box');
    box.hidden = r.status !== 200 || !r.data || typeof vpnState !== 'function';
    if (!box.hidden) {
      const s = vpnState(r.data);
      box.dataset.state = s.up ? 'up' : 'down';
      $('#vpn-sys-body').innerHTML = `
        <p class="label-large sys-label" data-tone="${s.tone}">${px('antenna')}${esc(s.title)} <span class="muted">· checked ${esc(ago(r.data.checked))}</span></p>
        ${s.text ? `<p class="body-medium sys-status" data-tone="${s.tone === 'bad' ? 'bad' : ''}">${esc(s.text)}</p>` : ''}
        ${vpnFactsHtml(r.data)}
        ${vpnEventsHtml(r.data, 3)}
        <p class="body-medium muted">Only Transmission goes through it. Turn it off, or change its config, in <a href="#/tools?vpn">Server tools → VPN</a>.</p>`;
    }
    clearTimeout(vpnTimer);
    vpnTimer = setTimeout(refreshVpn, 60e3);
  }

  // Who may sign in from outside with a password alone (set on the Accounts page), beside the
  // rest of the lockdown so an exemption isn't forgotten. Nothing shows when the sign-in service
  // can't say (an older install).
  async function showExempt() {
    const [users, signin] = await Promise.all([api('/Users', { track: false }).catch(() => null), signInUsers()]);
    if (stopped || !Array.isArray(users) || !signin?.exemptKnown) return;
    const names = exemptNames(users, signin.exempt);
    const el = $('#lock-twofa');
    el.innerHTML = `${esc(exemptLine(names))}${names.length ? ' · <a href="#/accounts">Accounts</a>' : ''}`;
    el.classList.toggle('muted', !names.length);
    el.hidden = false;
  }

  // Each change is saved on the server at once.
  async function saveAuto(change) {
    const next = { ...auto, ...change };
    const r = await sysRequest(`/status/system/auto/${next.mode}/${next.hour}/${next.requireChecks ? 'checks' : 'nochecks'}`, 'POST');
    if (stopped) return;
    if (r.status === 200 && r.data) {
      auto = r.data;
      snackbar(`Automatic wapa-box updates: ${autoSettingText(auto)}`);
    } else {
      snackbar(r.data?.error || "The setting wasn't saved.");
    }
    showAuto();
  }
  $('#auto-mode').onchange = e => saveAuto({ mode: e.target.value });
  $('#auto-hour').onchange = e => saveAuto({ hour: Number(e.target.value) });
  $('[data-auto="requireChecks"]').onclick = () => { if (auto) saveAuto({ requireChecks: !auto.requireChecks }); };

  // ---------- Server status ----------

  let healthTimer = null;
  let health = null;
  let enc = null;   // Jellyfin's transcoding settings

  function tile(label, value, { meter, tone = '', wide = false } = {}) {
    return `<div class="srv-tile${wide ? ' srv-wide' : ''}" data-tone="${tone}">
      <span class="label-medium muted">${esc(label)}</span>
      <span class="body-medium srv-value">${value}</span>
      ${meter === undefined ? '' : `<span class="srv-meter" aria-hidden="true"><span style="width:${Math.min(100, Math.max(0, meter * 100)).toFixed(1)}%"></span></span>`}
    </div>`;
  }

  function showHealth() {
    const g = $('#srv-grid');
    if (!health) {
      g.innerHTML = `<p class="body-medium muted">The server's status isn't available. If this install is older, run sudo ./install.sh on the server.</p>`;
      $('#srv-services').innerHTML = '';
      showHw();
      return;
    }
    const h = health;
    const port = h.port || '8080';
    $('#srv-name').textContent = h.name || '';
    const links = [...(h.mdns ? [`${h.name}.local`] : []), ...(h.addresses || [])]
      .map(a => `<a href="http://${esc(a)}:${esc(port)}/">${esc(a)}:${esc(port)}</a>`).join(' · ');
    const used = h.memory.total - h.memory.available;
    const hot = (h.temps || []).some(t => t.c >= (HOT[t.kind] || 90));
    const temps = (h.temps || []).map(t => `${t.kind} ${t.c} °C`).join(' · ');
    const disks = (h.disks || []).map(d => {
      const low = d.avail < 10e9 || d.avail < d.size * 0.05;
      return tile(d.mount, `${bytes(d.avail)} free of ${bytes(d.size)}${low ? ' · nearly full' : ''}`, { meter: 1 - d.avail / d.size, tone: low ? 'warn' : '' });
    }).join('');
    g.innerHTML = `
      ${tile('Reachable at', links || 'No network address', { wide: true })}
      ${tile('Up for', esc(uptimeText(h.uptime)))}
      ${tile('Load', `${h.load[0].toFixed(2)} on ${h.cpus} cores`, { meter: h.load[0] / h.cpus, tone: h.load[0] > h.cpus ? 'warn' : '' })}
      ${tile('Memory', `${bytes(used)} of ${bytes(h.memory.total)} in use`, { meter: used / h.memory.total })}
      ${temps ? tile('Temperature', esc(temps) + (hot ? ' · running hot' : ''), { tone: hot ? 'warn' : '' }) : ''}
      ${h.kiosk ? tile('TV screen', `${h.kiosk.running ? 'Showing wapa-box' : 'Stopped'}
          <button class="btn btn-tonal btn-small state srv-tile-btn" type="button" data-kiosk>${h.kiosk.running ? 'Restart' : 'Start'}</button>`,
        { tone: h.kiosk.running ? '' : 'warn' }) : ''}
      ${disks}`;
    $('#srv-services').innerHTML = (h.services || []).map(x => `
      <li data-state="${esc(x.state)}"><span class="srv-dot" aria-hidden="true"></span>${esc(x.name)} <span class="muted">${esc(x.state === 'active' ? 'running' : x.state)}</span></li>`).join('');
    showHw();
  }

  function showHw() {
    const st = hwState(health?.gpu, enc);
    const label = { on: 'Turn on', off: 'Turn off' }[st.action];
    $('#srv-hw').dataset.tone = st.tone;
    $('#srv-hw').innerHTML = `
      ${px('tv')}
      <div class="srv-hw-text">
        <p class="label-large">Hardware transcoding</p>
        <p class="title-medium">${esc(st.title)}</p>
        ${st.text ? `<p class="body-medium muted">${esc(st.text)}</p>` : ''}
      </div>
      <div class="actions">
        ${label ? `<button class="btn btn-filled state" type="button" data-hw="${st.action}">${label}</button>` : ''}
        ${health ? '<button class="btn btn-tonal state" type="button" data-hw="test">Test again</button>' : ''}
      </div>`;
  }

  async function refreshHealth() {
    if (stopped) return;
    const r = await sysRequest('/status/system/health');
    if (stopped) return;
    health = r.status === 200 ? r.data : null;
    if (!enc) enc = await api('/System/Configuration/encoding', { track: false }).catch(() => null);
    if (stopped) return;
    showHealth();
    clearTimeout(healthTimer);
    healthTimer = setTimeout(refreshHealth, SYS_HEALTH_MS);
  }

  // The TV screen: closing its browser starts it afresh (kiosk.sh), or greetd starts it if it stopped.
  $('#srv-grid').addEventListener('click', async e => {
    const b = e.target.closest('[data-kiosk]');
    if (!b) return;
    b.disabled = true;
    const r = await sysRequest('/status/system/kiosk', 'POST');
    if (stopped) return;
    snackbar(r.status === 202 ? 'The TV screen is starting again' : (r.data?.error || "The TV screen didn't restart."));
    setTimeout(refreshHealth, 4000);
  });

  $('#srv-hw').addEventListener('click', async e => {
    const b = e.target.closest('[data-hw]');
    if (!b || b.disabled) return;
    b.disabled = true;
    try {
      if (b.dataset.hw === 'test') {
        b.textContent = 'Testing…';
        const r = await sysRequest('/status/system/gpu', 'POST');
        if (r.status !== 202) { b.textContent = 'Test again'; throw new Error(r.data?.error || "The test didn't start."); }
        // The test takes a few seconds; the result's time changes when it's done.
        const before = health?.gpu?.checked;
        for (let i = 0; i < 20 && !stopped; i++) {
          await new Promise(res => setTimeout(res, 1500));
          const h = await sysRequest('/status/system/health');
          if (h.status === 200 && h.data.gpu?.checked !== before) { health = h.data; break; }
        }
        if (!stopped) { showHealth(); snackbar('Graphics card test finished'); }
        return;
      }
      const cur = await api('/System/Configuration/encoding', { track: false });
      const next = b.dataset.hw === 'on' ? { ...cur, ...health.gpu.jellyfin } : { ...cur, HardwareAccelerationType: 'none' };
      await api('/System/Configuration/encoding', { method: 'POST', body: next, track: false });
      enc = next;
      showHw();
      snackbar(b.dataset.hw === 'on' ? `Jellyfin now transcodes on ${health.gpu.card}` : 'Jellyfin now transcodes on the CPU');
    } catch (err) {
      snackbar(err.message);
      if (b.isConnected) b.disabled = false;
    }
  });

  cleanup = () => { stopped = true; clearTimeout(timer); clearTimeout(healthTimer); clearTimeout(impTimer); clearTimeout(diskTimer); clearTimeout(vpnTimer); clearTimeout(repTimer); sysDialog?.close(); };

  // The server tools' log: only admins with two-factor on may read it (nginx asks the sign-in service).
  async function showToolsLog() {
    const r = await sysRequest('/status/tools/log');
    if (stopped) return;
    $('#sys-tools-log').innerHTML = r.status === 200 ? toolsLogHtml(r.data?.entries, 15)
      : r.status === 401 || r.status === 403
        ? '<p class="body-medium muted">Turn on two-factor for your account to see it (<a href="#/settings">Settings → Sign-in security</a>).</p>'
        : `<p class="body-medium muted">The log isn't available here. Server tools work from home, on an install that has them (sudo ./install.sh).</p>`;
  }

  showWaiting(await fetchUpdates());
  await Promise.all([refresh(), refreshHealth(), refreshAuto(), refreshImports(), refreshDisks(), refreshVpn(), showExempt(), showToolsLog(), refreshRepair()]);
}

// A system update started from this browser: says when it's done, unless its page is showing.
async function checkSystemRun() {
  const watch = store.get(notifyKey('sysWatch'));
  if (!watch || document.body.dataset.page === 'system') return;
  const s = await sysStatus();
  if (!s) return;
  if (s.state === 'running') {
    if (watch === 'pending') store.set(notifyKey('sysWatch'), s.started);
    return;
  }
  if (watch !== s.started) return;
  store.set(notifyKey('sysWatch'), null);
  notify({
    kind: 'updates', id: `sys:${s.started}`, href: '#/system',
    title: `${sysWhat(s)} ${s.state === 'done' ? 'finished' : 'had problems'}`,
    text: sysSummary(s) + (s.restartNeeded ? '. Restart the server to finish' : ''),
  });
}
