// Jellyseerr's jobs: its scheduled scans and syncs, on a tab of the Requests page. Run one now,
// stop one that's running, pause or resume one, or give it a new schedule; and, for Jellyseerr's
// own admins, its caches. Also the Accounts page's "Jellyseerr" level (none, manage requests,
// manage requests and jobs), which Jellyfin admins set for trusted accounts.
//
// Jobs go through nginx at /seerr-jobs/ (see nginx.conf): access.sh checks the wapa-box level, and
// nginx calls Jellyseerr with its API key, so a trusted account needs no Jellyseerr admin rights.
// When that isn't set up (a Jellyseerr on another machine), a Jellyseerr admin's own session is
// used instead. "Manage requests" is Jellyseerr's own permission, set on the matching Jellyseerr
// user from the admin's session, so Jellyseerr itself allows approving and declining.
//
// Jellyseerr has no pause: pausing moves the job to a schedule that comes round once every four
// years (4 am on 29 February; node-schedule refuses dates that never come, like 31 February, and
// a refused schedule saved in Jellyseerr's settings would break its jobs list at the next start).
// The schedule before the pause is kept in this browser, and Jellyseerr's defaults cover the rest.

const SEERR_JOBS = '/seerr-jobs/settings/jobs';
const PAUSE_CRON = '0 0 4 29 2 *';
const SEERR_ADMIN = 2;
// Jellyseerr's own default schedules (its settings defaults, Seerr 3.5), for Resume.
const SEERR_DEFAULT_SCHEDULES = {
  'plex-recently-added-scan': '0 */5 * * * *',
  'plex-full-scan': '0 0 3 * * *',
  'plex-watchlist-sync': '0 */3 * * * *',
  'plex-refresh-token': '0 0 5 * * *',
  'radarr-scan': '0 0 4 * * *',
  'sonarr-scan': '0 30 4 * * *',
  'availability-sync': '0 0 5 * * *',
  'download-sync': '0 * * * * *',
  'download-sync-reset': '0 0 1 * * *',
  'jellyfin-recently-added-scan': '0 */5 * * * *',
  'jellyfin-full-scan': '0 0 3 * * *',
  'image-cache-cleanup': '0 0 5 * * *',
  'process-blocklisted-tags': '0 30 1 */7 * *',
};
const SCHEDULE_PRESETS = [
  ['0 */5 * * * *', 'Every 5 minutes'],
  ['0 */15 * * * *', 'Every 15 minutes'],
  ['0 0 * * * *', 'Every hour'],
  ['0 0 */6 * * *', 'Every 6 hours'],
  ['0 0 3 * * *', 'Every day at 03:00'],
  ['0 0 3 * * 0', 'Every Sunday at 03:00'],
];

// ---------- Schedules in plain words ----------

// Seconds, minutes, hours, day of month, month, day of week (0 and 7 are Sunday).
const CRON_RANGES = [[0, 59, 'seconds'], [0, 59, 'minutes'], [0, 23, 'hours'], [1, 31, 'day of the month'], [1, 12, 'month'], [0, 7, 'day of the week']];
const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

// The values a field allows, or null when it doesn't parse. Numbers only (as nginx passes on):
// *, n, a-b, with an optional /step, joined by commas.
function cronValues(field, [lo, hi]) {
  const out = new Set();
  for (const part of field.split(',')) {
    const m = /^(\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(part);
    if (!m) return null;
    const step = m[4] === undefined ? 1 : +m[4];
    let a = lo, b = hi;
    if (m[1] !== '*') {
      a = +m[2];
      b = m[3] !== undefined ? +m[3] : (m[4] !== undefined ? hi : a);
    }
    if (step < 1 || a < lo || b > hi || a > b) return null;
    for (let v = a; v <= b; v += step) out.add(v);
  }
  return out;
}

// '' when Jellyseerr will take the schedule, else what's wrong with it, in plain words.
function cronProblem(cron) {
  const fields = String(cron ?? '').trim().split(/\s+/);
  if (fields.length !== 6) return 'A schedule has six parts: seconds, minutes, hours, day of the month, month, and day of the week.';
  const sets = [];
  for (let i = 0; i < 6; i++) {
    const v = cronValues(fields[i], CRON_RANGES[i]);
    if (!v) return `The ${CRON_RANGES[i][2]} part (${fields[i]}) isn't right: use numbers from ${CRON_RANGES[i][0]} to ${CRON_RANGES[i][1]}, *, ranges like 1-5, steps like */10, or lists like 1,15.`;
    sets.push(v);
  }
  // A day of the month that no chosen month has (31 February) never comes, and Jellyseerr refuses it.
  const [, , , days, months] = sets;
  if (![...months].some(mo => [...days].some(d => d <= MONTH_DAYS[mo - 1]))) return 'That date never comes, so the job would never run.';
  return '';
}

const isPaused = cron => String(cron ?? '').trim().split(/\s+/).join(' ') === PAUSE_CRON;
const two = n => String(n).padStart(2, '0');

// A schedule in words: the usual shapes, else the schedule itself.
function cronWords(cron) {
  const f = String(cron ?? '').trim().split(/\s+/);
  if (isPaused(cron)) return 'Paused';
  if (f.length !== 6 || cronProblem(cron)) return `Custom: ${String(cron ?? '').trim()}`;
  const [s, m, h, dom, mon, dow] = f;
  const num = x => /^\d+$/.test(x);
  const every = x => /^\*\/(\d+)$/.exec(x)?.[1];
  const plural = (n, word) => (+n === 1 ? `Every ${word}` : `Every ${+n} ${word}s`);
  const rest = dom === '*' && mon === '*' && dow === '*';
  if (rest && s === '*' && m === '*' && h === '*') return 'Every second';
  if (rest && every(s) && m === '*' && h === '*') return plural(every(s), 'second');
  if (rest && num(s) && m === '*' && h === '*') return 'Every minute';
  if (rest && num(s) && every(m) && h === '*') return plural(every(m), 'minute');
  if (rest && num(s) && num(m) && h === '*') return +m === 0 ? 'Every hour' : `Every hour at ${two(m)} past`;
  if (rest && num(s) && num(m) && every(h)) return `${plural(every(h), 'hour')}${+m ? `, at ${two(m)} past` : ''}`;
  if (!num(s) || !num(m) || !num(h)) return `Custom: ${f.join(' ')}`;
  const at = `at ${two(h)}:${two(m)}`;
  if (rest) return `Every day ${at}`;
  if (mon === '*' && dom === '*' && num(dow)) return `Every ${WEEKDAYS[+dow]} ${at}`;
  if (mon === '*' && dow === '*' && every(dom)) return `${plural(every(dom), 'day')} ${at}`;
  if (mon === '*' && dow === '*' && num(dom)) return `Every month on day ${+dom} ${at}`;
  return `Custom: ${f.join(' ')}`;
}

// The schedule to go back to on Resume: the one kept here at Pause, else Jellyseerr's default.
const PAUSED_KEY = 'wapa.seerrJobs.before';
function pausedBefore() {
  try { return JSON.parse(localStorage.getItem(PAUSED_KEY) || '{}') || {}; } catch { return {}; }
}
function rememberBefore(id, cron) {
  const all = pausedBefore();
  if (cron == null) delete all[id]; else all[id] = cron;
  try { localStorage.setItem(PAUSED_KEY, JSON.stringify(all)); } catch { /* private window: the defaults remain */ }
}
const resumeSchedule = id => {
  const kept = pausedBefore()[id];
  return kept && !isPaused(kept) && !cronProblem(kept) ? kept : SEERR_DEFAULT_SCHEDULES[id] || '0 0 3 * * *';
};

// ---------- Talking to Jellyseerr ----------

// 'proxy' (through nginx, for admins and trusted accounts) or 'direct' (a Jellyseerr admin's own
// session), found out on the first call.
let jobsRoute = null;
const jobsFail = (message, status) => Object.assign(new Error(message), { status });

function jobsError(status, data, route) {
  const said = data?.message || data?.error || '';
  if (status === 401) return route === 'proxy'
    ? 'From outside the home network this needs a sign-in with two-factor. Sign out and in again with your code.'
    : 'Jellyseerr wants you to sign in again.';
  if (status === 403) {
    if (/csrf/i.test(said)) return 'Jellyseerr turned it down (its CSRF protection). Reload the page and try again.';
    return route === 'proxy'
      ? "Your account isn't allowed to manage Jellyseerr's jobs. An admin can allow it on the Accounts page."
      : 'Jellyseerr says you need admin rights for this.';
  }
  if (status === 400) return 'Jellyseerr did not accept that schedule.';
  if (status === 404) return "Jellyseerr doesn't have that job. It may have restarted: refresh the list.";
  if (status === 502 || status === 503 || status === 504) return "Jellyseerr isn't answering. Is it running?";
  return said || `Jellyseerr returned ${status}.`;
}

// what: '' (the list), '/<id>/run', '/<id>/cancel', or '/<id>/schedule' with a cron.
async function jobsCall(what = '', cron = null) {
  const method = what ? 'POST' : 'GET';
  if (jobsRoute !== 'direct') {
    const headers = { Accept: 'application/json' };
    if (session?.token) headers.Authorization = authHeader(session.token);
    const xsrf = document.cookie.match(/(?:^|; )XSRF-TOKEN=([^;]+)/);
    if (xsrf) headers['X-XSRF-TOKEN'] = decodeURIComponent(xsrf[1]);
    const url = SEERR_JOBS + what + (cron ? `/${cron.trim().split(/\s+/).join('_')}` : '');
    const res = await fetch(url, { method, headers, cache: 'no-store' }).catch(() => null);
    if (!res) throw jobsFail("The server didn't answer.", 0);
    const json = (res.headers.get('content-type') || '').includes('json');
    // Jellyseerr answers in JSON; nginx's own refusals (the permission check, Jellyseerr down)
    // aren't. Without the route (an older install, or a Jellyseerr elsewhere), nginx answers with
    // the app's own page or a plain 404: then a Jellyseerr admin's own session can still do it.
    if (json || [401, 403, 502, 503, 504].includes(res.status)) {
      const data = json ? await res.json().catch(() => null) : null;
      if (!res.ok) throw jobsFail(jobsError(res.status, data, 'proxy'), res.status);
      jobsRoute = 'proxy';
      return data;
    }
    const st = await seerrStatus();
    if (!((st.user?.permissions || 0) & SEERR_ADMIN)) {
      throw jobsFail("This server can't pass Jellyseerr's jobs on (its API key isn't on this machine), and only Jellyseerr's own admins can reach them directly.", 404);
    }
    jobsRoute = 'direct';
  }
  try {
    return await seerr(`/settings/jobs${what}`, { method, body: cron ? { schedule: cron.trim().split(/\s+/).join(' ') } : undefined });
  } catch (err) {
    throw jobsFail(err.status ? jobsError(err.status, { message: err.message }, 'direct') : err.message, err.status);
  }
}

// Whether this account sees the Jobs tab: wapa-box says it may, or it's a Jellyseerr admin.
async function seerrJobsAllowed() {
  const who = await me().catch(() => ({}));
  if (who?.seerr === 'jobs' || who?.admin) return true;
  const st = await seerrStatus();
  return ((st.user?.permissions || 0) & SEERR_ADMIN) !== 0;
}

// ---------- Confirmations ----------

let seerrDialog = null;
function seerrDialogShow(html) {
  if (!seerrDialog) {
    seerrDialog = document.createElement('dialog');
    seerrDialog.className = 'request-dialog';
    seerrDialog.addEventListener('click', e => { if (e.target === seerrDialog) seerrDialog.close(); });
    document.body.append(seerrDialog);
  }
  seerrDialog.onclose = null;
  seerrDialog.innerHTML = html;
  if (!seerrDialog.open) seerrDialog.showModal();
  return seerrDialog.querySelector('form');
}

// Asks first; resolves true for yes.
function seerrConfirm(title, text, yes) {
  const form = seerrDialogShow(`
    <form method="dialog" class="request-panel">
      <div class="login-head" aria-hidden="true"><span>Requisitions</span><span>Confirm</span></div>
      <h2 class="headline-small">${esc(title)}</h2>
      <p class="body-medium">${esc(text)}</p>
      <div class="actions">
        <button class="btn btn-filled state" type="submit" value="yes">${esc(yes)}</button>
        <button class="btn btn-tonal state" value="no">Keep it</button>
      </div>
    </form>`);
  return new Promise(resolve => {
    form.onsubmit = e => resolve(e.submitter?.value === 'yes');
    seerrDialog.onclose = () => resolve(false);
  });
}

// ---------- The Jobs tab ----------

function jobRow(j) {
  const paused = isPaused(j.cronSchedule);
  const when = paused ? 'Paused' : j.nextExecutionTime ? `Next run ${ago(j.nextExecutionTime)}` : 'No next run';
  const state = j.running ? ['Running', 'busy'] : paused ? ['Paused', 'wait'] : ['Waiting', 'good'];
  const b = (act, text, filled = false) =>
    `<button class="btn btn-small ${filled ? 'btn-filled' : 'btn-tonal'} state" type="button" data-job-act="${act}" data-job="${esc(j.id)}">${text}</button>`;
  return `
    <div class="list-item request-row sj-row" data-job-row="${esc(j.id)}">
      <div class="list-text">
        <div class="title">${esc(j.name || j.id)}</div>
        <div class="meta">${esc(paused ? "Won't run until it's resumed" : `${cronWords(j.cronSchedule)} · ${when}`)}</div>
        <span class="status-tag inline tone-${state[1]}">${state[0]}</span>
      </div>
      <div class="row-actions">
        ${j.running ? b('cancel', 'Cancel') : b('run', 'Run now', true)}
        ${paused ? b('resume', 'Resume') : b('pause', 'Pause')}
        ${b('schedule', 'Schedule')}
      </div>
    </div>`;
}

const kib = n => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.round((n || 0) / 1024)} KB`);

async function seerrJobsPage(view) {
  const [st, who] = await Promise.all([seerrStatus(), me().catch(() => ({}))]);
  const seerrAdmin = ((st.user?.permissions || 0) & SEERR_ADMIN) !== 0;
  view.innerHTML = `
    <div class="enter">
      <p class="kicker">// Requisitions · jobs</p>
      <h1 class="headline-large">Requests</h1>
      ${st.user ? requestTabs('jobs', true) : ''}
      <section class="sys-box" aria-label="Jellyseerr jobs">
        <div class="login-head" aria-hidden="true"><span>Jellyseerr jobs</span><span id="sj-state">Link: standby</span></div>
        <p class="body-medium muted sys-note">Jellyseerr's scans and syncs: what each does on its own, and when. Pause keeps a job
          from running until you resume it; Cancel stops one that's running now.</p>
        <div class="list" id="sj-list"><p class="body-medium muted">Asking Jellyseerr…</p></div>
        <p class="body-medium sys-status" id="sj-status" role="status"></p>
      </section>
      ${seerrAdmin ? `
      <section class="sys-box" aria-label="Jellyseerr caches">
        <div class="login-head" aria-hidden="true"><span>Caches</span><span lang="de" aria-hidden="true">Zwischenspeicher</span></div>
        <p class="body-medium muted sys-note">What Jellyseerr keeps from TMDB and the other services, to answer faster. Flushing one is safe: it fills up again as people browse.</p>
        <div class="list" id="sj-caches"><p class="body-medium muted">Asking Jellyseerr…</p></div>
      </section>` : ''}
      ${who?.admin ? `
      <section class="sys-box" aria-label="Who changed jobs">
        <div class="login-head" aria-hidden="true"><span>Job log</span><span lang="de" aria-hidden="true">Protokoll</span></div>
        <div id="sj-log"><p class="body-medium muted">Reading the log…</p></div>
      </section>` : ''}
    </div>`;

  const list = $('#sj-list');
  const status = $('#sj-status');
  let jobs = [];
  let timer = null;
  const alive = () => list.isConnected;

  async function load() {
    clearTimeout(timer);
    if (!alive()) return;
    try {
      jobs = await jobsCall();
      $('#sj-state').textContent = 'Link: live';
      list.innerHTML = jobs.length ? jobs.map(jobRow).join('')
        : '<p class="body-medium muted">Jellyseerr lists no jobs. Finish its first-run setup first.</p>';
    } catch (err) {
      $('#sj-state').textContent = 'Link: lost';
      list.innerHTML = `<p class="body-medium">${esc(err.message)}</p>`;
      if (err.status === 403 || err.status === 404) return;   // trying again won't change it
    }
    // Every 5 seconds while something runs, else every 30; not while the tab is hidden.
    timer = setTimeout(function tick() {
      if (!alive()) return;
      if (document.hidden) { timer = setTimeout(tick, 5000); return; }
      load();
    }, jobs.some(j => j.running) ? 5000 : 30000);
  }

  async function act(id, what, cron, done) {
    status.textContent = '';
    const j = jobs.find(x => x.id === id);
    try {
      await jobsCall(`/${encodeURIComponent(id)}/${what}`, cron);
      snackbar(done.replace('%s', j?.name || id));
    } catch (err) {
      status.textContent = err.message;
    }
    await load();
    if (what === 'run') setTimeout(load, 1500);   // it may have finished already, or started
  }

  list.onclick = async e => {
    const b = e.target.closest('[data-job-act]');
    if (!b) return;
    const { jobAct, job: id } = b.dataset;
    const j = jobs.find(x => x.id === id);
    if (!j) return;
    b.disabled = true;
    if (jobAct === 'run') await act(id, 'run', null, '%s: started.');
    else if (jobAct === 'cancel') await act(id, 'cancel', null, '%s: stopped.');
    else if (jobAct === 'pause') {
      rememberBefore(id, j.cronSchedule);
      await act(id, 'schedule', PAUSE_CRON, '%s: paused. It won\'t run until you resume it.');
    } else if (jobAct === 'resume') {
      const back = resumeSchedule(id);
      await act(id, 'schedule', back, `%s: resumed, ${cronWords(back).toLowerCase()}.`);
      if (!isPaused(jobs.find(x => x.id === id)?.cronSchedule)) rememberBefore(id, null);
    } else if (jobAct === 'schedule') {
      b.disabled = false;
      scheduleDialog(j);
    }
  };

  function scheduleDialog(j) {
    const cur = isPaused(j.cronSchedule) ? resumeSchedule(j.id) : j.cronSchedule;
    const preset = SCHEDULE_PRESETS.some(([c]) => c === cur) ? cur : 'custom';
    const form = seerrDialogShow(`
      <form method="dialog" class="request-panel" id="sj-form">
        <div class="login-head" aria-hidden="true"><span>Jellyseerr jobs</span><span>Schedule</span></div>
        <h2 class="headline-small">${esc(j.name || j.id)}</h2>
        <p class="body-medium muted">Now: ${esc(cronWords(j.cronSchedule))}.${SEERR_DEFAULT_SCHEDULES[j.id] ? ` Jellyseerr's default: ${esc(cronWords(SEERR_DEFAULT_SCHEDULES[j.id]).toLowerCase())}.` : ''}</p>
        <div class="field"><span>How often</span>
          <label class="select"><span class="material-symbols-sharp" aria-hidden="true">schedule</span>
          <select name="preset" aria-label="How often">
            ${SCHEDULE_PRESETS.map(([c, t]) => `<option value="${c}" ${c === preset ? 'selected' : ''}>${t}</option>`).join('')}
            <option value="custom" ${preset === 'custom' ? 'selected' : ''}>Custom (cron)</option>
          </select>
          </label>
        </div>
        <label class="field" id="sj-custom"><span>Cron: seconds, minutes, hours, day, month, weekday</span>
          <input name="cron" value="${esc(cur)}" spellcheck="false" autocomplete="off" placeholder="0 0 3 * * *">
        </label>
        <p class="body-medium" id="sj-words" aria-live="polite"></p>
        <p class="error-text" role="alert"></p>
        <div class="actions">
          <button class="btn btn-filled state" type="submit" value="save">Save</button>
          <button class="btn btn-tonal state" value="close">Cancel</button>
        </div>
      </form>`);
    const custom = form.querySelector('#sj-custom');
    const words = form.querySelector('#sj-words');
    const err = form.querySelector('.error-text');
    const picked = () => (form.preset.value === 'custom' ? form.cron.value.trim().split(/\s+/).join(' ') : form.preset.value);
    const show = () => {
      custom.style.display = form.preset.value === 'custom' ? '' : 'none';
      const p = cronProblem(picked());
      words.textContent = p ? '' : isPaused(picked()) ? 'That is the pause schedule: the job would show as paused.' : `Runs: ${cronWords(picked()).toLowerCase()}.`;
      err.textContent = form.preset.value === 'custom' && form.cron.value.trim() ? p : '';
    };
    form.preset.onchange = show;
    form.cron.oninput = show;
    show();
    form.onsubmit = async e => {
      if (e.submitter?.value !== 'save') return;
      e.preventDefault();
      const cron = picked();
      const p = cronProblem(cron);
      if (p) { err.textContent = p; return; }
      e.submitter.disabled = true;
      try {
        await jobsCall(`/${encodeURIComponent(j.id)}/schedule`, cron);
        if (!isPaused(cron)) rememberBefore(j.id, null);
        seerrDialog.close();
        snackbar(`${j.name || j.id}: ${cronWords(cron).toLowerCase()}.`);
        load();
      } catch (x) {
        err.textContent = x.message;
        e.submitter.disabled = false;
      }
    };
  }

  async function loadCaches() {
    const el = $('#sj-caches');
    if (!el) return;
    try {
      const c = await seerr('/settings/cache');
      const img = c.imageCache || {};
      el.innerHTML = (c.apiCaches || []).map(x => `
        <div class="list-item request-row sj-row">
          <div class="list-text">
            <div class="title">${esc(x.name || x.id)}</div>
            <div class="meta">${x.stats?.keys ?? 0} kept · ${x.stats?.hits ?? 0} hits · ${x.stats?.misses ?? 0} misses</div>
          </div>
          <div class="row-actions"><button class="btn btn-small btn-tonal state" type="button" data-flush="${esc(x.id)}">Flush</button></div>
        </div>`).join('') + (img.tmdb || img.avatar ? `
        <p class="body-medium muted sys-note">Pictures kept: ${img.tmdb?.imageCount ?? 0} posters (${kib(img.tmdb?.size)}), ${img.avatar?.imageCount ?? 0} avatars (${kib(img.avatar?.size)}). The Image Cache Cleanup job clears old ones.</p>` : '');
    } catch (err) {
      el.innerHTML = `<p class="body-medium">${esc(err.status === 403 ? 'Jellyseerr says you need admin rights for this.' : err.message)}</p>`;
    }
  }
  const caches = $('#sj-caches');
  if (caches) {
    caches.onclick = async e => {
      const b = e.target.closest('[data-flush]');
      if (!b) return;
      b.disabled = true;
      try {
        await seerr(`/settings/cache/${encodeURIComponent(b.dataset.flush)}/flush`, { method: 'POST' });
        snackbar('Cache flushed.');
      } catch (err) {
        snackbar(err.status === 403 ? 'Jellyseerr says you need admin rights for this.' : err.message);
      }
      loadCaches();
    };
  }

  // Who changed what (nginx writes it; see nginx.conf), newest first. Readable at home only.
  async function loadLog() {
    const el = $('#sj-log');
    if (!el) return;
    const res = await fetch('/status/seerr-jobs.log', { headers: { Authorization: authHeader(session?.token) }, cache: 'no-store' }).catch(() => null);
    const text = res?.ok && !(res.headers.get('content-type') || '').includes('html') ? await res.text() : null;
    const lines = (text || '').split('\n').filter(Boolean).map(l => l.split('\t')).filter(f => f.length >= 6).slice(-15).reverse();
    const what = (act, cron) => (act === 'schedule' ? (isPaused(cron) ? 'paused' : `scheduled: ${cronWords(cron).toLowerCase()}`) : act === 'run' ? 'ran now' : 'cancelled');
    el.innerHTML = lines.length ? `<ul class="sys-items">${lines.map(([t, user, job, act, cron, code]) => `
        <li>${esc(ago(t))}: ${+code === 401 || +code === 403
          ? `<b>${esc(user && user !== '-' ? user : 'Someone')}</b> was refused: ${esc(what(act, cron))} ${esc(job)}`
          : `<b>${esc(user || '?')}</b> ${esc(what(act, cron))} ${esc(job)}${+code >= 400 ? ` <span class="muted">(failed: ${esc(code)})</span>` : ''}`}</li>`).join('')}</ul>`
      : `<p class="body-medium muted">${res?.status === 404 || res?.ok ? 'No changes through wapa-box yet.' : "The log can't be read right now."} Only changes made here are logged, and it can be read from home only.</p>`;
  }

  await load();
  loadCaches();
  loadLog();
}

// ---------- Accounts page: the Jellyseerr level ----------

const SEERR_LEVELS = [['none', 'Jellyseerr: requests only'], ['requests', 'Manage requests'], ['jobs', 'Manage requests and jobs']];
const SEERR_LEVEL_HELP = {
  none: 'Requests titles as Jellyseerr allows them.',
  requests: 'Also approves, declines, retries, and deletes requests (Jellyseerr\'s Manage Requests permission).',
  jobs: 'Also runs, stops, pauses, and reschedules Jellyseerr\'s jobs.',
};
const SEERR_MANAGE_REQUESTS = 16;

// The Accounts page's cell for one account: a select for non-admins, a line for admins.
function seerrLevelCell(u, perms) {
  const id = String(u.Id).replace(/-/g, '').toLowerCase();
  if (u.Policy?.IsAdministrator) return '<span class="body-medium">Requests and jobs (admins always can)</span>';
  if (!perms) return '<span class="body-medium muted">Not available on this install</span>';
  const level = perms.seerr?.[id] || 'none';
  return `
    <label class="select acc-level"><span class="visually-hidden">Jellyseerr for ${esc(u.Name)}</span>
      <select data-seerr-level="${esc(id)}" aria-label="Jellyseerr for ${esc(u.Name)}">
        ${SEERR_LEVELS.map(([v, t]) => `<option value="${v}" ${v === level ? 'selected' : ''}>${t}</option>`).join('')}
      </select>
    </label>`;
}

// Finds the Jellyseerr user made from a Jellyfin account, from the admin's own Jellyseerr session.
async function seerrUserFor(jellyfinId) {
  const want = String(jellyfinId).replace(/-/g, '').toLowerCase();
  for (let skip = 0; skip < 2000; skip += 100) {
    const page = await seerr(`/user?take=100&skip=${skip}`);
    const hit = (page.results || []).find(x => String(x.jellyfinUserId || '').replace(/-/g, '').toLowerCase() === want);
    if (hit) return hit;
    if ((page.results || []).length < 100) return null;
  }
  return null;
}

// Sets an account's level: Jellyseerr's Manage Requests permission first (so the two stay in step
// when that fails), then wapa-box's. Returns { perms, message }; throws with a plain message.
async function setSeerrLevel(u, level) {
  const id = String(u.Id).replace(/-/g, '').toLowerCase();
  const st = await seerrStatus();
  if (!st.ready) throw new Error("Jellyseerr isn't connected on this server.");
  if (!st.user) throw new Error('Link your own Jellyseerr account first (Settings, or the Requests page), so its permissions can be changed.');
  let note = '';
  try {
    const su = await seerrUserFor(id);
    if (!su) {
      if (level !== 'none') throw new Error(`${u.Name} hasn't signed in to Jellyseerr yet, so it has no user to give Manage Requests to. Ask them to open Requests once, then try again.`);
      note = ` (${u.Name} has no Jellyseerr user yet.)`;
    } else {
      const cur = (await seerr(`/user/${su.id}/settings/permissions`)).permissions ?? su.permissions ?? 0;
      const want = level === 'none' ? cur & ~SEERR_MANAGE_REQUESTS : cur | SEERR_MANAGE_REQUESTS;
      if (want !== cur) await seerr(`/user/${su.id}/settings/permissions`, { method: 'POST', body: { permissions: want } });
    }
  } catch (err) {
    if (err.status === 403) throw new Error('Jellyseerr says you need admin rights (Manage Users) to change its permissions.');
    throw err;
  }
  const r = await sysRequest(`/status/system/perms/seerr/${id}/${level}`, 'POST');
  if (r.status !== 200 || !r.data) throw new Error(r.data?.error || "Jellyseerr was changed, but wapa-box's setting didn't save. Try again.");
  return { perms: r.data, message: `${u.Name}: ${SEERR_LEVEL_HELP[level]}${note}` };
}
