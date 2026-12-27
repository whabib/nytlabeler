import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert';

process.env.DATABASE_URL = 'postgresql://nobody@127.0.0.1:1/none';

const { parseUrlSections, sectionsFromUrl, resetKnownCategories, CATEGORIES_CACHE_MS } = await import('../src/url-sections.js');
const { pool } = await import('../src/database.js');

const parse = (path: string) => {
  const result = parseUrlSections(`https://www.nytimes.com${path}`);
  return result && [result.section, result.subsection];
};

describe('parseUrlSections', () => {
  test('reads the section and subsection after the date', () => {
    assert.deepStrictEqual(parse('/2026/11/18/us/politics/senate-vote.html'), ['us', 'politics']);
    assert.deepStrictEqual(parse('/2026/11/18/opinion/tariffs.html?smid=bs-share#x'), ['opinion', null]);
    assert.deepStrictEqual(parse('/2026/12/27/us/politics/air-force-iran-war-china'), ['us', 'politics']);
    assert.deepStrictEqual(parse('/interactive/2026/11/05/world/africa/quake.html'), ['world', 'africa']);
    assert.deepStrictEqual(parse('/shared/v2/interactive/2026/12/17/opinion/list-of-lists/marche.html'), ['opinion', 'list-of-lists']);
    assert.deepStrictEqual(parse('/es/2026/12/27/espanol/cultura/harry-potter.html'), ['espanol', 'cultura']);
  });

  test("never takes a live blog's event for a subsection", () => {
    assert.deepStrictEqual(parse('/live/2026/11/17/technology/nvidia-earnings/heres-the-latest'), ['technology', null]);
    assert.deepStrictEqual(parse('/live/2026/10/25/world/brazil-election'), ['world', null]);
  });

  test('reads undated videos and interactives', () => {
    assert.deepStrictEqual(parse('/video/us/politics/100000011226304/trump-arch.html'), ['us', 'politics']);
    assert.deepStrictEqual(parse('/video/books/100000011284002/recommendations.html'), ['books', null]);
    assert.deepStrictEqual(parse('/interactive/2026/arts/television/best-tv-shows.html'), ['arts', 'television']);
  });

  test('renames the folders that differ from the section we label', () => {
    assert.deepStrictEqual(parse('/quiz/2026/10/05/bookreview/adaptations.html'), ['books', null]);
    assert.deepStrictEqual(parse('/interactive/2020/elections/voter-trends-wyoming.html'), ['us', 'elections']);
    assert.deepStrictEqual(parse('/interactive/2026/us/elections/midterms.html'), ['us', 'elections']);
  });

  test('finds nothing in URLs without a section', () => {
    for (const path of [
      '/', '/2026/12/27/u...', '/2026/12/27/us', '/2026/10/17/france-protests-mayor.html', '/article/best-ice-cream-nyc.html',
      '/athletic/7889245/2026/12/27/tottenham-last-penalty/', '/athletic/7889245/2026/12/27/world/story/',
      '/wirecutter/reviews/tin-can-review/', '/crosswords/game/mini', '/games/wordle/index.html', '/video/nBHLgUesyCGk',
      '/interactive/nfl-playoff-picture-simulator-2026/team-forecast-projections/',
    ]) assert.strictEqual(parse(path), null, path);
    for (const url of ['https://www.cooking.nytimes.com/2026/12/27/us/x.html', 'https://example.com/2026/12/27/us/x.html', 'not a url']) {
      assert.strictEqual(parseUrlSections(url), null, url);
    }
    // A folder named like a built-in object property is just a folder
    assert.deepStrictEqual(parse('/2026/12/27/constructor/x.html'), ['constructor', null]);
  });
});

describe('sectionsFromUrl', () => {
  beforeEach(() => resetKnownCategories());

  function mockCategories(t: any, state: { fail: boolean; queries: number }) {
    t.mock.method(console, 'error', () => {});
    t.mock.method(pool, 'query', async (sql: string) => {
      state.queries++;
      if (state.fail) throw new Error('database down');
      if (sql.includes('DISTINCT section')) return { rows: [{ section: 'us' }, { section: 'arts' }] };
      return { rows: [{ subsection: 'politics' }] };
    });
  }

  test('uses only sections and subsections that have label definitions', async (t) => {
    mockCategories(t, { fail: false, queries: 0 });
    assert.deepStrictEqual(await sectionsFromUrl('https://www.nytimes.com/2026/12/27/us/politics/x.html'), { section: 'us', subsection: 'politics' });
    assert.deepStrictEqual(await sectionsFromUrl('https://www.nytimes.com/2026/12/27/arts/made-up/x.html'), { section: 'arts', subsection: null });
    assert.strictEqual(await sectionsFromUrl('https://www.nytimes.com/1977/10/09/archives/x.html'), null);
  });

  test('keeps the known categories for an hour, and through a database failure', async (t) => {
    const state = { fail: true, queries: 0 };
    mockCategories(t, state);
    const url = 'https://www.nytimes.com/2026/12/27/us/politics/x.html';
    assert.strictEqual(await sectionsFromUrl(url, 0), null, 'Nothing is known yet');
    state.fail = false;
    assert.ok(await sectionsFromUrl(url, 1), 'A failure is retried, not cached');
    const queries = state.queries;
    assert.ok(await sectionsFromUrl(url, CATEGORIES_CACHE_MS));
    assert.strictEqual(state.queries, queries, 'Reused within the hour');
    state.fail = true;
    assert.ok(await sectionsFromUrl(url, 1 + CATEGORIES_CACHE_MS));
    assert.ok(state.queries > queries, 'Read again after an hour');
  });
});
