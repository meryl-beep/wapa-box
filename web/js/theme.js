// Theme: base colors and CRT effects, plus accessibility switches, picked on the Settings page
// and saved per browser.
// Loaded in <head> after the stylesheets, so a saved theme applies before the first paint.
// The defaults live in css/tokens.css; this file only stores and applies overrides.

const THEME_KEY = 'theme';

// Editable colors. Each maps to a --c-<key> custom property in tokens.css.
const THEME_COLORS = [
  { key: 'accent', name: 'Signal', help: 'Active items, focus, progress, buttons' },
  { key: 'bg', name: 'Background', help: 'Page and panel surfaces' },
  { key: 'text', name: 'Text', help: 'Titles and body text' },
  { key: 'dim', name: 'Dim text', help: 'Secondary text and labels' },
  { key: 'alert', name: 'Alert', help: 'Error messages' },
  { key: 'glitch', name: 'Glitch', help: 'Color fringe when a page comes in' },
];

// Effects. Each maps to a data-<key>="on|off" attribute on <html>.
const THEME_FX = [
  { key: 'scanlines', name: 'Scanlines', help: 'CRT lines and a dark vignette over the screen', on: false },
  { key: 'flicker', name: 'Flicker and static', help: 'Screen flicker, and a burst of static on page changes', on: true },
  { key: 'glow', name: 'Phosphor glow', help: 'Glow around lit text and frames', on: false },
  { key: 'tint', name: 'Duotone artwork', help: 'Posters drawn in the theme colors until hovered', on: true },
  { key: 'artfx', name: 'Effects over artwork', help: 'Fine scanlines and dither on posters and backdrops', on: false },
  { key: 'lofi', name: 'Low-res artwork', help: 'Loads small artwork and scales it up with hard pixels', on: false },
];

const THEMES = {
  signal: { name: 'Signal', colors: { bg: '#070505', accent: '#e0141e', text: '#e8e2d4', dim: '#8e847a', alert: '#ff5340', glitch: '#4fd2cf' } },
  rust: { name: 'Rust', colors: { bg: '#0a0605', accent: '#c8401c', text: '#e4d6c0', dim: '#8c7a68', alert: '#ff6a3d', glitch: '#62b8d8' } },
  amber: { name: 'Amber', colors: { bg: '#0a0704', accent: '#ffb000', text: '#ffe2a8', dim: '#a07c42', alert: '#ff5a36', glitch: '#57c7ff' } },
  phosphor: { name: 'Phosphor', colors: { bg: '#040805', accent: '#33ff66', text: '#c8ffd4', dim: '#5f9a6c', alert: '#ff5340', glitch: '#ff4fd8' } },
  coolant: { name: 'Coolant', colors: { bg: '#04080a', accent: '#2ad4e8', text: '#d6eef2', dim: '#6b8a92', alert: '#ff5340', glitch: '#ff3a5c' } },
  bone: { name: 'Bone', colors: { bg: '#0b0a08', accent: '#e8dfc8', text: '#f2ece0', dim: '#8a8478', alert: '#e0141e', glitch: '#e0141e' } },
  ultraviolet: { name: 'Ultraviolet', colors: { bg: '#07040c', accent: '#9b4dff', text: '#ebe3f8', dim: '#8a7ea3', alert: '#ff4d73', glitch: '#3df5c8' } },
  nightshade: { name: 'Nightshade', colors: { bg: '#0a050c', accent: '#c77dff', text: '#f1e7fb', dim: '#9585a8', alert: '#ff5c7a', glitch: '#ffd166' } },
};

const HEX = /^#[0-9a-f]{6}$/i;

function themeLoad() {
  try {
    const t = JSON.parse(localStorage.getItem(THEME_KEY));
    return { colors: { ...t?.colors }, fx: { ...t?.fx } };
  } catch {
    return { colors: {}, fx: {} };
  }
}

function themeSave(t) {
  try { localStorage.setItem(THEME_KEY, JSON.stringify(t)); } catch {}
}

// Normalises any CSS color to #rrggbb, so <input type="color"> can show it.
const toHex = (() => {
  const ctx = document.createElement('canvas').getContext('2d');
  return css => {
    ctx.fillStyle = '#000000';
    ctx.fillStyle = css;
    return HEX.test(ctx.fillStyle) ? ctx.fillStyle : '#000000';
  };
})();

// WCAG relative luminance and contrast ratio, for picking text that reads on the accent.
function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map(i => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
// a and b mixed, p of the way to b.
const mixHex = (a, b, p) => '#' + [1, 3, 5].map(i => Math.round(
  parseInt(a.slice(i, i + 2), 16) * (1 - p) + parseInt(b.slice(i, i + 2), 16) * p).toString(16).padStart(2, '0')).join('');
// Small text needs 4.5:1 (WCAG AA). Lifts fg toward another color, a step at a time, until it gets there.
const READABLE = 4.5;
function readable(fg, surface, toward) {
  for (let p = 0; p <= 1; p += 0.02) {
    const c = mixHex(fg, toward, p);
    if (contrast(c, surface) >= READABLE) return c;
  }
  return toward;
}
// A color at full strength (its brightest channel at 255), then a fifth of the way to white.
function brighten(hex) {
  const ch = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  const k = 255 / Math.max(1, ...ch);
  return mixHex('#' + ch.map(v => Math.round(v * k).toString(16).padStart(2, '0')).join(''), '#ffffff', 0.2);
}
// Panels are the background with a touch of accent (--md-surface-container-high), a little lighter.
const themePanel = c => mixHex(c.bg, c.accent, 0.08);

// The colors in effect right now: saved overrides on top of the tokens.css defaults.
function themeColors() {
  const cs = getComputedStyle(document.documentElement);
  return Object.fromEntries(THEME_COLORS.map(({ key }) =>
    [key, toHex(cs.getPropertyValue(`--c-${key}`).trim())]));
}

function themeApply(t) {
  const root = document.documentElement;
  for (const { key } of THEME_COLORS) {
    const v = t.colors[key];
    if (HEX.test(v || '')) root.style.setProperty(`--c-${key}`, v);
    else root.style.removeProperty(`--c-${key}`);
  }
  for (const { key, on } of THEME_FX) {
    root.dataset[key] = (t.fx[key] ?? on) ? 'on' : 'off';
  }

  // Button text: background or text color, whichever stands out more on the accent.
  const c = themeColors();
  if (contrast(c.text, c.accent) > contrast(c.bg, c.accent)) root.style.setProperty('--c-on-accent', 'var(--c-text)');
  else root.style.removeProperty('--c-on-accent');

  // Accent and alert used as text (labels, links, errors): lifted toward the text color just
  // enough to read on panels. Bars, borders, and buttons keep the exact colors.
  // The accent as text is also brightened a step first (#e0141e reads as #ff4a52), as in the
  // redesign mockup: red labels and headings stand out on the black.
  for (const key of ['accent', 'alert']) {
    const ink = readable(key === 'accent' ? brighten(c[key]) : c[key], themePanel(c), c.text);
    if (ink === c[key]) root.style.removeProperty(`--c-${key}-text`);
    else root.style.setProperty(`--c-${key}-text`, ink);
  }

  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', c.bg);
}

// One line for Settings on how readable the colors are: text that's hard to read on the
// background, or the accent and alert colors being lightened for text.
function colorCheck(c) {
  const ratio = (a, b) => `${contrast(a, b).toFixed(1)}:1`;
  const hard = THEME_COLORS.filter(({ key }) => key === 'text' || key === 'dim')
    .filter(({ key }) => contrast(c[key], c.bg) < READABLE)
    .map(({ key, name }) => `${name} is hard to read on this background (${ratio(c[key], c.bg)}; aim for 4.5:1 or more).`);
  if (hard.length) return hard.join(' ');
  const lifted = THEME_COLORS.filter(({ key }) => (key === 'accent' || key === 'alert') &&
    readable(c[key], themePanel(c), c.text) !== c[key]).map(({ name }) => name);
  if (lifted.length) return `All text reads clearly. ${lifted.join(' and ')} ${lifted.length > 1 ? 'are' : 'is'} lightened a little where used as text, so ${lifted.length > 1 ? 'they stay' : 'it stays'} readable.`;
  return 'All text reads clearly on this background.';
}

// Theme code for sharing: the full set of colors and effects as compact JSON.
function themeExport() {
  const t = themeLoad();
  const fx = Object.fromEntries(THEME_FX.map(({ key, on }) => [key, t.fx[key] ?? on]));
  return JSON.stringify({ ...themeColors(), fx });
}

// Accepts a code from themeExport. Unknown keys and malformed colors are ignored.
// Returns null if nothing usable was found.
function themeParse(code) {
  let raw;
  try { raw = JSON.parse(code); } catch { return null; }
  if (!raw || typeof raw !== 'object') return null;
  const colors = {};
  for (const { key } of THEME_COLORS) if (HEX.test(raw[key] || '')) colors[key] = raw[key].toLowerCase();
  const fx = {};
  for (const { key } of THEME_FX) if (typeof raw.fx?.[key] === 'boolean') fx[key] = raw.fx[key];
  return Object.keys(colors).length || Object.keys(fx).length ? { colors, fx } : null;
}

themeApply(themeLoad());

// ---------- Accessibility ----------
// Switches saved apart from the theme, so sharing or changing a theme leaves them alone.
// Each maps to a data-<key> attribute on <html> (data-big-text for bigText), styled in layout.css.

const A11Y_KEY = 'a11y';
const A11Y = [
  { key: 'dyslexic', name: 'Dyslexia-friendly font', help: 'OpenDyslexic for all text, with weighted letter bottoms that are harder to flip or mix up' },
  { key: 'plainFont', name: 'Plain font', help: "Your device's everyday font instead of the terminal and pixel fonts" },
  { key: 'bigText', name: 'Larger text', help: 'Text and controls a quarter bigger' },
  { key: 'contrast', name: 'High contrast', help: 'Brighter secondary text and borders, and artwork in its own colors' },
  { key: 'calm', name: 'Calm screen', help: 'No flicker, static, glitches, scanlines, or animation' },
  { key: 'focusRing', name: 'Bold focus outline', help: 'A thick outline around whatever the keyboard or remote has selected' },
  { key: 'underline', name: 'Underline links', help: "So links don't depend on color alone" },
  { key: 'noGerman', name: 'English labels only', help: 'Hide the German sub-labels in the menu and headings' },
];

function a11yLoad() {
  try { return { ...JSON.parse(localStorage.getItem(A11Y_KEY)) }; } catch { return {}; }
}
function a11ySave(a) {
  try { localStorage.setItem(A11Y_KEY, JSON.stringify(a)); } catch {}
}
function a11yApply(a) {
  for (const { key } of A11Y) document.documentElement.dataset[key] = a[key] ? 'on' : 'off';
}

a11yApply(a11yLoad());

// ---------- TV mode ----------
// For a TV and a remote, such as the TV screen install.sh --with-kiosk sets up, which opens
// wapa-box with ?tv. Saved per browser; Settings → Browsing turns it off. Styled in layout.css,
// and remote.js does the rest.

const TV_KEY = 'tvMode';
function tvLoad() {
  try { return localStorage.getItem(TV_KEY) === 'on'; } catch { return false; }
}
function tvSave(on) {
  try { if (on) localStorage.setItem(TV_KEY, 'on'); else localStorage.removeItem(TV_KEY); } catch {}
}
function tvApply(on) { document.documentElement.dataset.tv = on ? 'on' : 'off'; }
const tvOn = () => document.documentElement.dataset.tv === 'on';

if (new URLSearchParams(location.search).has('tv')) tvSave(true);
tvApply(tvLoad());
