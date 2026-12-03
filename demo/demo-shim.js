// Demo-only glue for the published preview (not part of the app). Loads before everything else.
// - Falls back to in-memory storage when the browser blocks localStorage.
// - Points the fake server's video and subtitle URLs at a bundled test clip and generated captions.
// - Plays "HLS" URLs natively, so the transcode path also lands on the test clip instead of hls.js.
// - Saves the test clip when a title is saved to this device (saved.js), so the saved copy plays.

(() => {
  try { localStorage.setItem('__probe', '1'); localStorage.removeItem('__probe'); }
  catch {
    const m = new Map();
    const mem = {
      getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); },
      removeItem: k => { m.delete(k); }, clear: () => m.clear(), key: i => [...m.keys()][i] ?? null,
      get length() { return m.size; },
    };
    try { Object.defineProperty(window, 'localStorage', { value: mem, configurable: true }); } catch {}
  }

  const media = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
  Object.defineProperty(HTMLMediaElement.prototype, 'src', {
    ...media,
    set(v) { media.set.call(this, typeof v === 'string' && v.includes('/jf/Videos/') ? 'demo.mp4' : v); },
  });
  const can = HTMLMediaElement.prototype.canPlayType;
  HTMLMediaElement.prototype.canPlayType = function (type) {
    return /mpegurl/i.test(type) ? 'maybe' : can.call(this, type);
  };

  const LINES = {
    en: ['Do you hear that? The signal is back.', 'It is coming from the old station.', 'Nobody has been down there in years.',
      'Then who is transmitting?', 'Keep the lights low. We go in slow.', 'This is the demo clip. Every title plays it.',
      'Subtitle size, background and font are in Settings.'],
    de: ['Hörst du das? Das Signal ist zurück.', 'Es kommt von der alten Station.', 'Seit Jahren war niemand mehr dort unten.',
      'Wer sendet dann?', 'Licht gedämpft. Wir gehen langsam rein.', 'Das ist der Demo-Clip. Jeder Titel spielt ihn.',
      'Größe, Hintergrund und Schrift stehen in den Einstellungen.'],
  };
  const SOUNDS = ['[static crackles]', '[distant humming]', '[radio hiss]'];
  const stamp = s => `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}.000`;
  const cache = {};
  function captions(lang, sdh) {
    const key = `${lang}${sdh}`;
    if (cache[key]) return cache[key];
    const lines = LINES[lang];
    let vtt = 'WEBVTT\n\n';
    for (let s = 1, n = 0; s < 1800; s += 5, n++) {
      const text = lines[n % lines.length];
      vtt += `${stamp(s)} --> ${stamp(s + 4)}\n${sdh && n % 2 ? `${SOUNDS[n % 3]}\n` : ''}${text}\n\n`;
    }
    return (cache[key] = `data:text/vtt;charset=utf-8,${encodeURIComponent(vtt)}`);
  }
  const track = Object.getOwnPropertyDescriptor(HTMLTrackElement.prototype, 'src');
  Object.defineProperty(HTMLTrackElement.prototype, 'src', {
    ...track,
    set(v) {
      if (typeof v === 'string' && v.includes('/Subtitles/')) {
        v = captions(/^(ger|deu|de)/i.test(this.srclang) ? 'de' : 'en', /SDH|hearing/i.test(this.label));
      }
      track.set.call(this, v);
    },
  });

  // The stand-in download (preview/mock.js) reads its bytes from saved.body's arrayBuffer(), so the
  // clip is only fetched when a save starts.
  addEventListener('DOMContentLoaded', () => {
    if (window.__mock?.saved) window.__mock.saved.body = { arrayBuffer: () => fetch('demo.mp4').then(r => r.arrayBuffer()) };
  });
})();
