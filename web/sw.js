// wapa-box's service worker (registered by web/js/saved.js). It keeps a copy of the app's own
// files, so the app still opens with no connection and shows what's saved on this device.
// Each of those files is asked from the server first; the copy is only used when the server can't
// be reached (network first), so an update shows up as it always did. The page waits up to
// 4 seconds for the server, the other files 8.
// It never keeps anything from Jellyfin (/jf/), the sign-in service (/auth/) or the other services,
// nor an address with a query string (where a sign-in could be), nor a request that carries a
// sign-in, nor anything but the page, scripts, styles, fonts and pictures. Everything else goes
// to the network as if the worker weren't there. The helpers are unit tested in tests/saved.test.js.

const SW_CACHE = 'wapa-app-1';
const SW_NEVER = /^\/(jf|auth|cast|seerr|seerr-jobs|tr|nyaa|seadex|trace|airing|tv|status|games|emulatorjs)(\/|$)/i;
const SW_TYPES = /\.(js|css|woff2?|ttf|otf|svg|png|ico|webmanifest)$/i;
const SW_PAGE_WAIT = 4000;
const SW_FILE_WAIT = 8000;

// The folder the worker looks after: / when installed, /preview/ in the preview.
const swScope = () => self.registration?.scope || new URL('./', self.location.href).href;

// Whether an address is one of the app's own files, which the worker keeps.
function swKeeps(url, scope) {
  let u;
  try { u = new URL(url, scope); } catch { return false; }
  return u.origin === new URL(scope).origin && !u.search && !SW_NEVER.test(u.pathname) && SW_TYPES.test(u.pathname);
}

// Whether a page address is the app's page (the folder, or its index.html, with any query).
function swIsPage(url, scope) {
  let u;
  try { u = new URL(url, scope); } catch { return false; }
  const s = new URL(scope);
  return u.origin === s.origin && (u.pathname === s.pathname || u.pathname === `${s.pathname}index.html`);
}

// The files a page loads (src= and href=), and the fonts a style sheet names (url()), as full
// addresses: the ones the worker keeps.
function swFilesIn(html, base) {
  const out = new Set();
  for (const [, f] of html.matchAll(/\b(?:src|href)="([^"#?]+)"/g)) {
    const u = new URL(f, base).href;
    if (swKeeps(u, base)) out.add(u);
  }
  return [...out];
}
function swUrlsInCss(css, base) {
  const out = new Set();
  for (const [, f] of css.matchAll(/url\(\s*["']?([^"')]+?)["']?\s*\)/g)) {
    if (/^data:/i.test(f)) continue;
    const u = new URL(f, base).href;
    if (swKeeps(u, base)) out.add(u);
  }
  return [...out];
}

// Asks the server; keeps a good answer under key. If the server doesn't answer within wait, or
// can't be reached, the kept copy instead (the answer still updates the copy when it comes).
async function swFresh(req, key, wait, good) {
  const cache = await caches.open(SW_CACHE);
  const net = fetch(req).then(res => {
    if (good(res)) cache.put(key, res.clone()).catch(() => {});
    return res;
  });
  try {
    const res = await Promise.race([net, new Promise(resolve => setTimeout(resolve, wait, null))]);
    if (res) return res;
  } catch {
    // no answer: the kept copy
  }
  const kept = await cache.match(key);
  if (kept) {
    net.catch(() => {});
    return kept;
  }
  return net;
}
const swGoodPage = res => res.ok && !res.redirected && /text\/html/i.test(res.headers.get('Content-Type') || '');
const swGoodFile = res => res.ok && !res.redirected && res.type === 'basic';

// On install: the page, what it loads, and the fonts its style sheets name. A file that fails is
// left for later (it's kept the first time it's loaded).
async function swPrecache() {
  const scope = swScope();
  const cache = await caches.open(SW_CACHE);
  const page = await fetch(scope, { cache: 'no-cache' });
  if (!swGoodPage(page)) return;
  const html = await page.clone().text();
  await cache.put(scope, page);
  const keep = async url => {
    try {
      const res = await fetch(url, { cache: 'no-cache' });
      if (!swGoodFile(res)) return '';
      const text = /\.css$/i.test(new URL(url).pathname) ? await res.clone().text() : '';
      await cache.put(url, res);
      return text;
    } catch {
      return '';
    }
  };
  const files = swFilesIn(html, scope);
  const styles = await Promise.all(files.map(keep));
  const fonts = files.flatMap((f, n) => (styles[n] ? swUrlsInCss(styles[n], f) : []));
  await Promise.all([...new Set(fonts)].map(keep));
}

if (typeof self !== 'undefined' && self.addEventListener) {
  self.addEventListener('install', e => {
    self.skipWaiting();
    e.waitUntil(swPrecache().catch(() => {}));
  });

  self.addEventListener('activate', e => {
    e.waitUntil((async () => {
      for (const k of await caches.keys()) if (k.startsWith('wapa-app-') && k !== SW_CACHE) await caches.delete(k);
      await self.clients.claim();
    })());
  });

  self.addEventListener('fetch', e => {
    const req = e.request;
    if (req.method !== 'GET' || req.headers.has('Authorization') || req.headers.has('Range')) return;
    const scope = swScope();
    if (req.mode === 'navigate') {
      if (swIsPage(req.url, scope)) e.respondWith(swFresh(req, scope, SW_PAGE_WAIT, swGoodPage));
      return;
    }
    if (swKeeps(req.url, scope)) e.respondWith(swFresh(req, req.url, SW_FILE_WAIT, swGoodFile));
  });
}
