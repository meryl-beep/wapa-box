// Unit tests for the connection monitor's logic in web/js/link.js. Run with: node --test tests/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { linkLevel, linkTrace, LINK_BEATS } = require('../web/js/link.js');

const NOW = 1e12;
const ok = ms => ({ ms, at: NOW });
const lost = { ms: null, at: NOW };
const stutter = { stutter: true, at: NOW };

test('level follows the typical answer time', () => {
  assert.equal(linkLevel([], NOW).level, 'ok');
  assert.equal(linkLevel([ok(20), ok(40), ok(30)], NOW).level, 'ok');
  assert.equal(linkLevel([ok(300), ok(400), ok(350)], NOW).level, 'slow');
  assert.equal(linkLevel([ok(900), ok(800), ok(1200)], NOW).level, 'weak');
  assert.equal(linkLevel([ok(20), ok(30), ok(2000), ok(25)], NOW).level, 'ok', 'one slow answer is not a slow connection');
  assert.equal(linkLevel([ok(20), ok(40), ok(30)], NOW).ms, 30);
});

test('unanswered requests', () => {
  assert.equal(linkLevel([ok(20), lost, ok(20)], NOW).level, 'slow');
  assert.equal(linkLevel([ok(20), lost, ok(20), lost, ok(20)], NOW).level, 'weak');
  assert.equal(linkLevel([ok(20), lost, lost], NOW).level, 'lost');
  assert.equal(linkLevel([lost, lost, ok(20)], NOW).level, 'weak', 'an answer ends lost');
  assert.equal(linkLevel([lost, lost, lost, lost, lost, lost, ok(20), ok(20), ok(20), ok(20), ok(20), ok(20)], NOW).level, 'ok', 'old losses age out');
});

test('stutters count for a minute', () => {
  assert.equal(linkLevel([ok(20), stutter], NOW).level, 'slow');
  assert.equal(linkLevel([ok(20), stutter, stutter, stutter], NOW).level, 'weak');
  assert.equal(linkLevel([ok(20), { stutter: true, at: NOW - 61e3 }], NOW).level, 'ok');
  assert.equal(linkLevel([ok(20), ok(20), stutter], NOW).last, 20, 'a stutter is not an answer');
});

test('the trace stays in its box and shows what happened', () => {
  const pts = s => linkTrace(s).split(' ').map(p => p.split(',').map(Number));
  assert.deepEqual(pts([]), [[0, 12], [100, 12]], 'flat before anything is known');
  for (const s of [[ok(5)], [ok(5000)], [stutter], Array(20).fill(ok(100)), [ok(1), lost, stutter, ok(999)]]) {
    const p = pts(s);
    assert.ok(p.every(([x, y]) => x >= 0 && x <= 100 && y >= 2 && y <= 19), JSON.stringify(p));
    assert.ok(p.every(([x], n) => n === 0 || x >= p[n - 1][0]), 'left to right');
  }
  const height = s => 12 - Math.min(...pts(s).map(([, y]) => y));
  assert.ok(height([ok(800)]) > height([ok(20)]), 'slower answers draw taller');
  assert.equal(height([lost]), 0, 'no answer draws flat');
  assert.equal(pts(Array(20).fill(ok(100))).length, 2 + LINK_BEATS * 5, 'only the last beats');
});
