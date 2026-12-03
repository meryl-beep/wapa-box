// Server tools, Bluetooth tab (#/tools?bluetooth, admintools.js): controllers, TV remotes,
// keyboards and headphones paired with the server, the box by the TV, so the TV screen and the
// games on it can use them. Pair from a phone: look for devices, put the device in pairing mode,
// press Pair. Paired devices are trusted, so they reconnect by themselves when switched on.
// Like the rest of the page: admins with two-factor on, from home only, one action at a time, each
// in the server tools' log. The work is in bluetooth.sh on the server, through system-trigger.sh.

const BT_MAC_RE = /^[0-9A-F]{2}(-[0-9A-F]{2}){5}$/;
const btMacOk = m => typeof m === 'string' && BT_MAC_RE.test(m);

// What a device is, from BlueZ's icon name: [kind, Material symbol].
function btKind(icon) {
  const i = String(icon || '');
  if (i === 'input-gaming') return ['Controller', 'sports_esports'];
  if (i === 'input-keyboard') return ['Keyboard or remote', 'keyboard'];
  if (i === 'input-mouse' || i === 'input-tablet') return ['Mouse', 'mouse'];
  if (i.startsWith('audio-')) return ['Headphones or speaker', 'headphones'];
  if (i === 'phone') return ['Phone', 'smartphone'];
  if (i === 'computer') return ['Computer', 'computer'];
  return ['Device', 'bluetooth'];
}
// Devices nearby worth showing first: the kinds the TV uses.
const btUseful = d => /^(input-|audio-)/.test(String(d.icon || '')) || !d.icon;

// How to put a device in pairing mode, by its kind.
const BT_HINTS = [
  ['Xbox controller', 'hold the pair button on top until the Xbox button flashes fast'],
  ['PlayStation controller', 'hold PS and Share (Create on a PS5 pad) until the light flashes'],
  ['Switch Pro controller', 'hold the small sync button on top'],
  ['8BitDo and others', 'see its manual; most hold Start with a mode button'],
  ['TV remotes and keyboards', 'usually hold OK and Back, or a Bluetooth button, until a light flashes'],
];

function btSectionHtml() {
  return `
      <section class="sys-box" data-tools-tab="bluetooth" aria-label="Bluetooth" hidden>
        <div class="login-head" aria-hidden="true"><span>Bluetooth</span><span>Funk</span></div>
        <div id="bt-body" aria-live="polite"><p class="body-medium muted">Asking the server…</p></div>
      </section>`;
}

// ctx: { start(path, ask) for a long action (admintools.js), busy(), refreshLog() }.
function btMount(page, ctx) {
  let data = null;     // GET /status/tools/bluetooth

  async function load() {
    const r = await sysRequest('/status/tools/bluetooth', 'GET');
    data = r.status === 200 ? r.data : { error: r.data?.error || "The server didn't answer." };
    render();
  }

  function row(d, busy) {
    const [kind, icon] = btKind(d.icon);
    const off = busy ? ' disabled' : '';
    const state = d.connected ? 'connected' : d.paired ? 'paired' : 'nearby';
    return `
          <div class="dl-row bt-row" data-bt="${esc(d.address)}" data-state="${state}">
            <div class="dl-head">
              <span class="material-symbols-sharp bt-icon" aria-hidden="true">${icon}</span>
              <span class="dl-name">${esc(d.name || d.address)}</span>
              <span class="dl-pct">${d.connected ? 'Connected' : d.paired ? 'Paired' : ''}${d.battery != null ? ` · ${esc(d.battery)}%` : ''}</span>
            </div>
            <div class="dl-foot">
              <span class="dl-meta">${esc(kind)} · ${esc(d.address.replaceAll('-', ':'))}${d.paired && !d.connected ? '<br>Switch it on and it connects by itself.' : ''}</span>
              <span class="dl-acts">
                ${d.paired ? `
                  ${d.connected
                    ? `<button class="btn btn-tonal btn-small state" type="button" data-bt-do="disconnect"${off}>Disconnect</button>`
                    : `<button class="btn btn-tonal btn-small state" type="button" data-bt-do="connect"${off}>Connect</button>`}
                  <button class="btn btn-tonal btn-small state" type="button" data-bt-do="forget"${off}>Forget</button>`
                : `<button class="btn btn-filled btn-small state" type="button" data-bt-do="pair"${off}>Pair</button>`}
              </span>
            </div>
          </div>`;
  }

  function render() {
    const box = page.querySelector('#bt-body');
    if (!box || !data) return;
    if (data.error) { box.innerHTML = `<p class="body-medium sys-status" data-tone="bad">${esc(data.error)}</p>`; return; }
    const busy = ctx.busy();
    const off = busy ? ' disabled' : '';
    if (!data.installed || !data.running || !data.adapter) {
      box.innerHTML = `
      <p class="body-medium muted sys-note">
        Pair controllers, TV remotes, keyboards and headphones with the server, for the TV screen and the games on it.
        ${!data.installed ? 'Bluetooth isn\'t set up on the server yet: Set up installs BlueZ (Linux\'s Bluetooth) and starts it.'
          : !data.running ? 'Bluetooth is installed but not running: Set up starts it.'
          : 'The server has no Bluetooth adapter that BlueZ can see. A USB Bluetooth adapter works too; plug one in and press Set up again.'}
      </p>
      <div class="toolbar"><span></span>
        <button class="btn btn-filled btn-small state" type="button" id="bt-setup"${off}>
          <span class="material-symbols-sharp" aria-hidden="true">bluetooth</span><span>Set up Bluetooth</span></button>
      </div>`;
      return;
    }
    const a = data.adapter;
    const devices = data.devices || [];
    const paired = devices.filter(d => d.paired);
    const nearby = devices.filter(d => !d.paired).sort((x, y) => btUseful(y) - btUseful(x));
    box.innerHTML = `
      <p class="body-medium muted sys-note">
        Pair controllers, TV remotes, keyboards and headphones with the server, for the TV screen and the games on it.
        Paired devices reconnect by themselves when they're switched on.
      </p>
      <div class="toolbar">
        <span class="body-medium muted">${esc(a.name || 'Adapter')} · ${a.powered ? 'on' : 'off'}${a.blocked ? ' · switched off by a radio switch or the BIOS' : ''}</span>
        <span class="bt-tools">
          <button class="btn btn-tonal btn-small state" type="button" id="bt-power" aria-pressed="${a.powered}"${off}>${a.powered ? 'Switch off' : 'Switch on'}</button>
          <button class="btn btn-filled btn-small state" type="button" id="bt-scan"${off || (a.powered ? '' : ' disabled')}>
            <span class="material-symbols-sharp" aria-hidden="true">bluetooth_searching</span><span>Look for devices</span></button>
        </span>
      </div>
      <h3 class="title-medium">Paired</h3>
      <div class="dl-list" id="bt-paired">
        ${paired.length ? paired.map(d => row(d, busy)).join('') : '<p class="body-medium muted">Nothing paired yet.</p>'}
      </div>
      <h3 class="title-medium">Nearby</h3>
      <div class="dl-list" id="bt-nearby">
        ${nearby.length ? nearby.map(d => row(d, busy)).join('') : '<p class="body-medium muted">Put a device in pairing mode, then Look for devices (it looks for 20 seconds).</p>'}
      </div>
      <details class="bt-hints"><summary class="body-medium">Pairing mode, for common devices</summary>
        <ul class="body-medium">${BT_HINTS.map(([k, v]) => `<li><b>${esc(k)}</b>: ${esc(v)}.</li>`).join('')}</ul>
        <p class="body-medium muted">A USB remote or controller needs nothing here: plug it into the server and it works.
        Headphones pair, but the TV screen's sound still goes to the TV.</p>
      </details>`;
  }

  page.addEventListener('click', async e => {
    const b = e.target.closest('button');
    if (!b || b.disabled || !b.closest('#bt-body')) return;
    if (b.id === 'bt-setup') {
      ctx.start('/status/tools/bluetooth/setup', { action: 'bt-setup', button: 'Set up',
        title: 'Set up Bluetooth?', text: 'BlueZ is installed if it is missing, then started, and the adapter switched on.' });
      return;
    }
    if (b.id === 'bt-scan') { ctx.start('/status/tools/bluetooth/scan', { asked: true, action: 'bt-scan' }); return; }
    if (b.id === 'bt-power') {
      b.disabled = true;
      const r = await sysRequest(`/status/tools/bluetooth/power/${data?.adapter?.powered ? 'off' : 'on'}`, 'POST');
      if (r.status === 200) data = r.data; else snackbar(r.data?.error || "The server didn't answer.");
      render();
      ctx.refreshLog();
      return;
    }
    const act = b.dataset.btDo;
    const mac = b.closest('[data-bt]')?.dataset.bt;
    if (!btMacOk(mac) || !['pair', 'connect', 'disconnect', 'forget'].includes(act)) return;
    const d = (data?.devices || []).find(x => x.address === mac);
    const name = d?.name || mac;
    if (act === 'forget') {
      ctx.start(`/status/tools/bluetooth/forget/${mac}`, { action: 'bt-forget', target: name, button: 'Forget',
        title: `Forget ${name}?`, text: 'The server unpairs it. To use it again, put it in pairing mode and pair it here.' });
    } else {
      ctx.start(`/status/tools/bluetooth/${act}/${mac}`, { asked: true, action: `bt-${act}`, target: name });
    }
  });

  let loaded = false;
  let lastKey = null;
  return {
    show(tab) { if (tab === 'bluetooth' && !loaded) { loaded = true; load(); } },
    jobChanged(job) {
      const key = `${job?.id}|${job?.state}`;
      if (key === lastKey) return;
      const first = lastKey === null;
      lastKey = key;
      if (data && !data.error) render();
      if (!first && loaded && String(job?.action || '').startsWith('bt-') && !jobBusy(job)) load();
    },
    close() {},
  };
}

if (typeof module !== 'undefined') {
  module.exports = { btKind, btMacOk, btUseful, BT_MAC_RE };
}
