// The first-boot page (installer.py --firstboot): what installer/firstboot.sh is doing, from
// setup-tui.sh's log, Try again when a part stopped, and when it's done what's left to know.

const ICON = { done: 'check_circle', working: 'progress_activity', failed: 'error' };
let timer = 0;

async function look() {
  clearTimeout(timer);
  const res = await fetch('/api/firstboot', { cache: 'no-store' }).catch(() => null);
  const s = res && res.ok ? await res.json().catch(() => null) : null;
  if (s) show(s);
  timer = setTimeout(look, 2000);
}

function show(s) {
  const head = document.getElementById('head');
  const lead = document.getElementById('lead');
  const end = document.getElementById('end');
  const parts = s.parts || [];
  if (s.state === 'net') parts.unshift({ title: 'Waiting for the internet', status: 'working' });
  document.getElementById('parts').innerHTML = parts.map(p =>
    `<li data-status="${esc(p.status)}"><span class="material-symbols-sharp" aria-hidden="true">${ICON[p.status] || 'radio_button_unchecked'}</span>${esc(p.title)}</li>`).join('');
  if (s.state === 'done') {
    head.textContent = 'wapa-box is ready';
    if (!document.getElementById('continue')) {
      lead.textContent = 'A few things to know, then it starts.';
      end.innerHTML = finish(s.finish || {});
      document.getElementById('continue').focus();
    }
  } else if (s.state === 'failed') {
    head.textContent = 'Setting up stopped';
    lead.textContent = 'One part didn\'t work. Often it\'s the internet: check it, then try again.';
    if (!document.getElementById('retry')) {
      end.innerHTML = `<pre class="inst-log">${esc((s.tail || []).join('\n'))}</pre>
        <div class="inst-nav"><span></span><button class="btn btn-filled state" type="button" id="retry">Try again</button></div>`;
      document.getElementById('retry').focus();
    }
  } else {
    head.textContent = 'Setting up wapa-box';
    end.innerHTML = '';
  }
}

// The done page: where to open wapa-box, the router's part for use away from home, and inviting
// people. Nothing here is done for you, because only you can sign in to your router.
function finish(f) {
  const lan = f.lan || "this server's address";
  const local = `http://${esc(f.host || 'wapa-box')}.local:${esc(f.port || '8080')}`;
  const open = f.https && f.name ? `https://${esc(f.name)}` : local;
  const router = f.outside ? `
    <h2 class="inst-sub-title">One last step: your router</h2>
    <p class="inst-lead">So wapa-box opens away from home, your internet router has to send it the visits. Do this on your phone
      or a computer, in your router's app or settings page (its address is usually on the router's label, often
      <b>192.168.1.1</b> or <b>192.168.0.1</b>).</p>
    <ol class="inst-steps">
      <li><b>Keep this server's address the same:</b> find <b>${esc(f.host || 'wapa-box')}</b> in the list of devices and reserve
        its address, <b>${esc(lan)}</b> (called "DHCP reservation", "fixed IP" or "always use this address").</li>
      <li><b>Forward two ports to ${esc(lan)}:</b> TCP port <b>443</b> and TCP port <b>80</b> (called "port forwarding",
        "virtual server" or "NAT rules").</li>
      <li><b>Two boxes?</b> If your router plugs into another box from your internet provider, set the provider's box to
        <b>bridge</b> or <b>IP passthrough</b> mode first (or forward the same two ports on it, to your router).</li>
      <li><b>Check it:</b> on your phone, switch Wi-Fi off and open <b>${open}</b>.
        If it opens away from home but not at home, switch on <b>NAT loopback</b> (or "hairpin NAT") in the router.</li>
    </ol>
    <p class="body-medium muted">Signing in from outside needs two-factor: turn it on in wapa-box's Settings while you're at home.
      wapa-box's address follows your home's internet address by itself.</p>` : '';
  return `
    <dl class="inst-summary">
      <dt>On this TV</dt><dd>wapa-box starts here by itself</dd>
      <dt>At home</dt><dd><b>${open}</b>${f.https ? '' : ` (or http://${esc(lan)}:${esc(f.port || '8080')})`}</dd>
      <dt>Sign in</dt><dd>with your name and the one password</dd>
      <dt>Family</dt><dd>Settings → Accounts: make each person an account, or send them a setup link</dd>
    </dl>
    ${router}
    <div class="inst-nav"><span></span><button class="btn btn-filled state" type="button" id="continue">Start wapa-box</button></div>`;
}

document.addEventListener('click', async e => {
  if (e.target.closest('#continue')) {
    e.target.closest('#continue').disabled = true;
    await fetch('/api/continue', { method: 'POST' }).catch(() => null);
    document.getElementById('lead').textContent = 'Restarting into wapa-box…';
    document.getElementById('end').innerHTML = '';
    return;
  }
  if (e.target.closest('#retry')) {
    e.target.closest('#retry').disabled = true;
    await fetch('/api/retry', { method: 'POST' }).catch(() => null);
    snackbar('Trying again…');
    document.getElementById('end').innerHTML = '';
  }
});

look();
