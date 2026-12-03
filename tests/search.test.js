// Unit tests for the search engine in web/js/search.js. Run with: node --test tests/*.test.js
// The app is plain browser scripts, so they are loaded into one VM context in page order.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ctx = vm.createContext({ console, URLSearchParams, crypto: globalThis.crypto });
for (const file of ['core.js', 'search.js']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'web', 'js', file), 'utf8'), ctx, { filename: file });
}
const { fold, editDistance, scoreTitle, highlight, parseQuery, matchesFilters, toggleToken } =
  vm.runInContext('({ fold, editDistance, scoreTitle, highlight, parseQuery, matchesFilters, toggleToken })', ctx);

// Ranks titles for a query the way the results page does: matches only, best first.
const rank = (query, titles) => titles
  .map(t => [t, scoreTitle(query, t)])
  .filter(([, s]) => s > 0)
  .sort((a, b) => b[1] - a[1])
  .map(([t]) => t);

test('fold strips accents, case, and punctuation', () => {
  assert.equal(fold('Amélie (2001)!'), 'amelie 2001');
  assert.equal(fold("Don't Look Up"), 'dont look up');
  assert.equal(fold('Fast & Furious'), 'fast and furious');
  assert.equal(fold('WALL·E'), 'wall e');
});

test('editDistance counts a swap as one edit and stops early', () => {
  assert.equal(editDistance('teh', 'the', 2), 1);
  assert.equal(editDistance('kitten', 'sitting', 3), 3);
  assert.equal(editDistance('abc', 'xyz12345', 2), 3);
});

test('exact beats prefix beats inner words beats typos', () => {
  const exact = scoreTitle('alien', 'Alien');
  const prefix = scoreTitle('alien', 'Aliens');
  const inner = scoreTitle('alien', 'Romulus Alien');
  const typo = scoreTitle('alein', 'Alien');
  assert.ok(exact > prefix && prefix > inner && inner > typo && typo > 0, [exact, prefix, inner, typo].join(' > '));
});

test('a leading article does not get in the way', () => {
  assert.equal(scoreTitle('matrix', 'The Matrix'), 1000);
  assert.ok(scoreTitle('godfather part', 'The Godfather Part II') >= 900);
});

test('misspellings still match', () => {
  assert.ok(scoreTitle('intersteller', 'Interstellar') > 0);
  assert.ok(scoreTitle('matrx', 'The Matrix') > 0);
  assert.ok(scoreTitle('shawshank redemtion', 'The Shawshank Redemption') > 0);
  assert.ok(scoreTitle('inter steller', 'Interstellar') > 0);
});

test('a half-typed last word matches, typos included', () => {
  assert.ok(scoreTitle('blade run', 'Blade Runner 2049') >= 900);
  assert.ok(scoreTitle('shawshnk red', 'The Shawshank Redemption') > 0);
});

test('acronyms and joined words match', () => {
  assert.ok(scoreTitle('lotr', 'The Lord of the Rings') >= 700);
  assert.ok(scoreTitle('spiderman', 'Spider-Man') > 0);
  assert.ok(scoreTitle('spider man', 'Spiderman') > 0);
});

test('words may come in any order, and stop words are optional', () => {
  assert.ok(scoreTitle('lord rings', 'The Lord of the Rings') > 0);
  assert.ok(scoreTitle('rings lord', 'The Lord of the Rings') > 0);
  assert.ok(scoreTitle('lord rings', 'The Lord of the Rings') > scoreTitle('rings lord', 'The Lord of the Rings'));
});

test('unrelated titles do not match', () => {
  assert.equal(scoreTitle('alien', 'Aladdin'), 0);
  assert.equal(scoreTitle('heat', 'Hereditary'), 0);
  assert.equal(scoreTitle('2019', '2018'), 0);
  assert.equal(scoreTitle('up', 'Pulp Fiction'), 0);
  assert.equal(scoreTitle('toy story 2', 'Toy Story 3'), 0);
});

test('ranking puts title starts first', () => {
  assert.deepEqual(
    rank('star', ['Mustard', 'Lone Star', 'Starship Troopers', 'A Star Is Born', 'Star Wars', 'Blade Runner']),
    ['Star Wars', 'A Star Is Born', 'Starship Troopers', 'Lone Star', 'Mustard'],
  );
});

test('highlight marks matched words and escapes HTML', () => {
  assert.equal(highlight('The Matrix', 'matrx'), 'The <mark>Matrix</mark>');
  assert.equal(highlight('Blade Runner', 'blade run'), '<mark>Blade</mark> <mark>Run</mark>ner');
  assert.equal(highlight('Tom & Jerry <3', 'jerry'), 'Tom &amp; <mark>Jerry</mark> &lt;3');
  assert.equal(highlight('The Lord of the Rings', 'lotr'), 'The <mark>L</mark>ord <mark>o</mark>f <mark>t</mark>he <mark>R</mark>ings');
});

test('parseQuery reads filters and keeps the rest as text', () => {
  const q = parseQuery('alien year:1979-1986 genre:"science fiction" type:movie is:unwatched rating:7.5');
  assert.equal(q.text, 'alien');
  assert.deepEqual([...q.years], [1979, 1986]);
  assert.deepEqual(JSON.parse(JSON.stringify(q.genres)), [['science fiction']]);
  assert.deepEqual([...q.types], ['Movie']);
  assert.deepEqual([...q.flags], ['unwatched']);
  assert.equal(q.minRating, 7.5);
  assert.equal(q.unknown.length, 0);
});

test('year filters accept ranges, decades, and bounds', () => {
  const years = v => [...parseQuery(`year:${v}`).years];
  assert.deepEqual(years('1999'), [1999, 1999]);
  assert.deepEqual(years('1990s'), [1990, 1999]);
  assert.deepEqual(years('80s'), [1980, 1989]);
  assert.deepEqual(years('10s'), [2010, 2019]);
  assert.deepEqual(years('>2010'), [2010, 9999]);
  assert.deepEqual(years('2010-'), [2010, 9999]);
  assert.deepEqual(years('-1970'), [0, 1970]);
});

test('bad filters are reported, and colons in titles are just text', () => {
  const q = parseQuery('type:podcast year:soon Mission: Impossible');
  assert.deepEqual([...q.unknown], ['type:podcast', 'year:soon']);
  assert.equal(q.text, 'Mission: Impossible');
});

test('matchesFilters applies every filter', () => {
  const item = { Type: 'Movie', ProductionYear: 1982, CommunityRating: 8.1, Genres: ['Science Fiction', 'Thriller'], UserData: { Played: false, IsFavorite: true } };
  const ok = s => matchesFilters(item, parseQuery(s));
  assert.ok(ok('year:80s genre:science type:movie is:unwatched is:fav rating:8'));
  assert.ok(ok('genre:horror,thriller'));
  assert.ok(!ok('genre:horror'));
  assert.ok(!ok('year:1990s'));
  assert.ok(!ok('rating:9'));
  assert.ok(!ok('type:show'));
  assert.ok(!ok('is:watched'));
});

test('toggleToken swaps the type filter and toggles flags', () => {
  assert.equal(toggleToken('alien', 'type', 'movie'), 'alien type:movie');
  assert.equal(toggleToken('alien type:movie', 'type', 'show'), 'alien type:show');
  assert.equal(toggleToken('alien t:show', 'type', ''), 'alien');
  assert.equal(toggleToken('alien', 'is', 'unwatched'), 'alien is:unwatched');
  assert.equal(toggleToken('alien is:unplayed', 'is', 'unwatched'), 'alien');
  assert.equal(toggleToken('genre:"science fiction" x', 'is', 'fav'), 'genre:"science fiction" x is:fav');
});
