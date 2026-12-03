// The on-screen keyboard, for a screen with no keyboard: the TV screen (cage has no keyboard of its
// own) and the USB installer. Touch types with a tap; a controller moves with the D-pad or stick,
// types with A, Y deletes, X is a space, B closes it (keeping what was typed), Start is Done.
//
// It opens when typing starts in a text box from a controller or remote (remote.js startTyping) or
// a tap, where oskWanted() says so: TV mode, or a page that sets window.oskAlways (the installer).
// Once a real keyboard is used it closes and stays away until the page is loaded again.
// The keys never take the focus: the text box keeps it, with its cursor, so its own handlers (the
// search box's, a form's Enter) work as they do with a keyboard.

const OSK_LAYOUTS = {
  abc: ['1234567890', 'qwertyuiop', 'asdfghjkl\'', ['shift', ...'zxcvbnm', '-', 'back'], ['sym', '@', 'space', '.', 'done']],
  sym: ['1234567890', '!@#$%^&*()', '-_=+[]{};:', ['shift', ...'\'"\\|,<>/?', 'back'], ['abc', '~', 'space', '`', 'done']],
};
const OSK_LABELS = { shift: ['Shift', 'shift'], back: ['Delete', 'backspace'], space: ['Space', 'space_bar'], done: ['Done', 'keyboard_return'], sym: ['?123', ''], abc: ['ABC', ''] };

let oskEl = null;          // the panel, while open
let oskBox = null;         // the text box it types into
let oskLayout = 'abc';
let oskShift = false;
let oskAt = [1, 0];        // the controller's key: [row, column]
let oskKeyboardSeen = false;

const oskWanted = () => !oskKeyboardSeen && (!!window.oskAlways || (typeof tvOn === 'function' && tvOn()));
const oskOpenNow = () => !!oskEl?.isConnected;
const oskTextBox = el => !!el?.matches && (el.matches('textarea') || (el.matches('input') && ['text', 'search', 'password', 'email', 'number', 'url', 'tel'].includes(el.type)));

function oskRows() {
  return OSK_LAYOUTS[oskLayout].map(r => (typeof r === 'string' ? [...r] : r));
}
function oskChar(k) {
  return oskShift && k.length === 1 ? k.toUpperCase() : k;
}

function oskDraw() {
  if (!oskEl) return;
  const rows = oskRows();
  oskAt[0] = Math.min(oskAt[0], rows.length - 1);
  oskAt[1] = Math.min(oskAt[1], rows[oskAt[0]].length - 1);
  oskEl.innerHTML = rows.map((row, r) => `
    <div class="osk-row">${row.map((k, c) => {
      const [label, icon] = OSK_LABELS[k] || [oskChar(k), ''];
      const on = r === oskAt[0] && c === oskAt[1];
      const pressed = k === 'shift' ? ` aria-pressed="${oskShift}"` : '';
      return `<button type="button" class="osk-key${k.length > 1 ? ' osk-wide' : ''}${k === 'space' ? ' osk-space' : ''}${on ? ' osk-at' : ''}" tabindex="-1" data-osk="${esc(k)}" data-r="${r}" data-c="${c}"${pressed} aria-label="${esc(label)}">${icon ? `<span class="material-symbols-sharp" aria-hidden="true">${icon}</span>` : esc(label)}</button>`;
    }).join('')}</div>`).join('');
}

// Types into the box at its cursor, as a key would, and tells the page (an input event).
function oskType(text) {
  const el = oskBox;
  if (!el) return;
  const max = el.maxLength > 0 ? el.maxLength : Infinity;
  try {
    const s = el.selectionStart, e = el.selectionEnd;
    if (text === '\b') {
      if (s === e && s > 0) el.setRangeText('', s - 1, e, 'end');
      else if (s !== e) el.setRangeText('', s, e, 'end');
    } else if (el.value.length - (e - s) + text.length <= max) {
      el.setRangeText(text, s, e, 'end');
    }
  } catch {   // number and email boxes have no cursor: at the end
    if (text === '\b') el.value = el.value.slice(0, -1);
    else if (el.value.length + text.length <= max) el.value += text;
  }
  el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: text === '\b' ? 'deleteContentBackward' : 'insertText', data: text === '\b' ? null : text }));
}

function oskPress(k) {
  if (k === 'shift') { oskShift = !oskShift; oskDraw(); return; }
  if (k === 'sym' || k === 'abc') { oskLayout = k; oskShift = false; oskDraw(); return; }
  if (k === 'back') { oskType('\b'); return; }
  if (k === 'done') { oskDone(); return; }
  oskType(k === 'space' ? ' ' : oskChar(k));
  if (oskShift) { oskShift = false; oskDraw(); }
}

// Done: as Enter in the box (the search box searches, a form is sent), then the keyboard goes.
function oskDone() {
  const el = oskBox;
  oskClose();
  if (!el) return;
  const ev = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true });
  if (el.dispatchEvent(ev) && el.form && !el.matches('textarea')) el.form.requestSubmit();
}

function oskOpen(el) {
  if (!oskTextBox(el) || !oskWanted() || el.readOnly) return;
  oskBox = el;
  if (!oskOpenNow()) {
    oskEl = document.createElement('div');
    oskEl.className = 'osk';
    oskEl.setAttribute('role', 'group');
    oskEl.setAttribute('aria-label', 'On-screen keyboard');
    // A tap on a key types and never moves the focus off the box.
    oskEl.addEventListener('pointerdown', e => { e.preventDefault(); e.stopPropagation(); });
    oskEl.addEventListener('click', e => {
      const b = e.target.closest('[data-osk]');
      if (!b) return;
      oskAt = [Number(b.dataset.r), Number(b.dataset.c)];
      oskPress(b.dataset.osk);
      if (oskOpenNow()) oskDraw();
    });
    oskLayout = 'abc';
    oskShift = false;
    oskAt = [1, 0];
  }
  // Inside a dialog it must be in the dialog: the rest of the page is out of reach while one is open.
  const host = el.closest('dialog[open]') || document.body;
  if (oskEl.parentNode !== host) host.append(oskEl);
  oskDraw();
  document.documentElement.dataset.osk = 'on';
  requestAnimationFrame(() => el.scrollIntoView?.({ block: 'center' }));
}

function oskClose() {
  oskEl?.remove();
  oskEl = null;
  oskBox = null;
  delete document.documentElement.dataset.osk;
}

// The controller while the keyboard is open (remote.js padKey asks here first). Says whether it
// took the key.
function oskKey(key) {
  if (!oskOpenNow()) return false;
  const rows = oskRows();
  const [r, c] = oskAt;
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    const n = rows[r].length;
    oskAt = [r, (c + (key === 'ArrowLeft' ? n - 1 : 1)) % n];
  } else if (key === 'ArrowUp' || key === 'ArrowDown') {
    const nr = (r + (key === 'ArrowUp' ? rows.length - 1 : 1)) % rows.length;
    // Keep about the same place across: rows have different numbers of keys.
    const frac = (c + 0.5) / rows[r].length;
    oskAt = [nr, Math.min(rows[nr].length - 1, Math.floor(frac * rows[nr].length))];
  } else if (key === 'Enter') {
    oskPress(rows[r][c]);
  } else if (key === 'Search') {
    oskType('\b');
  } else if (key === 'Space') {
    oskType(' ');
  } else if (key === 'Menu') {
    oskDone();
    return true;
  } else if (key === 'Back') {
    const el = oskBox;
    oskClose();
    if (el && typeof stopTyping === 'function') stopTyping(el);
    return true;
  } else {
    return true;   // the shoulder buttons do nothing while typing
  }
  oskDraw();
  return true;
}

// A real keyboard: the on-screen one goes, and stays away. (The controller's keys are made up by
// remote.js, and aren't trusted.)
document.addEventListener('keydown', e => {
  if (!e.isTrusted) return;
  oskKeyboardSeen = true;
  if (oskOpenNow()) oskClose();
}, true);
// A tap in a text box opens it; leaving the box closes it.
document.addEventListener('pointerdown', e => {
  if (e.pointerType !== 'touch' && e.pointerType !== 'pen') return;
  const el = e.target.closest?.('input, textarea');
  if (oskTextBox(el)) setTimeout(() => { if (document.activeElement === el) oskOpen(el); }, 0);
}, true);
document.addEventListener('focusout', e => {
  if (e.target === oskBox) setTimeout(() => { if (oskBox && document.activeElement !== oskBox) oskClose(); }, 0);
}, true);
// Another page: closed, unless its box is still there and typing (the search box in the top bar
// changes the address as you type).
addEventListener('hashchange', () => setTimeout(() => {
  if (oskBox && (!oskBox.isConnected || document.activeElement !== oskBox)) oskClose();
}, 0));

if (typeof module !== 'undefined') module.exports = { OSK_LAYOUTS };
