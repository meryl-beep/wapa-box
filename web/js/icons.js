// Pixel icons in the style of the game's item sprites. Each is a 12x12 grid drawn at whole-pixel
// sizes (24px = 2x, 48px = 4x) so the edges stay hard. '#' is the icon's color, '+' the same color
// dimmed, and '*' the theme's accent (the radio tower's beacon, for example). Loads after core.js.

const PX = {
  home: [
    '.....##.....',
    '....####....',
    '...##..##...',
    '..##....##..',
    '.##......##.',
    '############',
    '.#........#.',
    '.#.###....#.',
    '.#.#.#.++.#.',
    '.#.#.#.++.#.',
    '.#.#.#....#.',
    '.##########.',
  ],
  movie: [
    '............',
    '############',
    '#.##..##..##',
    '##..##..##.#',
    '############',
    '#..........#',
    '#....+.....#',
    '#....++....#',
    '#....+.....#',
    '#..........#',
    '############',
    '............',
  ],
  tv: [
    '..#.....#...',
    '...#...#....',
    '....#.#.....',
    '############',
    '#........#.#',
    '#.++++++.#.#',
    '#.++++++.###',
    '#.++++++.#.#',
    '#........###',
    '############',
    '.##......##.',
    '............',
  ],
  search: [
    '............',
    '...####.....',
    '..#....#....',
    '.#......#...',
    '.#.++...#...',
    '.#.+....#...',
    '.#......#...',
    '..#....##...',
    '...######...',
    '........###.',
    '.........###',
    '..........##',
  ],
  list: [
    '............',
    '########....',
    '............',
    '########....',
    '............',
    '#####....#..',
    '.........#..',
    '#####..#####',
    '.........#..',
    '.........#..',
    '............',
    '............',
  ],
  sliders: [
    '............',
    '..##........',
    '++##++++++++',
    '..##........',
    '............',
    '.......##...',
    '+++++++##+++',
    '.......##...',
    '............',
    '....##......',
    '++++##++++++',
    '....##......',
  ],
  // Radio tower: the arcs pulse and the beacon blinks where the icon has the px-live class.
  antenna: [
    '............',
    '.+........+.',
    '+..+....+..+',
    '+.+..**..+.+',
    '+.+..**..+.+',
    '+..+....+..+',
    '.+...##...+.',
    '.....##.....',
    '....####....',
    '....#..#....',
    '...######...',
    '...#....#...',
  ],
  // Portable radio, like the ones in the game's safe rooms.
  radio: [
    '..........#.',
    '.........#..',
    '........#...',
    '############',
    '#..........#',
    '#.+.+.+.##.#',
    '#.+.+.+.##.#',
    '#.+.+.+....#',
    '#.+.+.+.*..#',
    '#..........#',
    '############',
    '............',
  ],
  tape: [
    '............',
    '############',
    '#..........#',
    '#.########.#',
    '#.#+#..#+#.#',
    '#.########.#',
    '#..........#',
    '#...####...#',
    '##.#....#.##',
    '############',
    '............',
    '............',
  ],
  flower: [
    '.....##.....',
    '....#++#....',
    '.##.#++#.##.',
    '#++#.##.#++#',
    '.##..**..##.',
    '...##..##...',
    '.....##.....',
    '.....#......',
    '.....#.##...',
    '.....###+#..',
    '.....#.##...',
    '.....#......',
  ],
  idcard: [
    '............',
    '############',
    '#++++++++++#',
    '#..........#',
    '#.###.####.#',
    '#.###......#',
    '#.###.###..#',
    '#..........#',
    '#.#.##.#.#.#',
    '############',
    '............',
    '............',
  ],
  // A monitor full of static, for errors and lost connections.
  nosignal: [
    '............',
    '############',
    '#.+..+.+.+.#',
    '#+.+...+...#',
    '#..+.+..+.+#',
    '#.+...+..+.#',
    '#+..+...+..#',
    '#..+..+.+..#',
    '############',
    '....#..#....',
    '..########..',
    '............',
  ],
  download: [
    '.....##.....',
    '.....##.....',
    '.....##.....',
    '.....##.....',
    '.##..##..##.',
    '..##.##.##..',
    '...######...',
    '....####....',
    '.....##.....',
    '#..........#',
    '#..........#',
    '############',
  ],
  // A handheld with an arrow into it, for what's saved on this device (saved.js).
  handheld: [
    '...######...',
    '..#++++++#..',
    '..#......#..',
    '..#..##..#..',
    '..#..##..#..',
    '..#..##..#..',
    '..#.####.#..',
    '..#..##..#..',
    '..#......#..',
    '..#++++++#..',
    '..#..**..#..',
    '...######...',
  ],
  // A wrench, for maintenance and system updates.
  wrench: [
    '........##.#',
    '.......##..#',
    '.......##.##',
    '......######',
    '.....####...',
    '....###.....',
    '...###......',
    '..###.......',
    '.###........',
    '###.........',
    '##..........',
    '............',
  ],
  eye: [
    '............',
    '............',
    '....####....',
    '..##....##..',
    '.#...##...#.',
    '#...#**#...#',
    '#...#**#...#',
    '.#...##...#.',
    '..##....##..',
    '....####....',
    '............',
    '............',
  ],
  // Games (games.js): the menu's gamepad, and a cartridge where a game has no box art.
  gamepad: [
    '............',
    '............',
    '..########..',
    '.#........#.',
    '#..#....*..#',
    '#.###..*.*.#',
    '#..#....*..#',
    '#....++....#',
    '#...#..#...#',
    '.###....###.',
    '............',
    '............',
  ],
  cartridge: [
    '..########..',
    '..#......##.',
    '..#.#####.#.',
    '..#.#+++#.#.',
    '..#.#+++#.#.',
    '..#.#####.#.',
    '..#.......#.',
    '..#.......#.',
    '..#.*.*.*.#.',
    '..#########.',
    '...#.#.#.#..',
    '............',
  ],
};

// One path per tone: each run of same-tone cells in a row becomes a rectangle.
const PX_TONES = { '#': 'px-1', '+': 'px-2', '*': 'px-3' };
const pxCache = {};
function pxPaths(name) {
  if (pxCache[name]) return pxCache[name];
  const d = { '#': '', '+': '', '*': '' };
  (PX[name] || []).forEach((row, y) => {
    for (let x = 0; x < row.length;) {
      const c = row[x];
      let n = 1;
      while (row[x + n] === c) n++;
      if (d[c] !== undefined) d[c] += `M${x} ${y}h${n}v1h-${n}z`;
      x += n;
    }
  });
  return (pxCache[name] = Object.entries(d).filter(([, p]) => p).map(([c, p]) => `<path class="${PX_TONES[c]}" d="${p}"/>`).join(''));
}

// Inline SVG for an icon. cls adds classes: px-lg (48px), px-xl (72px), px-live (animated).
const px = (name, cls = '') =>
  `<svg class="px ${cls}" viewBox="0 0 12 12" shape-rendering="crispEdges" aria-hidden="true" focusable="false">${pxPaths(name)}</svg>`;

// A barcode drawn from a string, so the same item always gets the same bars.
function barcode(seed, bars = 28) {
  let h = 2166136261;
  for (const ch of String(seed)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  let x = 0;
  let rects = '';
  for (let k = 0; k < bars; k++) {
    h = Math.imul(h ^ (h >>> 13), 0x5bd1e995);
    const w = 1 + ((h >>> 3) & 1) + ((h >>> 7) & 1 && k % 3 === 0 ? 1 : 0);
    if (k % 2 === 0) rects += `<rect x="${x}" width="${w}" height="10"/>`;
    x += w;
  }
  return `<svg class="barcode" viewBox="0 0 ${x} 10" preserveAspectRatio="none" shape-rendering="crispEdges" aria-hidden="true" focusable="false">${rects}</svg>`;
}

// Short archive code for an item, such as FLM-2024-7A3C.
function archiveCode(i) {
  let h = 0;
  for (const ch of String(i.Id)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const kind = { Movie: 'FLM', Series: 'SER', Episode: 'EPI', Person: 'PRS' }[i.Type] || 'ARC';
  return [kind, i.ProductionYear, h.toString(16).slice(-4).toUpperCase().padStart(4, '0')].filter(Boolean).join('-');
}

// Section heading with a pixel icon and a German sub-label, like the menu's.
const heading = (title, icon, de) => `
  <h2 class="title-large">${icon ? px(icon) : ''}<span>${esc(title)}</span>${de ? `<span class="de" lang="de" aria-hidden="true">${esc(de)}</span>` : ''}</h2>`;

// Fills the icons written into index.html as <span data-px="name">.
document.querySelectorAll('[data-px]').forEach(el => { el.innerHTML = px(el.dataset.px, el.dataset.pxClass || ''); });
