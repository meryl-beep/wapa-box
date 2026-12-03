// Server tools, Network tab (#/tools?network, admintools.js): the server's Wi-Fi. Which network it
// is on, the networks in range, joining one (with its password) and forgetting a saved one. Usable
// from the TV screen with a controller, which counts as home. Like the rest of the page: admins
// with two-factor on, from home only, each change in the server tools' log. The work is in wifi.sh
// on the server, through system-trigger.sh. A network's name travels hex-encoded; its password
// only in the request's body.

const WIFI_HEX_RE = /^([0-9a-f]{2}){1,32}$/;
// A network's name as hex (its UTF-8 bytes), or '' when it's too long for a network name.
function wifiHex(ssid) {
  const b = new TextEncoder().encode(String(ssid ?? ''));
  if (!b.length || b.length > 32) return '';
  return [...b].map(x => x.toString(16).padStart(2, '0')).join('');
}
// What's wrong with a Wi-Fi password, or '' (WPA: 8 to 63 characters).
function wifiPasswordProblem(pw) {
  const s = String(pw ?? '');
  if (s.length < 8 || s.length > 63) return 'A Wi-Fi password is 8 to 63 characters.';
  if (/[\x00-\x1f\x7f]/.test(s)) return 'A Wi-Fi password has no line breaks or control characters.';
  return '';
}
// Signal bars, as a Material symbol.
const wifiIcon = signal => (signal >= 70 ? 'signal_wifi_4_bar' : signal >= 45 ? 'network_wifi_3_bar' : signal >= 25 ? 'network_wifi_2_bar' : 'network_wifi_1_bar');

function wifiSectionHtml() {
  return `
      <section class="sys-box" data-tools-tab="network" aria-label="Network" hidden>
        <div class="login-head" aria-hidden="true"><span>Network</span><span>Netzwerk</span></div>
        <div id="wifi-body" aria-live="polite"><p class="body-medium muted">Asking the server…</p></div>
      </section>`;
}

// ctx: { busy(), refreshLog() }.
function wifiMount(page, ctx) {
  let data = null;     // GET /status/tools/wifi
  let dialog = null;
  let working = false;

  async function post(path, body) {
    const headers = { Authorization: authHeader(session?.token) };
    if (body !== undefined) headers['Content-Type'] = 'text/plain; charset=utf-8';
    const res = await fetch(path, { method: 'POST', headers, body, cache: 'no-store' }).catch(() => null);
    if (!res) return { status: 0, data: null };
    const json = (res.headers.get('content-type') || '').includes('json') ? await res.json().catch(() => null) : null;
    return { status: res.status, data: json };
  }
  async function load(scan = false) {
    const r = scan ? await post('/status/tools/wifi/scan') : await sysRequest('/status/tools/wifi', 'GET');
    data = r.status === 200 ? r.data : { error: r.data?.error || "The server didn't answer." };
    render();
  }

  function row(n) {
    const off = working ? ' disabled' : '';
    return `
          <div class="dl-row wifi-row" data-ssid-hex="${esc(wifiHex(n.ssid))}" data-state="${n.inUse ? 'connected' : n.saved ? 'saved' : 'near'}">
            <div class="dl-head">
              <span class="material-symbols-sharp wifi-icon" aria-hidden="true">${wifiIcon(n.signal)}</span>
              <span class="dl-name">${esc(n.ssid)}</span>
              <span class="dl-pct">${n.inUse ? 'Connected' : n.saved ? 'Saved' : ''}${n.secure ? ' <span class="material-symbols-sharp wifi-lock" aria-label="needs a password">lock</span>' : ''}</span>
            </div>
            <div class="dl-foot">
              <span class="dl-meta">Signal ${esc(n.signal)}%${n.secure ? '' : ' · open network, no password'}</span>
              <span class="dl-acts">
                ${n.inUse ? '' : `<button class="btn ${n.saved ? 'btn-tonal' : 'btn-filled'} btn-small state" type="button" data-wifi-join${off}>${n.saved ? 'Switch to it' : 'Join'}</button>`}
                ${n.saved && !n.inUse ? `<button class="btn btn-tonal btn-small state" type="button" data-wifi-forget${off}>Forget</button>` : ''}
              </span>
            </div>
          </div>`;
  }

  function render() {
    const box = page.querySelector('#wifi-body');
    if (!box || !data) return;
    if (data.error) { box.innerHTML = `<p class="body-medium sys-status" data-tone="bad">${esc(data.error)}</p>`; return; }
    if (!data.installed || !data.running) {
      box.innerHTML = '<p class="body-medium sys-status" data-tone="bad">NetworkManager isn\'t running on the server, so its network can\'t be changed from here.</p>';
      return;
    }
    const off = working ? ' disabled' : '';
    const nets = data.networks || [];
    const savedAway = (data.saved || []).filter(s => !nets.some(n => n.ssid === s));
    box.innerHTML = `
      <p class="body-medium muted sys-note">
        ${data.wired ? 'The server is plugged into the network with a cable' : data.current ? `The server is on <b>${esc(data.current.ssid)}</b> (signal ${esc(data.current.signal)}%)` : 'The server isn\'t on any Wi-Fi network'}.
        ${data.device ? 'Joining another network keeps the old one saved; if the new one doesn\'t work, the server goes back to the old one.' : ''}
      </p>
      ${data.device ? `
      <div class="toolbar">
        <span class="body-medium muted">${nets.length} network${nets.length === 1 ? '' : 's'} in range</span>
        <button class="btn btn-tonal btn-small state" type="button" id="wifi-scan"${off}>
          <span class="material-symbols-sharp" aria-hidden="true">wifi_find</span><span>Look again</span></button>
      </div>
      <div class="dl-list" id="wifi-list">
        ${nets.length ? nets.map(row).join('') : '<p class="body-medium muted">No networks in range. Look again in a moment.</p>'}
      </div>
      ${savedAway.length ? `<p class="body-medium muted">Saved, not in range now: ${savedAway.map(esc).join(', ')}.</p>` : ''}`
      : '<p class="body-medium muted">The server has no Wi-Fi adapter.</p>'}`;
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

  async function join(n) {
    const hex = wifiHex(n.ssid);
    if (!WIFI_HEX_RE.test(hex)) return;
    let pw;
    if (n.secure && !n.saved) {
      const f = form(`
        <form method="dialog" class="request-panel">
          <div class="login-head" aria-hidden="true"><span>Network</span><span>Join</span></div>
          <h2 class="headline-small">Join ${esc(n.ssid)}</h2>
          <label class="field"><span>Wi-Fi password</span><input name="pw" type="password" required minlength="8" maxlength="63" autocomplete="off" autocapitalize="none" spellcheck="false"></label>
          <p class="body-medium muted">If wapa-box stops answering after this, the server moved to ${esc(n.ssid)}: open wapa-box again from a phone or computer on that network.</p>
          <div class="actions">
            <button class="btn btn-filled state" type="submit" value="ok">Join</button>
            <button class="btn btn-tonal state" value="close" formnovalidate>Cancel</button>
          </div>
        </form>`);
      pw = await new Promise(resolve => {
        f.onsubmit = ev => {
          if (ev.submitter && ev.submitter.value !== 'ok') { resolve(null); return; }   // none: Enter or the on-screen keyboard's Done
          ev.preventDefault();
          const problem = wifiPasswordProblem(f.pw.value);
          if (problem) { snackbar(problem); return; }
          const v = f.pw.value;
          dialog.close();
          resolve(v);
        };
        dialog.addEventListener('close', () => resolve(null), { once: true });
      });
      if (pw === null) return;
    }
    working = true;
    render();
    snackbar(`Joining ${n.ssid}… this can take up to a minute`);
    const r = await post(`/status/tools/wifi/join/${hex}`, pw);
    working = false;
    if (r.status === 200) snackbar(`Joined ${n.ssid}`);
    else if (r.status === 0) snackbar(`No answer: the server may be on ${n.ssid} now. Open wapa-box from a device on that network.`);
    else snackbar(r.data?.error || "That didn't work.");
    ctx.refreshLog();
    await load();
  }

  page.addEventListener('click', async e => {
    const b = e.target.closest('button');
    if (!b || b.disabled || !b.closest('#wifi-body')) return;
    if (b.id === 'wifi-scan') { b.disabled = true; await load(true); return; }
    const hex = b.closest('[data-ssid-hex]')?.dataset.ssidHex;
    const n = (data?.networks || []).find(x => wifiHex(x.ssid) === hex);
    if (!n) return;
    if ('wifiJoin' in b.dataset) { join(n); return; }
    if ('wifiForget' in b.dataset) {
      b.disabled = true;
      const r = await post(`/status/tools/wifi/forget/${hex}`);
      snackbar(r.status === 200 ? `Forgot ${n.ssid}` : r.data?.error || "That didn't work.");
      ctx.refreshLog();
      await load();
    }
  });

  let loaded = false;
  return {
    show(tab) { if (tab === 'network' && !loaded) { loaded = true; load(); } },
    jobChanged() { if (data && !data.error) render(); },
    close() { dialog?.close(); },
  };
}

if (typeof module !== 'undefined') {
  module.exports = { wifiHex, wifiPasswordProblem, wifiIcon, WIFI_HEX_RE };
}
