// Arrow keys move focus between links, buttons, text boxes and dropdowns, for TV remotes and
// keyboards. Off in Settings (remoteNav), except in TV mode. Inside the player the keys keep
// their own jobs. TV mode also gives the remote a Back key, hides the mouse pointer when it
// isn't used, and keeps links that would leave wapa-box from stranding the TV on another site.
//
// Text boxes, for a remote that only has arrows, OK and Back:
//   - An arrow that lands on a box only selects it ("parked"): no on-screen keyboard yet, and
//     the next arrow moves on, as from a button.
//   - OK (Enter) on a parked box starts typing, which brings up the TV's on-screen keyboard.
//     A letter typed on a real keyboard starts typing too.
//   - While typing, Up and Down leave the box; Left and Right move the cursor, and leave once it
//     is at either end. Escape (a remote's Back) stops typing and keeps what was typed. Enter
//     sends the form, as before.
// Dropdowns: arrows move past them like buttons, and OK opens the list, where the remote's
// arrows and OK pick. (Arrows changing the value would apply every option on the way, since
// settings apply at once.)
// Gamepads (at the end): the D-pad and left stick are the arrows, A is OK and B is Back; Start
// goes to the menu, Y to search, the shoulder buttons step through tabs, the right stick scrolls.
// While the on-screen keyboard is open (osk.js), the pad is its: X is a space, Y deletes.
// A remote's Back, Home, Search and Menu keys do the same.

const ARROWS = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'];
// A frame (the Games page's emulator) is a stop too; once in it, the keys are the game's, since
// they go to the frame's page and never reach this one (its Back is handled in games/play.js).
const FOCUSABLE = 'a[href], button:not([disabled]), [tabindex="0"], input:not([type="hidden"]):not([disabled]), textarea:not([disabled]), select:not([disabled]), iframe';
const TEXT_TYPES = ['text', 'search', 'password', 'email', 'number', 'url', 'tel'];
// Rows that scroll sideways: Left and Right stay in them (below).
const ROWS = '.carousel, .chips.scroll';

const remoteOn = () => prefs().remoteNav || tvOn();
const isTextBox = el => !!el?.matches && (el.matches('textarea') || (el.matches('input') && TEXT_TYPES.includes(el.type)));
const parked = el => el?.dataset?.remote === 'parked';

// Parked: chosen by the remote, not typing. inputmode="none" keeps the on-screen keyboard away.
function park(el) {
  if (parked(el)) return;
  el.dataset.remoteMode = el.getAttribute('inputmode') ?? '';
  el.setAttribute('inputmode', 'none');
  el.dataset.remote = 'parked';
}
function unpark(el) {
  if (!parked(el)) return;
  const mode = el.dataset.remoteMode;
  if (mode) el.setAttribute('inputmode', mode); else el.removeAttribute('inputmode');
  delete el.dataset.remote;
  delete el.dataset.remoteMode;
}

// Start typing: the keyboard setting goes back, and the box is focused afresh so a TV shows its
// keyboard. The cursor goes to the end.
function startTyping(el) {
  unpark(el);
  el.blur();
  el.focus();
  try { el.setSelectionRange(el.value.length, el.value.length); } catch {}   // number boxes have no cursor
  try { navigator.virtualKeyboard?.show(); } catch {}
  // A screen with no keyboard (the TV, the installer): wapa-box's own, osk.js.
  if (typeof oskOpen === 'function') oskOpen(el);
}

// Stop typing but stay on the box: the keyboard goes, what was typed stays.
function stopTyping(el) {
  el.blur();
  park(el);
  el.focus();
}

// Whether the cursor sits at the edge the arrow points to, so the arrow should leave the box.
function atEdge(el, key) {
  let start, end;
  try { start = el.selectionStart; end = el.selectionEnd; } catch { return true; }
  if (start === null) return true;   // number and email boxes: no cursor to move
  if (start !== end) return false;
  const v = el.value;
  if (key === 'ArrowLeft') return start === 0;
  if (key === 'ArrowRight') return start === v.length;
  if (!el.matches('textarea')) return true;
  return key === 'ArrowUp' ? !v.slice(0, start).includes('\n') : !v.slice(start).includes('\n');
}

// Open a dropdown's list. Where the browser can't, step to the next option instead.
function openSelect(el) {
  try {
    el.showPicker();
  } catch {
    if (!el.options.length) return;
    el.selectedIndex = (el.selectedIndex + 1) % el.options.length;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
}

// OK and Back on text boxes and dropdowns. Capture phase, ahead of the boxes' own keys (the
// search box clears itself on Escape, which here only stops typing).
document.addEventListener('keydown', e => {
  if (!remoteOn() || e.altKey || e.ctrlKey || e.metaKey || document.body.dataset.page === 'play') return;
  const el = document.activeElement;
  if (isTextBox(el)) {
    if (parked(el)) {
      if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); startTyping(el); }
      else if (e.key.length === 1 || e.key === 'Delete') unpark(el);   // a real keyboard: just type
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      stopTyping(el);
    }
  } else if (el?.matches('select') && e.key === 'Enter') {
    e.preventDefault();
    e.stopPropagation();
    openSelect(el);
  }
}, true);

// A box chosen any other way (a click, a tap, Tab, the page focusing it) is for typing.
document.addEventListener('pointerdown', e => unpark(e.target), true);
document.addEventListener('input', e => unpark(e.target), true);
document.addEventListener('focusout', e => { if (document.activeElement !== e.target) unpark(e.target); }, true);

// The arrows.
document.addEventListener('keydown', e => {
  if (!ARROWS.includes(e.key) || !remoteOn()) return;
  if (document.body.dataset.page === 'play' || e.altKey || e.ctrlKey || e.metaKey) return;
  const active = document.activeElement;
  if (active?.closest('[contenteditable]')) return;
  // Typing: the cursor moves (or Shift selects) until it reaches the edge, then the arrow leaves.
  if (isTextBox(active) && !parked(active) && (e.shiftKey || !atEdge(active, e.key))) return;

  // While a dialog is open, focus stays inside it.
  const dialog = document.querySelector('dialog[open]');
  const scope = dialog || document;
  // Pop-ups in the corner are never a stop for the arrows: they come and go on their own and would
  // pull the remote away from the page. They stay clickable, and the bell keeps them. If focus is
  // already in one (a click), the arrows can still move within and out of it.
  const inToasts = !!active?.closest('#toasts');
  const items = [...scope.querySelectorAll(FOCUSABLE)]
    .filter(n => n.offsetParent !== null && !n.hidden && (inToasts || !n.closest('#toasts')));
  if (!items.length) return;
  e.preventDefault();

  if (!items.includes(active)) { go(items[0]); return; }
  // Stay in the same part of the page (top bar, menu, the page itself) while it has something
  // that way, so Up from a list reaches the page's own search box before the top bar's.
  const region = el => el.closest('header, nav, main, dialog');
  const here = region(active);
  // In a row (posters, chips), Left and Right stay in it. Past its first or last item they may only
  // reach something level with it, like the menu beside the page, never a card in another row: at
  // the row's end the row nudges instead, so the remote doesn't drop down a row by itself.
  const row = active.closest(ROWS);
  if (row && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
    const r = active.getBoundingClientRect();
    const level = n => { const b = n.getBoundingClientRect(); return b.top < r.bottom && b.bottom > r.top; };
    const best = nearest(active, items.filter(n => row.contains(n)), e.key) ||
      nearest(active, items.filter(n => !n.closest(ROWS) && level(n)), e.key);
    if (best) go(best); else nudge(row, e.key);
    return;
  }
  const best = nearest(active, items.filter(n => region(n) === here), e.key) || nearest(active, items, e.key);
  if (best) go(best);
});

// A row's end: a short shake toward the arrow (components.css), so the press shows it was heard.
function nudge(row, key) {
  row.dataset.nudge = key === 'ArrowLeft' ? 'start' : 'end';
  clearTimeout(row.nudgeTimer);
  row.nudgeTimer = setTimeout(() => { delete row.dataset.nudge; }, 250);
}

// The item nearest straight ahead of el in the arrow's direction.
function nearest(el, items, key) {
  const r = el.getBoundingClientRect();
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  const horizontal = key === 'ArrowLeft' || key === 'ArrowRight';
  let best = null;
  let bestScore = Infinity;
  for (const n of items) {
    if (n === el) continue;
    const b = n.getBoundingClientRect();
    const dx = b.left + b.width / 2 - cx;
    const dy = b.top + b.height / 2 - cy;
    const ahead = { ArrowLeft: -dx, ArrowRight: dx, ArrowUp: -dy, ArrowDown: dy }[key];
    if (ahead < 2) continue;
    // Prefer the nearest item straight ahead; sideways drift costs more than distance ahead.
    // Measured edge to edge, so a wide text box right beside a button beats a small chip that
    // is nearer by its middle.
    const gap = Math.max(0, { ArrowLeft: r.left - b.right, ArrowRight: b.left - r.right, ArrowUp: r.top - b.bottom, ArrowDown: b.top - r.bottom }[key]);
    const side = horizontal ? Math.max(0, b.top - r.bottom, r.top - b.bottom) : Math.max(0, b.left - r.right, r.left - b.right);
    const score = gap + side * 3 + Math.abs(horizontal ? dy : dx) / 2;
    if (score < bestScore) { bestScore = score; best = n; }
  }
  return best;
}

// Move to an item. A text box it lands on is parked, not typed in.
function go(el) {
  if (isTextBox(el)) park(el);
  el.focus();
  el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

// ---------- TV mode ----------

// Typing: in a text box and not just parked on it. Dropdowns and checkboxes aren't typing.
const typing = el => (isTextBox(el) && !parked(el)) || !!el?.closest?.('[contenteditable]');

// The previous page in the app, or home if wapa-box was opened here.
function remoteBack() {
  if (routeCount > 1) history.back();
  else location.hash = '#/';
}

// Back: Backspace, or a remote's Back key when it sends that, goes to the previous page. Remotes
// that send the browser's own Back key work anyway. Dialogs and the player keep their keys.
document.addEventListener('keydown', e => {
  if (!tvOn() || e.key !== 'Backspace' || e.altKey || e.ctrlKey || e.metaKey) return;
  if (typing(document.activeElement) || document.querySelector('dialog[open]') || document.body.dataset.page === 'play') return;
  e.preventDefault();
  remoteBack();
});

// The pointer: hidden two seconds after the mouse stops, back as soon as it moves.
let pointerTimer = null;
document.addEventListener('pointermove', () => {
  if (!tvOn()) return;
  delete document.documentElement.dataset.pointer;
  clearTimeout(pointerTimer);
  pointerTimer = setTimeout(() => { document.documentElement.dataset.pointer = 'hidden'; }, 2000);
});

// Links to other sites (Arch news, Jellyseerr elsewhere) would open where the remote can't get
// back from, so the TV says where they go instead.
document.addEventListener('click', e => {
  if (!tvOn()) return;
  const a = e.target.closest?.('a[href]');
  if (!a) return;
  const url = new URL(a.href, location.href);
  if (url.origin === location.origin && a.target !== '_blank') return;
  e.preventDefault();
  snackbar(`That opens on a phone or computer, not on the TV: ${url.host}${url.pathname === '/' ? '' : url.pathname}`);
}, true);

// ---------- Gamepads ----------
// With the arrows on (TV mode, or the setting), a gamepad moves around the same way: the D-pad and
// the left stick are the arrow keys, A (the bottom button) is OK, and B (the right one) is Back.
// A held direction repeats after a moment. The pad is read every frame, but only while one is
// connected and the page is shown. It's left alone while the focus is in a game's frame (the game
// reads the pad itself there), and in TV mode while a game runs on the TV (Play on TV, games.js):
// RetroArch has the pad then, and covers this screen.

const PAD_DELAY = 400;   // ms a direction is held before it repeats
const PAD_EVERY = 140;   // ms between repeats
const PAD_STICK = 0.5;   // how far the stick goes before it counts
const PAD_SCROLL = 18;   // px a frame the right stick scrolls at full tilt
// The standard layout's buttons (the Gamepad spec): A, B, Y, the shoulder buttons, Start and the
// D-pad. Y is the top button (triangle on a PlayStation pad), Start the right one in the middle.
const PAD_BUTTONS = { 0: 'Enter', 1: 'Back', 2: 'Space', 3: 'Search', 4: 'TabPrev', 5: 'TabNext', 9: 'Menu', 12: 'ArrowUp', 13: 'ArrowDown', 14: 'ArrowLeft', 15: 'ArrowRight' };
// Tab bars that the shoulder buttons step through: Server tools, the libraries' tabs, and chips
// marked as tabs (Requests). The current tab is marked aria-current or aria-pressed.
const TAB_BARS = '#tools-tabs, .archive-tabs, [role="tablist"]';
// What OK clicks, as Enter would; anything else gets the Enter key only.
const PAD_CLICKS = 'a[href], button, summary, input[type="checkbox"], input[type="radio"], input[type="button"], input[type="submit"]';

let padFrame = 0;
let padPrimed = false;          // buttons already down when reading starts don't count
const padHeld = new Map();      // what's held: { next: when it repeats }

const padsNow = () => {
  try { return [...(navigator.getGamepads?.() || [])].filter(p => p && p.connected !== false); } catch { return []; }
};

function padPressed() {
  const keys = new Set();
  for (const p of padsNow()) {
    [...(p.buttons || [])].forEach((b, i) => { if (PAD_BUTTONS[i] && (b?.pressed || b?.value > 0.5)) keys.add(PAD_BUTTONS[i]); });
    const [x = 0, y = 0] = p.axes || [];
    if (Math.max(Math.abs(x), Math.abs(y)) >= PAD_STICK) {
      keys.add(Math.abs(x) > Math.abs(y) ? (x < 0 ? 'ArrowLeft' : 'ArrowRight') : (y < 0 ? 'ArrowUp' : 'ArrowDown'));
    }
  }
  return keys;
}

// Whether the pad is this page's now. (tvGameOn: games.js, from the Games page's look at the TV.)
const padOurs = () => remoteOn() && document.activeElement?.tagName !== 'IFRAME' && !(tvOn() && tvGameOn);

const padTarget = () => (document.activeElement && document.activeElement !== document.body ? document.activeElement : document.body);
const padKeyEvent = key => new KeyboardEvent('keydown', { key, code: key, bubbles: true, cancelable: true });

// OK: the Enter key, which text boxes and dropdowns take as the remote's OK (above), and then a
// click, as Enter on a link or button does.
function padOk() {
  const el = padTarget();
  if (!el.dispatchEvent(padKeyEvent('Enter'))) return;
  if (el.matches(PAD_CLICKS)) el.click();
  else if (isTextBox(el) && el.form) el.form.requestSubmit();
}

// Back for what's open on the page: stops typing, closes a dialog or the top bar's panels, closes
// the player's menu or leaves its controls. Says whether there was anything to close. The Android
// app (android/) asks this first when the system's Back is pressed, and goes back a page only when
// it says false; keep the name, and keep it answering true or false.
function backInPage() {
  if (typeof oskKey === 'function' && oskKey('Back')) return true;
  const el = padTarget();
  if (isTextBox(el) && !parked(el)) { stopTyping(el); return true; }
  const dialog = document.querySelector('dialog[open]');
  if (dialog) {
    // As Escape does: a dialog that must stay open says so on its cancel event.
    if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close();
    return true;
  }
  if (document.querySelector('#bell-panel:not([hidden]), #link-panel:not([hidden])')) {
    el.dispatchEvent(padKeyEvent('Escape'));
    return true;
  }
  return document.body.dataset.page === 'play' && !el.dispatchEvent(padKeyEvent('Escape'));
}

// Back, as the remote's: whatever is open on the page first, otherwise the previous page.
function padBack() {
  if (!backInPage()) remoteBack();
}

function padArrow(key) {
  const el = padTarget();
  // Typing: Left and Right move the cursor, as the keys do, until it's at either end.
  if (isTextBox(el) && !parked(el) && (key === 'ArrowLeft' || key === 'ArrowRight') && !atEdge(el, key)) {
    const at = el.selectionStart + (key === 'ArrowLeft' ? -1 : 1);
    el.setSelectionRange(at, at);
    return;
  }
  el.dispatchEvent(padKeyEvent(key));
}

const shown = el => !!el && !el.closest('[hidden]') && el.getClientRects().length > 0;

// Menu (Start, or a remote's Menu key on the TV): the focus goes to the menu, on the page open now.
function remoteMenu() {
  const items = [...document.querySelectorAll('#nav .nav-item')].filter(shown);
  const el = items.find(a => a.getAttribute('aria-current') === 'page') || items[0];
  if (el) go(el);
}

// Search (Y, or a remote's Search key): the search box at the top, typing, so a TV shows its keyboard.
function remoteSearch() {
  const box = document.querySelector('#search input[name="q"]');
  if (shown(box)) startTyping(box);
}

// The shoulder buttons: the tab before or after the current one, in the page's first tab bar.
function remoteTab(step) {
  const bar = [...document.querySelectorAll(TAB_BARS)].find(shown);
  if (!bar) return;
  const tabs = [...bar.querySelectorAll('a[href], button:not([disabled])')].filter(shown);
  const at = tabs.findIndex(t => ['page', 'true'].includes(t.getAttribute('aria-current')) || t.getAttribute('aria-pressed') === 'true');
  const next = tabs[at + step];
  if (!next) return;
  next.click();
  go(next);
}

// Whether Start, Y and the shoulders are free: not while a dialog is open or a video plays (the
// player has its own keys), and not while typing.
const extrasFree = () => !document.querySelector('dialog[open]') && document.body.dataset.page !== 'play' && !typing(document.activeElement);

function padKey(key) {
  // The focus outline shows for the pad, as it does for keys (skin.css).
  document.documentElement.dataset.pad = 'on';
  if (typeof oskKey === 'function' && oskKey(key)) return;
  if (key === 'Enter') padOk();
  else if (key === 'Back') padBack();
  else if (key.startsWith('Arrow')) padArrow(key);
  else if (!extrasFree()) return;
  else if (key === 'Menu') remoteMenu();
  else if (key === 'Search') remoteSearch();
  else if (key === 'TabPrev') remoteTab(-1);
  else if (key === 'TabNext') remoteTab(1);
}

// The right stick scrolls the page (or the open dialog), smoothly while it's held.
function padScroll() {
  let x = 0, y = 0;
  for (const p of padsNow()) {
    const [, , ax = 0, ay = 0] = p.axes || [];
    if (Math.abs(ax) > Math.abs(x)) x = ax;
    if (Math.abs(ay) > Math.abs(y)) y = ay;
  }
  const dead = v => (Math.abs(v) < 0.25 ? 0 : v);
  x = dead(x); y = dead(y);
  if (!x && !y) return;
  const box = document.querySelector('dialog[open]') || document.scrollingElement;
  box.scrollBy(x * PAD_SCROLL, y * PAD_SCROLL);
}

// Remotes that act as a keyboard often have Back, Home, Search and Menu keys too. The browser's
// own Back key closes what's open first, as B does.
const REMOTE_KEYS = { BrowserBack: 'Back', GoBack: 'Back', BrowserHome: 'Home', GoHome: 'Home', BrowserSearch: 'Search', ContextMenu: 'Menu' };
document.addEventListener('keydown', e => {
  const act = REMOTE_KEYS[e.key];
  if (!act || !remoteOn() || e.altKey || e.ctrlKey || e.metaKey) return;
  // A computer keyboard's Menu key keeps opening the right-click menu, except on the TV.
  if (act === 'Menu' && !tvOn()) return;
  if (act !== 'Back' && !extrasFree()) return;
  if (act === 'Back' && typing(document.activeElement)) return;
  e.preventDefault();
  if (act === 'Back') padBack();
  else if (act === 'Home') location.hash = '#/';
  else if (act === 'Search') remoteSearch();
  else remoteMenu();
});

function padTick(t) {
  padFrame = 0;
  if (document.hidden || !padsNow().length) { padHeld.clear(); return; }
  const now = padPressed();
  const act = padPrimed && padOurs();
  for (const k of [...padHeld.keys()]) if (!now.has(k)) padHeld.delete(k);
  for (const k of now) {
    const held = padHeld.get(k);
    if (!held) {
      padHeld.set(k, { next: t + PAD_DELAY });
      if (act) padKey(k);
    } else if (k.startsWith('Arrow') && t >= held.next) {
      held.next = t + PAD_EVERY;
      if (act) padKey(k);
    }
  }
  if (act) padScroll();
  padPrimed = true;
  padFrame = requestAnimationFrame(padTick);
}

function padStart() {
  if (padFrame || document.hidden || !padsNow().length) return;
  padPrimed = false;
  padHeld.clear();
  padFrame = requestAnimationFrame(padTick);
}
function padStop() {
  cancelAnimationFrame(padFrame);
  padFrame = 0;
  padHeld.clear();
}

addEventListener('gamepadconnected', padStart);
addEventListener('gamepaddisconnected', () => { if (!padsNow().length) padStop(); });
document.addEventListener('visibilitychange', () => { if (document.hidden) padStop(); else padStart(); });
// The mouse or a touch takes over again: the focus outline goes back to the browser's own rules.
document.addEventListener('pointerdown', () => { delete document.documentElement.dataset.pad; }, true);
padStart();
