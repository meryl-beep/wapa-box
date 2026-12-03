// What remote.js and osk.js expect from the rest of wapa-box (core.js, theme.js, games.js), for
// the installer's pages, which have none of it: the arrows and the controller always on, the
// on-screen keyboard always offered, and a small snackbar.

const prefs = () => ({ remoteNav: true });
const tvOn = () => true;
let tvGameOn = false;   // eslint-disable-line prefer-const
let routeCount = 1;     // remote.js: Back goes back a screen while there is one
window.oskAlways = true;
addEventListener('hashchange', () => { routeCount++; });

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

let snackTimer = 0;
function snackbar(text) {
  const el = document.getElementById('snackbar');
  if (!el) return;
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(snackTimer);
  snackTimer = setTimeout(() => el.classList.remove('show'), 5000);
}

if (typeof module !== 'undefined') module.exports = { esc };
