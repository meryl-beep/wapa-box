// Unit tests for the player controls' helpers in web/js/hud.js. Run with: node --test tests/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ctx = vm.createContext({ console });
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'web', 'js', 'hud.js'), 'utf8'), ctx, { filename: 'hud.js' });
const h = vm.runInContext('({ hudTime, hudMarks, chapterAt, trickplayPick, trickplayTile, PLAYER_ACCENTS })', ctx);
const plain = x => JSON.parse(JSON.stringify(x));
const T = s => s * 1e7;   // seconds to Jellyfin ticks

test('times read as m:ss under an hour and h:mm:ss from there', () => {
  assert.equal(h.hudTime(0), '0:00');
  assert.equal(h.hudTime(9.9), '0:09');
  assert.equal(h.hudTime(724), '12:04');
  assert.equal(h.hudTime(3723), '1:02:03');
  assert.equal(h.hudTime(-5), '0:00');
  assert.equal(h.hudTime(NaN), '0:00');
  assert.equal(h.hudTime(Infinity), '0:00');
});

test('the timeline marks each chapter after the first, and shades skippable parts', () => {
  const chapters = [{ StartPositionTicks: 0 }, { StartPositionTicks: T(300) }, { StartPositionTicks: T(900) }, { StartPositionTicks: T(1300) }];
  const segments = [{ type: 'Intro', start: 60, end: 150 }, { type: 'Outro', start: 1100, end: 1100 }];
  assert.deepEqual(plain(h.hudMarks(1200, chapters, segments)), {
    ticks: [25, 75],   // 0 is the start, and 1300 s is past the end
    ranges: [{ type: 'Intro', left: 5, width: 7.5 }],   // an empty segment draws nothing
  });
  assert.deepEqual(plain(h.hudMarks(0, chapters, segments)), { ticks: [], ranges: [] }, 'nothing before the length is known');
  assert.deepEqual(plain(h.hudMarks(NaN)), { ticks: [], ranges: [] });
});

test('the chapter playing at a time', () => {
  const chapters = [{ Name: 'Opening', StartPositionTicks: 0 }, { StartPositionTicks: T(300) }];
  assert.deepEqual(plain(h.chapterAt(chapters, 10)), { index: 0, name: 'Opening' });
  assert.deepEqual(plain(h.chapterAt(chapters, 300)), { index: 1, name: 'Chapter 2' }, 'unnamed chapters are numbered');
  assert.deepEqual(plain(h.chapterAt([{ Name: 'Late', StartPositionTicks: T(5) }], 1)), { index: 0, name: 'Late' }, 'before the first chapter starts');
  assert.equal(h.chapterAt([], 10), null);
});

test('picture previews: the size nearest 320 wide, for the version playing', () => {
  const info = w => ({ Width: w, Height: Math.round(w * 9 / 16), TileWidth: 10, TileHeight: 10, ThumbnailCount: 250, Interval: 10000 });
  const trickplay = { src1: { 160: info(160), 320: info(320), 640: info(640) }, src2: {} };
  assert.equal(h.trickplayPick(trickplay, 'src1').Width, 320);
  assert.equal(h.trickplayPick(trickplay, 'src1', 600).Width, 640);
  assert.equal(h.trickplayPick(trickplay, 'src2'), null, 'none made for this version');
  assert.equal(h.trickplayPick(trickplay, 'other'), null);
  assert.equal(h.trickplayPick(undefined, 'src1'), null);
  assert.equal(h.trickplayPick({ s: { 320: { Width: 320 } } }, 's'), null, 'an incomplete description is ignored');
});

test('picture previews: which sheet, and where in it', () => {
  // Ten-second pictures, 10 × 10 to a sheet, 320 × 180 each, 250 of them.
  const info = { Width: 320, Height: 180, TileWidth: 10, TileHeight: 10, ThumbnailCount: 250, Interval: 10000 };
  assert.deepEqual(plain(h.trickplayTile(info, 0)), { sheet: 0, x: 0, y: 0, w: 320, h: 180, cols: 10, rows: 10 });
  assert.deepEqual(plain(h.trickplayTile(info, 125)), { sheet: 0, x: 640, y: 180, w: 320, h: 180, cols: 10, rows: 10 }, 'picture 12: row 1, column 2');
  assert.equal(h.trickplayTile(info, 1005).sheet, 1, 'picture 100 starts the second sheet');
  assert.deepEqual(plain(h.trickplayTile(info, 99999)), { sheet: 2, x: 2880, y: 720, w: 320, h: 180, cols: 10, rows: 10 }, 'past the end: the last picture');
  assert.equal(h.trickplayTile(info, -3).sheet, 0);
  assert.equal(h.trickplayTile({ ...info, ThumbnailCount: 0 }, 2000).sheet, 2, 'no count given: no limit');
});

test('the accent choices', () => {
  assert.deepEqual(plain(h.PLAYER_ACCENTS).map(a => a[0]), ['theme', 'gold', 'pink']);
});
