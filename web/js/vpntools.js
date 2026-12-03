// The VPN for downloads (vpn.py on the server, PLAN 2.16): Transmission's traffic, and only its,
// goes through Proton VPN over WireGuard, with a forwarded port, and stops while the tunnel is
// down. Optional, and off until an admin turns it on. Here:
//   - the Server tools' VPN tab (#/tools?vpn): on and off, and its WireGuard config (picked here,
//     checked and kept root-only on the server, never shown back), for admins with two-factor on,
//     from home, through system-trigger.sh like the other server tools;
//   - the System page's box, only while it's on (like the TV screen's tile, nothing when it's off);
//   - the Downloads page's line when downloads are paused because the tunnel is down, and nothing
//     at all when it's off.
// The details (exit country, forwarded port, last handshake) are admins': /status/vpn.json and
// /status/tools/vpn. Anyone who may see downloads only learns on and up (/tr/view/vpn).

const VPN_STALE_MS = 5 * 60e3;   // the watcher reports every 45 seconds; past this it isn't watching
const VPN_CONF_MAX = 16384;      // bytes, as nginx and vpn.py allow
const VPN_POLL_MS = 15000;
const vpnAgo = t => (typeof ago === 'function' ? ago(t) : String(t));

// A country's name from its code (NL: Netherlands), or the code when the browser can't say.
function vpnCountry(code) {
  if (!code) return 'unknown';
  if (!/^[A-Z]{2}$/.test(code)) return String(code);
  try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(code) || code; } catch { return code; }
}

// The watcher's report (vpn.json) in words: { up, tone, title, text }. A report older than a few
// minutes means nothing is watching, so that counts as down too.
function vpnState(s, now = Date.now()) {
  if (!s || typeof s !== 'object' || !s.checked) {
    return { up: false, tone: 'warn', title: 'No report yet', text: "The VPN's watcher hasn't reported yet. It looks every 45 seconds." };
  }
  if (!(now - Date.parse(s.checked) < VPN_STALE_MS)) {
    return { up: false, stale: true, tone: 'bad', title: 'Not watched',
      text: `The watcher last reported ${vpnAgo(s.checked)}, so downloads may be paused. On the server: systemctl status wapa-box-vpn-watch` };
  }
  if (!s.connected) return { up: false, tone: 'bad', title: 'Down: downloads are paused', text: s.message || 'The tunnel is down.' };
  if (!s.port) return { up: true, tone: 'warn', title: 'Connected, but no forwarded port', text: s.portError || s.message || '' };
  if (s.transmissionError) return { up: true, tone: 'warn', title: 'Connected', text: s.transmissionError };
  return { up: true, tone: '', title: 'Connected', text: `Peers reach Transmission on port ${s.port}.` };
}

// The facts under it, as [name, value] pairs: no address, no key.
function vpnFacts(s) {
  if (!s || typeof s !== 'object') return [];
  const facts = [['Exit country', `${vpnCountry(s.country)}${s.server ? ` (server ${s.server})` : ''}`]];
  facts.push(['Forwarded port', s.port ? `${s.port}${s.portSince ? `, since ${vpnAgo(s.portSince)}` : ''}` : 'none']);
  facts.push(['Last handshake', s.handshake ? vpnAgo(s.handshake) : 'none yet']);
  if (s.since) facts.push([s.connected ? 'Up' : 'Down', `since ${vpnAgo(s.since)}`]);
  return facts;
}
const vpnFactsHtml = s => {
  const f = vpnFacts(s);
  return f.length ? `<dl class="facts vpn-facts">${f.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>` : '';
};
const vpnEventsHtml = (s, shown = 5) => (Array.isArray(s?.events) && s.events.length ? `
  <ol class="sys-steps vpn-events" aria-label="What happened lately">${s.events.slice(0, shown).map(e => `
    <li class="sys-step" data-state="${/went down|Restarted/.test(e.text || '') ? 'failed' : 'done'}">
      <span class="sys-mark" aria-hidden="true">[${/went down|Restarted/.test(e.text || '') ? '!!' : 'OK'}]</span>
      <span class="sys-step-text"><span>${esc(e.text || '')}</span><span class="muted">${esc(vpnAgo(e.at))}</span></span>
    </li>`).join('')}</ol>` : '');

// The Downloads page's line, from /tr/view/vpn ({on, up, checked}): '' when there's nothing to say
// (off, no file, or up and watched).
function vpnPausedText(p, now = Date.now()) {
  if (!p || p.on !== true) return '';
  if (p.up === true && now - Date.parse(p.checked) < VPN_STALE_MS) return '';
  return "Paused: the VPN is down. Downloads wait for the tunnel, so nothing goes out on the home connection.";
}

// What's wrong with a picked file before it's sent ('' when nothing; the server checks it fully).
function vpnFileProblem(file) {
  if (!file) return 'Pick the WireGuard config file from Proton (a .conf file).';
  if (!file.size) return 'That file is empty.';
  if (file.size > VPN_CONF_MAX) return "That's too big for a WireGuard config (Proton's are under 1 KB). Is it the right file?";
  return '';
}

// ---------- Server tools: the VPN tab ----------

function vpnSectionHtml() {
  return `
      <section class="sys-box" data-tools-tab="vpn" aria-label="VPN" id="vpn-tools" hidden>
        <div class="login-head" aria-hidden="true"><span>VPN for downloads</span><span>Proton VPN · WireGuard</span></div>
        <div id="vpn-body" aria-live="polite"><p class="body-medium muted">Asking the server…</p></div>
        <input type="file" id="vpn-file" accept=".conf,text/plain" hidden>
      </section>`;
}

// ctx: { start(path, ask) for a long action (admintools.js), busy(), refreshLog() }.
function vpnMount(page, ctx) {
  let info = null;        // GET /status/tools/vpn
  let problems = null;    // what was wrong with the last file picked: { error, problems }
  let lastJob = null;
  let shown = false;
  let loading = null;
  let timer = null;
  let pick = null;        // what the picked file is for: 'setup' or 'replace'

  const askYes = (title, text, button) => sysConfirm(`
      <form method="dialog" class="request-panel sys-confirm">
        <div class="login-head" aria-hidden="true"><span>VPN for downloads</span><span>Confirm</span></div>
        <h2 class="headline-small">${esc(title)}</h2>
        <p class="body-medium">${esc(text)}</p>
        <div class="actions">
          <button class="btn btn-filled state" type="submit" value="yes">${esc(button)}</button>
          <button class="btn btn-tonal state" value="no">Cancel</button>
        </div>
      </form>`);

  async function load() {
    if (loading) return loading;
    loading = sysRequest('/status/tools/vpn').then(r => {
      info = r.status === 200 ? r.data : { error: r.data?.error || "The server didn't answer." };
      loading = null;
      render();
    });
    return loading;
  }
  function poll() {
    clearTimeout(timer);
    if (!shown) return;
    timer = setTimeout(async () => { if (!document.hidden) await load(); poll(); }, VPN_POLL_MS);
  }

  const jobHtml = () => (lastJob && /^vpn-/.test(lastJob.action || '')
    ? (l => `<p class="body-medium sys-status" id="vpn-job" role="status" data-tone="${l.tone}">${esc(l.text)}</p>`)(jobLine(lastJob)) : '');
  const problemsHtml = () => (problems ? `
      <div class="vpn-problems" role="alert">
        <p class="body-medium sys-status" data-tone="bad">${esc(problems.error || "That file can't be used.")}</p>
        ${problems.problems?.length ? `<ul class="body-medium">${problems.problems.map(p => `<li>${esc(p)}</li>`).join('')}</ul>` : ''}
      </div>` : '');
  const how = `
      <ol class="body-medium vpn-how">
        <li>On <b>account.protonvpn.com</b>, open <b>Downloads</b>, then <b>WireGuard configuration</b>.</li>
        <li>Name it (wapa-box), pick <b>GNU/Linux</b>, and turn on <b>NAT-PMP (Port Forwarding)</b>.</li>
        <li>Pick a server with the <b>P2P</b> icon (two arrows) and <b>Create</b>, then <b>Download</b> the .conf file.</li>
        <li>Pick that file here. It's checked, and kept on the server where only root can read it.</li>
      </ol>`;

  function render() {
    const box = page.querySelector('#vpn-body');
    if (!box || !info) return;
    const busy = ctx.busy();
    const dis = busy ? ' disabled' : '';
    if (info.error) { box.innerHTML = `<p class="body-medium sys-status" data-tone="bad">${esc(info.error)}</p>`; return; }
    if (!info.transmission) {
      box.innerHTML = emptyState('antenna', 'No Transmission here',
        'The VPN for downloads is for a Transmission on this server. Add one with sudo ./install.sh --with-transmission (or ./setup.sh install).');
      return;
    }
    const cfg = info.config || {};
    const cfgLine = info.configured ? `<p class="body-medium muted sys-note" id="vpn-config">Config: ${cfg.problem ? esc(cfg.problem)
      : `server ${esc(cfg.server || 'not named in it')}, exit country ${esc(vpnCountry(cfg.country))}${cfg.forwarding === true ? ', port forwarding on' : ''}`}.</p>` : '';
    const sw = on => `
      <div class="chips"><button class="chip state" type="button" id="vpn-switch" aria-pressed="${on}"${dis}>
        <span class="material-symbols-sharp chip-check" aria-hidden="true">check</span>VPN for downloads</button></div>`;
    const configBtns = `
      <div class="actions">
        <button class="btn btn-tonal btn-small state" type="button" id="vpn-replace"${dis}>
          <span class="material-symbols-sharp" aria-hidden="true">upload_file</span><span>Replace the config</span></button>
        <button class="btn btn-tonal btn-small state" type="button" id="vpn-remove"${dis}>
          <span class="material-symbols-sharp" aria-hidden="true">delete</span><span>Remove the config</span></button>
      </div>`;
    if (!info.configured && !info.on) {
      box.dataset.state = 'none';
      box.innerHTML = `
        ${emptyState('antenna', 'Not set up', "Downloads use the home connection directly. With the VPN, only Transmission's traffic goes through Proton VPN (a paid plan with P2P servers), with a forwarded port so peers can reach it, and downloads stop while the tunnel is down. Jellyfin and the rest keep the normal connection.")}
        ${how}
        <div class="actions">
          <button class="btn btn-filled state" type="button" id="vpn-setup"${dis}>
            <span class="material-symbols-sharp" aria-hidden="true">upload_file</span><span>Pick the config file and set it up</span></button>
        </div>
        ${problemsHtml()}${jobHtml()}
        <p class="body-medium muted sys-note">Or in a terminal on the server, in the wapa-box folder: <code>sudo ./setup.sh vpn</code></p>`;
      return;
    }
    if (!info.on) {
      box.dataset.state = 'off';
      box.innerHTML = `
        ${sw(false)}
        <p class="label-large sys-label">${typeof px === 'function' ? px('antenna') : ''}Off <span class="muted">· downloads use the home connection directly</span></p>
        ${cfgLine}${configBtns}${problemsHtml()}${jobHtml()}`;
      return;
    }
    const s = vpnState(info.status);
    box.dataset.state = s.up ? 'up' : 'down';
    box.innerHTML = `
      ${sw(true)}
      <p class="label-large sys-label" data-tone="${s.tone}" id="vpn-state">${typeof px === 'function' ? px('antenna') : ''}${esc(s.title)}${info.status?.checked ? ` <span class="muted">· checked ${esc(vpnAgo(info.status.checked))}</span>` : ''}</p>
      ${s.text ? `<p class="body-medium sys-status" data-tone="${s.tone === 'bad' ? 'bad' : ''}">${esc(s.text)}</p>` : ''}
      ${vpnFactsHtml(info.status)}
      ${vpnEventsHtml(info.status)}
      ${info.configured ? cfgLine : '<p class="body-medium sys-status" data-tone="bad">The WireGuard config is gone, so Transmission can\'t reach anyone. Pick the file from Proton again.</p>'}
      ${configBtns}${problemsHtml()}${jobHtml()}
      <p class="body-medium muted sys-note">Only Transmission goes through the tunnel; Jellyfin, this page and the rest use the home connection. The home router's ports stay closed: peers come in through Proton's forwarded port.</p>`;
  }

  // Sends the picked file as the request's body (never in the address), and says what the server
  // thought of it. true when it was saved.
  async function send(file) {
    const bad = vpnFileProblem(file);
    if (bad) { problems = { error: bad }; render(); return false; }
    const res = await fetch('/status/tools/vpn/config', {
      method: 'POST', headers: { Authorization: authHeader(session?.token), 'Content-Type': 'text/plain; charset=utf-8' }, body: file, cache: 'no-store',
    }).catch(() => null);
    const data = res && (res.headers.get('content-type') || '').includes('json') ? await res.json().catch(() => null) : null;
    ctx.refreshLog();
    if (!res || res.status !== 200) {
      problems = { error: data?.error || (res?.status === 413 ? "That's too big for a WireGuard config." : "The server didn't take it."), problems: data?.problems || [] };
      if (typeof logError === 'function') logError('tools', problems.error);
      render();
      return false;
    }
    problems = null;
    snackbar(data.restarted ? 'Saved. The tunnel started again with it.' : 'Saved on the server.');
    return true;
  }

  async function picked(file) {
    const what = pick;
    pick = null;
    if (!await send(file)) return;
    if (what === 'setup') {
      await ctx.start('/status/tools/vpn/on', { action: 'vpn-on', asked: true });
    }
    load();
  }

  page.addEventListener('change', e => {
    if (e.target.id !== 'vpn-file') return;
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) picked(file);
  });
  page.addEventListener('click', async e => {
    const b = e.target.closest('button');
    if (!b || b.disabled || !b.closest('#vpn-tools')) return;
    const input = page.querySelector('#vpn-file');
    if (b.id === 'vpn-setup') {
      const wg = info?.wireguard ? '' : ' The first time it installs wireguard-tools, which updates the server\'s packages too (Arch updates everything together).';
      if (!await askYes('Set up the VPN for downloads?', `Pick the WireGuard config from Proton next. Once it's checked, Transmission restarts inside the tunnel, and stops whenever the tunnel is down, so nothing goes out on your home connection.${wg}`, 'Pick the file')) return;
      pick = 'setup';
      problems = null;
      input.click();
    } else if (b.id === 'vpn-replace') {
      pick = 'replace';
      problems = null;
      input.click();
    } else if (b.id === 'vpn-switch') {
      if (info.on) {
        ctx.start('/status/tools/vpn/off', { action: 'vpn-off', button: 'Turn off', title: 'Turn the VPN off?',
          text: 'Downloads will use your home connection directly. Transmission restarts on the normal network; the config stays, so it can be turned on again here.' });
      } else {
        const wg = info.wireguard ? '' : ' The first time it installs wireguard-tools, which updates the server\'s packages too (Arch updates everything together).';
        ctx.start('/status/tools/vpn/on', { action: 'vpn-on', button: 'Turn on', title: 'Turn the VPN on?',
          text: `Transmission restarts inside the tunnel, and stops whenever the tunnel is down, so nothing goes out on your home connection.${wg}` });
      }
    } else if (b.id === 'vpn-remove') {
      if (!await askYes('Remove the VPN config?', `The WireGuard config is deleted from the server.${info.on ? ' The VPN turns off first: downloads will use your home connection directly.' : ''}`, 'Remove')) return;
      if (info.on) {
        ctx.start('/status/tools/vpn/remove', { action: 'vpn-remove', asked: true });
      } else {
        const r = await sysRequest('/status/tools/vpn/remove', 'POST');
        snackbar(r.status === 200 ? 'The WireGuard config is deleted.' : r.data?.error || "That didn't work.");
        ctx.refreshLog();
        load();
      }
    }
  });

  let lastKey = null;
  return {
    show(tab) {
      shown = tab === 'vpn';
      if (shown) { load(); poll(); } else clearTimeout(timer);
    },
    // Called on each look at the running or last action: only a change does anything.
    jobChanged(job) {
      const key = `${job?.id}|${job?.state}`;
      if (key === lastKey) return;
      const first = lastKey === null;
      lastKey = key;
      lastJob = job;
      if (info && !info.error) render();
      if (!first && shown && /^vpn-/.test(job?.action || '') && !jobBusy(job)) load();
    },
    close() { shown = false; clearTimeout(timer); },
  };
}

if (typeof module !== 'undefined') {
  module.exports = { vpnCountry, vpnState, vpnFacts, vpnPausedText, vpnFileProblem, VPN_STALE_MS, VPN_CONF_MAX };
}
