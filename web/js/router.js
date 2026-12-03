// Hash router: maps #/, #/item/:id, #/person/:id, #/play/:id, #/library/:key, #/search/:query,
// #/requests, #/downloads, #/nyaa (Nyaa search), #/whatanime (trace.moe), #/airing (airing.js), #/games (games.js), #/saved (saved on this device, saved.js), #/settings, #/system, #/tools (server tools; ?files for Files, ?minecraft for Minecraft when installed), #/accounts, and #/link
// (approve a new device) to renderers. Signed out, every address shows the sign-in screen and comes back to itself after,
// except #/setup/<token> (a one-time setup link), which shows signed in or out.

// Marks the matching navigation destination as the current page.
function setActiveNav(page, key) {
  let active = null;
  if (page === '') active = 'home';
  else if (page === 'library') active = key === 'movies' ? 'movies' : key === 'shows' ? 'shows' : null;
  else if (page === 'search' || page === 'whatanime') active = 'search';
  else if (page === 'settings' || page === 'system' || page === 'tools' || page === 'accounts' || page === 'link') active = 'settings';
  else if (page === 'requests') active = 'requests';
  else if (page === 'downloads' || page === 'nyaa') active = 'downloads';
  else if (page === 'games') active = 'games';
  else if (page === 'airing') active = 'airing';
  else if (page === 'saved') active = 'saved';

  document.querySelectorAll('[data-nav]').forEach(a => {
    if (a.dataset.nav === active) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
}

let sysAdmin = null;   // whether this user may open the System page; null until asked
let routeCtl = null;   // controller for the page currently loading
let routeCount = 0;    // pages shown so far, so Back knows whether there is an in-app page to go back to

// The ID card at the foot of the menu, and the fine print along the bottom: whether this is
// the home network, Admin for Jellyfin admins, free space on the media disk (only admins can
// read the disk report), and Jellyfin's version. Asked once per sign-in. The link word follows
// the status line (link.js).
let identFor = null;
const isHomeHost = h => h === 'localhost' || h.endsWith('.local') || h === '[::1]' ||
  /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h);
function identFill() {
  if (identFor === session.userId) return;
  const who = identFor = session.userId;
  $('#tag-place').textContent = isHomeHost(location.hostname) ? 'Home' : 'Away';
  $('#tag-role').textContent = 'User · Clearance 1';
  sysState().then(r => {
    if (r.status === 200 && identFor === who) $('#tag-role').textContent = 'Admin · Clearance 5';
  });
  sysRequest('/status/disks.json').then(r => {
    const list = r.status === 200 && Array.isArray(r.data?.filesystems) ? r.data.filesystems : [];
    const media = list.find(f => f.mount === '/srv/media') || [...list].sort((a, b) => b.size - a.size)[0];
    const show = identFor === who && media?.size > 0;
    document.querySelectorAll('.tag-disk').forEach(el => { el.hidden = !show; });
    if (!show) return;
    $('#tag-disk').textContent = `${Math.round(media.free / 1e9)} GB free`;
    $('#tag-disk-bar').firstElementChild.style.width = `${Math.round(Math.min(1, media.used / media.size) * 10) * 10}%`;
  });
  fetch(`${API}/System/Info/Public`, { cache: 'no-store' }).then(r => r.json()).then(i => {
    if (i?.Version) $('#hint-jf').textContent = `Jellyfin ${i.Version}`;
  }).catch(() => {});
}

async function route() {
  if (cleanup) { cleanup(); cleanup = null; }
  if (routeCtl) routeCtl.abort();          // cancel loads still running for the previous page
  const ctl = new AbortController();
  routeCtl = ctl;
  activeSignal = ctl.signal;
  busy(false);

  $('#topbar').hidden = !session;
  $('#nav').hidden = !session;
  if (session) {
    $('#tag-user').textContent = session.name;
    identFill();
  }
  const view = $('#view');

  // A one-time setup link (#/setup/<token>) is for whoever opens it, signed in or not, so it
  // comes before the sign-in screen and shows without the menus.
  const setup = /^#\/setup\/([^?/]*)/.exec(location.hash);
  if (setup) {
    $('#topbar').hidden = true;
    $('#nav').hidden = true;
    document.body.dataset.page = 'login';
    let token = '';
    try { token = decodeURIComponent(setup[1]); } catch {}
    try {
      await setupPage(view, token);
    } catch (err) {
      logError('page', err.message, '#/setup');     // never the token
      view.innerHTML = emptyState('nosignal', "Couldn't load this page", err.message);
    }
    window.scrollTo({ top: 0 });
    return;
  }

  if (session) startNotifications();
  else stopNotifications();
  if (!session) {
    document.body.dataset.page = 'login';
    showLogin(view);
    return;
  }

  const [pathPart, query = ''] = location.hash.replace(/^#\/?/, '').split('?');
  const [page = '', rawId = ''] = pathPart.split('/');
  const id = decodeURIComponent(rawId);

  document.body.dataset.page = page || 'home';
  setActiveNav(page, id);
  routeCount++;
  // Requests appear in the menu once Jellyseerr answers through the proxy.
  seerrStatus().then(st => { $('[data-nav="requests"]').hidden = !st.ready || !session; });
  // The System button shows for Jellyfin admins (the server answers only them), and away from
  // home for super admins, who sign in again there to use it (security.js); asked once.
  if (sysAdmin === null) {
    sysAdmin = false;
    sysState().then(async r => {
      sysAdmin = r.status === 200 || (r.status === 403 && (await remoteState())?.super === true);
      $('#sys-link').hidden = !sysAdmin || !session;
    });
  } else {
    $('#sys-link').hidden = !sysAdmin;
  }
  // Downloads appear once Transmission answers through the proxy for this user.
  trStatus().then(st => { $('[data-nav="downloads"]').hidden = !st.ready || !session; });
  // Games appear once the server lists its games folder (install.sh --with-games).
  gamesStatus().then(st => { $('[data-nav="games"]').hidden = !st.ready || !session; });
  // Saved appears once something is saved on this device or on its way (saved.js).
  savedNav();

  view.innerHTML = '';
  busy(true);
  try {
    if (page === 'item') await item(view, id);
    else if (page === 'person') await person(view, id);
    else if (page === 'play') await player(view, id, query);
    else if (page === 'library') await library(view, id, query);
    else if (page === 'settings') await settings(view);
    else if (page === 'requests') await requestsPage(view, query);
    else if (page === 'downloads') await downloadsPage(view, query);
    else if (page === 'nyaa') await nyaaPage(view, query);
    else if (page === 'whatanime') await whatAnimePage(view);
    else if (page === 'airing') await airingPage(view, query);
    else if (page === 'games') await gamesPage(view, id, query);
    else if (page === 'saved') await savedPage(view);
    else if (page === 'system') await systemPage(view);
    else if (page === 'tools') await toolsPage(view, query);
    else if (page === 'accounts') await accountsPage(view);
    else if (page === 'link') await linkPage(view, query);
    else if (page === 'search') {
      await search(view, id);
      if (!id) $('#search input').focus();
    } else {
      await home(view);
    }
  } catch (err) {
    if (ctl.signal.aborted) return;            // navigated away; the newer page owns the view
    if (!session) return route();              // session ended mid-page: re-render as signed out
    if (await savedFallback(err, page)) return;   // no server: what's saved on this device (saved.js)
    logError('page', err.message, location.hash);
    view.innerHTML = emptyState('nosignal', "Couldn't load this page", err.message);
    snackbar(err.message);
  } finally {
    if (routeCtl === ctl) busy(false);
  }
  window.scrollTo({ top: 0 });
}

// Back buttons return to the previous page in the app, or home if wapa-box was opened here.
document.addEventListener('click', e => {
  if (!e.target.closest('[data-back]')) return;
  if (routeCount > 1) history.back();
  else location.hash = '#/';
});

$('#logout').onclick = () => {
  seerrSignOut();
  logout();
  $('#search input').value = '';
  if (location.hash === '#/' || location.hash === '') route();
  else location.hash = '#/';
};

bindSearchBox();
bindBell();
bindLink();
window.addEventListener('hashchange', route);
route();
