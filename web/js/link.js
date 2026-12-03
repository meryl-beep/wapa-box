// The status line in the top bar, as a real monitor of the connection to the server. Every
// request to Jellyfin is timed, a small ping fills the gaps every ten seconds, and the player
// reports stutters. The heart trace draws the last beats: a taller spike is a slower answer, a
// flat stretch is a request that got no answer, and a jagged one is a stutter during playback.
// Clicking it opens the numbers.

const LINK_PING_MS = 10000;
const LINK_KEEP = 40;          // samples kept; the trace shows the last LINK_BEATS
const LINK_BEATS = 7;
const LINK_SLOW_MS = 250;      // typical answer above this reads SLOW
const LINK_WEAK_MS = 700;      // and above this, WEAK
const LINK_LEVELS = {
  ok: { word: 'OK', text: 'The connection to the server is good.' },
  slow: { word: 'Slow', text: 'The server answers slowly. Pages take a moment; video should still play.' },
  weak: { word: 'Weak', text: 'The connection is unsteady. Expect slow pages and stutters; a lower quality in the player helps.' },
  lost: { word: 'Lost', text: "The server isn't answering. Check that this device is on the network and the server is on." },
};

const link = {
  samples: [],        // { ms, at } for an answer, { ms: null, at } for none, { stutter: true, at }
  stutters: 0,        // in the video playing now, or the last one played
  dropped: null,      // { dropped, total } frames of the last video
  title: '',          // what was playing
};

const median = list => {
  const s = [...list].sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) / 2)] : null;
};

// Where the connection stands, from the last few answers: { level, ms (typical), last, lost }.
function linkLevel(samples = link.samples, now = Date.now()) {
  const pings = samples.filter(s => !s.stutter);
  const recent = pings.slice(-6);
  const times = recent.filter(s => s.ms !== null).map(s => s.ms);
  const lost = recent.filter(s => s.ms === null).length;
  const ms = median(times);
  const last = pings.at(-1);
  const stutters = samples.filter(s => s.stutter && now - s.at < 60e3).length;
  let level = 'ok';
  if (recent.length && recent.slice(-2).every(s => s.ms === null)) level = 'lost';
  else if (lost >= 2 || ms > LINK_WEAK_MS || stutters >= 3) level = 'weak';
  else if (lost || ms > LINK_SLOW_MS || stutters) level = 'slow';
  return { level, ms, last: last ? last.ms : null, lost, stutters };
}

// The trace's points for the last beats, in the SVG's 100 by 20 box with the baseline at y = 12.
// Each beat is 100 / LINK_BEATS wide. Answer times up to 0.8 seconds map to spikes 4.5 to 9 high.
function linkTrace(samples = link.samples) {
  const beats = samples.slice(-LINK_BEATS);
  const w = 100 / LINK_BEATS;
  const pts = ['0,12'];
  const x0 = 100 - beats.length * w;
  if (beats.length && x0 > 0) pts.push(`${x0.toFixed(1)},12`);
  beats.forEach((s, n) => {
    const x = x0 + n * w;
    const at = f => (x + w * f).toFixed(1);
    if (s.stutter) {
      // A stutter: a short burst of jitter instead of a clean beat.
      pts.push(`${at(0.2)},12`, `${at(0.3)},8`, `${at(0.4)},15`, `${at(0.5)},9`, `${at(0.6)},15`, `${at(0.7)},10`, `${at(0.8)},12`);
    } else if (s.ms !== null) {
      const h = 4.5 + 4.5 * Math.min(1, s.ms / 800);
      pts.push(`${at(0.3)},12`, `${at(0.42)},${(12 - h).toFixed(1)}`, `${at(0.58)},${(12 + h * 0.75).toFixed(1)}`, `${at(0.7)},${(12 - h * 0.35).toFixed(1)}`, `${at(0.82)},12`);
    }
    // No answer: nothing drawn, so the line stays flat for that beat.
  });
  pts.push('100,12');
  return pts.join(' ');
}

const msText = ms => (ms === null || ms === undefined ? 'no answer' : `${Math.round(ms)} ms`);

function linkRender() {
  const el = document.getElementById('vitals');
  if (!el) return;
  const st = linkLevel();
  el.dataset.link = st.level;
  const pts = linkTrace();
  el.querySelectorAll('polyline').forEach(p => p.setAttribute('points', pts));
  el.querySelector('.vitals-state').textContent = st.level === 'ok' && st.ms !== null ? `${Math.round(st.ms)}ms` : LINK_LEVELS[st.level].word;
  el.setAttribute('aria-label', `Connection: ${LINK_LEVELS[st.level].word}${st.ms !== null ? `, ${msText(st.ms)}` : ''}. Show details`);
  // The ID card at the foot of the menu says the same word (index.html).
  const tag = document.getElementById('tag-link-word');
  if (tag) tag.textContent = LINK_LEVELS[st.level].word;
  if (!document.getElementById('link-panel').hidden) linkPanel();
}

function linkPush(sample) {
  link.samples.push({ ...sample, at: Date.now() });
  if (link.samples.length > LINK_KEEP) link.samples.shift();
  linkRender();
}
// From api() in core.js: how long a request took, or null when it got no answer at all.
function linkSample(ms) { linkPush({ ms }); }
// From the player: the picture stopped to wait for data (not counting seeks).
function linkStutter() { link.stutters++; linkPush({ stutter: true }); }
// From the player, when a video starts and when it closes.
function linkPlayback(title, frames) {
  if (frames === undefined) { link.title = title; link.stutters = 0; link.dropped = null; } else link.dropped = frames;
  linkRender();
}

// A ping when nothing else has asked the server anything for a while. Unauthenticated and tiny.
async function linkPing() {
  if (document.hidden || !session) return;
  const last = link.samples.filter(s => !s.stutter).at(-1);
  if (last && Date.now() - last.at < LINK_PING_MS - 500) return;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 5000);
  const t0 = performance.now();
  try {
    const res = await fetch(`${API}/System/Info/Public`, { signal: ctl.signal, cache: 'no-store' });
    linkSample(res.ok ? performance.now() - t0 : null);
  } catch {
    linkSample(null);
  } finally {
    clearTimeout(timer);
  }
}

function linkPanel() {
  const st = linkLevel();
  const pings = link.samples.filter(s => !s.stutter);
  const times = pings.filter(s => s.ms !== null).map(s => s.ms);
  const lost = pings.length - times.length;
  const frames = link.dropped;
  const rows = [
    ['Answer time', st.ms === null ? 'no answer' : `${msText(st.ms)} typical · ${msText(st.last)} just now`],
    ['Slowest', times.length ? msText(Math.max(...times)) : '–'],
    ['Unanswered', `${lost} of the last ${pings.length} requests`],
    ['Stutters', link.title ? `${link.stutters} while playing ${link.title}` : 'Nothing played yet'],
    ...(frames ? [['Dropped frames', `${frames.dropped} of ${frames.total}${frames.total ? ` (${(frames.dropped / frames.total * 100).toFixed(1)}%)` : ''}`]] : []),
  ];
  document.getElementById('link-panel').innerHTML = `
    <div class="bell-head"><span>Connection</span><span lang="de" aria-hidden="true">Verbindung</span></div>
    <div class="link-body">
      <p class="title-medium link-word" data-link="${st.level}">${LINK_LEVELS[st.level].word}</p>
      <p class="body-medium muted">${LINK_LEVELS[st.level].text}</p>
      <dl class="facts">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
      <p class="body-medium muted">Answer time is how long the server takes to reply to this device, network included. A stutter is the picture stopping to wait for data.</p>
    </div>`;
}

function bindLink() {
  const btn = document.getElementById('vitals');
  const panel = document.getElementById('link-panel');
  const close = () => { panel.hidden = true; btn.setAttribute('aria-expanded', 'false'); };
  btn.onclick = () => {
    if (!panel.hidden) { close(); return; }
    linkPanel();
    document.getElementById('toasts')?.replaceChildren();   // they would cover it on a phone
    panel.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
  };
  document.addEventListener('click', e => { if (!panel.hidden && !e.target.closest('#vitals, #link-panel')) close(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !panel.hidden) { close(); btn.focus(); } });
  window.addEventListener('hashchange', close);
  window.addEventListener('offline', () => linkSample(null));
  setInterval(linkPing, LINK_PING_MS);
  linkRender();
}

if (typeof module !== 'undefined') module.exports = { linkLevel, linkTrace, LINK_BEATS };
