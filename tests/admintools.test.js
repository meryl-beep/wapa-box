// Unit tests for the helpers in web/js/admintools.js (the server tools page).
// Run with: node --test tests/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { pkgNameOk, pkgTerm, toolsGate, jobLine, jobBusy } = require('../web/js/admintools.js');

test('package names: Arch names only', () => {
  for (const ok of ['nginx', 'htop', 'lib32-mesa', 'python-requests', 'gtk+', 'r8168-dkms', '0ad', 'xorg-server@x', 'a.b_c']) {
    assert.equal(pkgNameOk(ok), true, ok);
  }
  for (const bad of ['', '-rf', '.hidden', 'Nginx', 'nginx foo', 'nginx;rm', '$(id)', '`id`', 'a/b', '../x', 'x\ny', 'a'.repeat(101), null, 3]) {
    assert.equal(pkgNameOk(bad), false, String(bad));
  }
});

test('searches: one word of plain characters, never an option', () => {
  assert.equal(pkgTerm('  htop '), 'htop');
  assert.equal(pkgTerm('Media-Player'), 'Media-Player');
  for (const bad of ['', '-Syu', '--help', 'two words', 'a;b', 'x|y', '"q"', 'a'.repeat(65), null]) {
    assert.equal(pkgTerm(bad), '', String(bad));
  }
});

test('the page says why it is closed: home, admin, two-factor', () => {
  assert.equal(toolsGate(200, null), null);
  assert.match(toolsGate(404, null).title, /home/);
  assert.match(toolsGate(0, null).title, /answering/);
  assert.match(toolsGate(403, { admin: false, enabled: true }).title, /for admins/);
  const twofa = toolsGate(403, { admin: true, enabled: false });
  assert.match(twofa.title, /two-factor/);
  assert.equal(twofa.link, true, 'links to Settings, Sign-in security');
  assert.equal(toolsGate(401, null).link, true);
});

test('the job line', () => {
  assert.match(jobLine(null).text, /Nothing/);
  assert.match(jobLine({ state: 'none' }).text, /Nothing/);
  assert.equal(jobLine({ state: 'queued', action: 'install', target: 'htop' }).text, 'Installing htop: starting…');
  assert.equal(jobLine({ state: 'running', action: 'clean', by: 'boss' }).text, 'Cleaning the package cache (by boss)…');
  const failed = jobLine({ state: 'failed', action: 'remove', target: 'x', detail: 'pacman stopped', by: 'boss', finished: '2026-01-01T00:00:00Z' });
  assert.equal(failed.tone, 'bad');
  assert.match(failed.text, /^pacman stopped · boss/);
  assert.equal(jobBusy({ state: 'running' }), true);
  assert.equal(jobBusy({ state: 'queued' }), true);
  assert.equal(jobBusy({ state: 'done' }), false);
});
