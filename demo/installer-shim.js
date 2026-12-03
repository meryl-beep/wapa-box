// The USB installer as a standalone demo (demo/build-installer.sh): answers the page's /api/ calls
// in the browser, the way installer.py's pretend mode does, so nothing is erased or installed.
// After Restart it goes on to first boot's page, with made-up progress and the done page.
(() => {
  const realFetch = window.fetch.bind(window);
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const store = {
    get() { try { return JSON.parse(sessionStorage.getItem('wapa-demo') || '{}'); } catch { return {}; } },
    set(v) { try { sessionStorage.setItem('wapa-demo', JSON.stringify(v)); } catch { /* fine without */ } },
  };
  const wifi = {
    installed: true, running: true, device: 'wlan0', radio: true, wired: false, current: null, saved: [],
    networks: [
      { ssid: 'Home-5G', signal: 82, secure: true, inUse: false, saved: false },
      { ssid: 'Neighbours', signal: 40, secure: true, inUse: false, saved: false },
      { ssid: 'Café Libre', signal: 25, secure: false, inUse: false, saved: false },
    ],
  };
  const disks = [
    { path: '/dev/nvme0n1', size: '1 TB', bytes: 1e12, model: 'Internal SSD', kind: 'nvme', parts: 'Windows, 4 partitions' },
    { path: '/dev/mmcblk0', size: '64 GB', bytes: 64e9, model: 'microSD card', kind: 'mmc', parts: 'empty' },
  ];
  const zones = ['UTC', 'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'America/Toronto',
    'Europe/London', 'Europe/Berlin', 'Europe/Paris', 'Asia/Tokyo', 'Australia/Sydney'];
  const STEPS = ['Preparing the disk', 'Installing Arch Linux (the longest part)', 'Setting up the system',
    'Copying the Wi-Fi settings', 'Copying wapa-box', 'Getting first boot ready'];
  const CONF = '[Interface]\nPrivateKey = (demo)\nAddress = 10.2.0.2/32\n\n[Peer]\nPublicKey = (demo)\nEndpoint = 192.0.2.1:51820\n';
  let installStart = 0;

  const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  function firstboot() {
    const s = store.get();
    const a = s.answers || {};
    // The same plain names setup-tui.sh gives its steps.
    const titles = ['Installing the apps (the longest part, about 15 minutes)', 'Setting up Jellyfin and your account',
      'Adding your media folders', "Adding Jellyfin's extras (subtitles, anime details)", 'Getting the graphics chip ready for video'];
    if ((a.picks || []).includes('shoko')) titles.push('Setting up anime matching (Shoko)');
    if ((a.picks || []).includes('seerr')) titles.push('Setting up Requests');
    if (a.vpnConf) titles.push('Sending downloads through the VPN');
    titles.push('Making it run without a keyboard or mouse', 'Turning on sign-in protection');
    if (a.outside) titles.push('Getting the certificate for secure access from outside', 'Keeping your web address pointed at home');
    if (!s.bootStart) { s.bootStart = Date.now(); store.set(s); }
    const n = Math.floor((Date.now() - s.bootStart) / 1400) - 1;   // a moment "waiting for the internet" first
    if (n < 0) return { state: 'net', parts: [] };
    const parts = titles.slice(0, n + 1).map((title, i) => ({ title, status: i < n ? 'done' : 'working' }));
    if (n < titles.length) return { state: 'working', parts };
    return {
      state: 'done', parts: titles.map(title => ({ title, status: 'done' })),
      finish: { lan: '192.168.1.50', host: a.hostname || 'wapa-box', port: '8080', https: !!a.outside, name: a.outside?.name || '', outside: !!a.outside },
    };
  }

  async function api(path, body) {
    await wait(120);
    switch (path) {
      case '/api/state':
        return reply(200, { fake: true, online: !!wifi.current, wifi, disks, zones, minPassword: 12,
          choices: ['seerr', 'transmission', 'shoko', 'games', 'minecraft'] });
      case '/api/wifi/scan':
        await wait(700);
        return reply(200, wifi);
      case '/api/wifi/join': {
        await wait(900);
        if (body.password === 'wrongpassword') return reply(400, { error: `Couldn't join ${body.ssid}. Check the password.` });
        wifi.networks.forEach(x => { x.inUse = x.ssid === body.ssid; });
        wifi.current = wifi.networks.find(x => x.inUse);
        return reply(200, { ok: true });
      }
      case '/api/vpnfiles':
        await wait(600);
        return reply(200, { files: [{ name: 'wapa-box-NL-FREE-1.conf', where: 'USB stick (SanDisk)', text: CONF }] });
      case '/api/backupfiles':
        await wait(900);
        return reply(200, { files: [{ id: 'b0', name: 'wapa-box-settings-20261203-055753.tar.zst', where: 'USB stick (SanDisk)', date: '2026-12-03 05:57', admins: ['alex', 'sam'] }] });
      case '/api/backupcheck':
        await wait(500);
        // The demo's old passwords: anything of 8 characters or more.
        if ((body.password || '').length < 8) return reply(400, { error: `That isn't ${body.admin}'s password on the old box.` });
        return reply(200, { ok: true });
      case '/api/tokenfiles':
        await wait(600);
        return reply(200, { files: [{ id: 'f0', name: 'cloudflare.txt', where: 'USB stick (SanDisk)', token: 'demoToken0123456789abcdefghijABCDEFGHIJ' }] });
      case '/api/cloudflare':
        await wait(900);
        if (!/^[A-Za-z0-9_-]{20,100}$/.test(body.token || '')) return reply(400, { error: "That doesn't look like a Cloudflare API token (about 40 letters and digits)." });
        if (/bad/i.test(body.token)) return reply(400, { error: 'Cloudflare says that token is wrong or expired. Check it, or make a new one.' });
        return reply(200, { ok: true, erased: body.file ? true : null });
      case '/api/install': {
        if (installStart) return reply(409, { error: 'The install has started already.' });
        installStart = Date.now();
        const { password, osPassword, anidbPassword, subsPassword, ...keep } = body;   // the demo keeps no passwords
        if (keep.outside) keep.outside = { ...keep.outside, token: '' };
        store.set({ answers: keep });
        return reply(200, { ok: true });
      }
      case '/api/progress': {
        const step = installStart ? Math.min(STEPS.length, Math.floor((Date.now() - installStart) / 1600) + 1) : 0;
        const done = installStart && Date.now() - installStart > STEPS.length * 1600;
        return reply(200, { running: !done, step, title: STEPS[step - 1] || '', done: !!done, error: '', total: STEPS.length, tail: [] });
      }
      case '/api/reboot':
        setTimeout(() => { location.href = 'firstboot.html'; }, 1500);
        return reply(200, { ok: true });
      case '/api/firstboot':
        return reply(200, firstboot());
      case '/api/continue':
        setTimeout(() => {
          const lead = document.getElementById('lead');
          if (lead) lead.innerHTML = 'Here wapa-box would restart into its TV screen. <a href="index.html" id="again">Start the demo again</a>';
          store.set({});
        }, 1200);
        return reply(200, { ok: true });
      case '/api/retry':
        return reply(200, { ok: true });
    }
    return reply(404, { error: 'Not found' });
  }

  window.fetch = (input, opts = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.startsWith('/api/')) {
      let body = {};
      try { body = opts.body ? JSON.parse(opts.body) : {}; } catch { /* empty */ }
      return api(url.split('?')[0], body);
    }
    return realFetch(input, opts);
  };

  addEventListener('DOMContentLoaded', () => {
    const tag = document.createElement('p');
    tag.className = 'demo-tag';
    tag.innerHTML = '<b>Demo</b>: nothing is erased or installed. Any Wi-Fi password works except <code>wrongpassword</code>; '
      + 'a Cloudflare token of 20 or more letters works unless it has <code>bad</code> in it.';
    document.body.prepend(tag);
  });
})();
