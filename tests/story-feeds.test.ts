import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import pg from 'pg';

process.env.DATABASE_URL = 'postgresql://nobody@127.0.0.1:1/none';

const { configureStoryFeeds, findFeedStory, parseByline, parseFeed, FEEDS, FEED_REFRESH_MS, FEED_RETRY_MS } = await import('../src/story-feeds.js');
const { pool, saveArticle } = await import('../src/database.js');

const NOW = Date.UTC(2026, 11, 27, 20);
const URL_1 = 'https://www.nytimes.com/2026/12/27/us/one.html';
const item = (url: string, title: string, creator = '') => `<item>\n<title>${title}</title>\n<link>${url}</link><dc:creator>${creator}</dc:creator></item>`;

describe('parseFeed', () => {
  test('reads each story, decoding text once and dropping tracking parameters', () => {
    const xml = `<channel><title>NYT</title><link>https://www.nytimes.com</link>
      ${item(`${URL_1}?partner=rss`, 'Q&amp;A: &#x2018;Hi&#8217; &amp;lt;b&gt;', 'Jane Doe, John Roe and Zoë Poe')}
      ${item('https://www.nytimes.com/2.html', '<![CDATA[Salt & Pepper]]>')}
      ${item('https://www.nytimes.com/3.html', '')}</channel>`;
    assert.deepStrictEqual(parseFeed(xml), [
      { url: URL_1, title: 'Q&A: ‘Hi’ &lt;b>', authors: ['Jane Doe', 'John Roe', 'Zoë Poe'] },
      { url: 'https://www.nytimes.com/2.html', title: 'Salt & Pepper', authors: [] },
    ]);
  });

  test('splits bylines like the nytdata job', () => {
    assert.deepStrictEqual(parseByline('By Ann Lee, Bo Sand, and Cy Old'), ['Ann Lee', 'Bo Sand', 'Cy Old']);
    assert.deepStrictEqual(parseByline('Alexandra Anderson'), ['Alexandra Anderson']);
    assert.deepStrictEqual(parseByline(''), []);
  });
});

describe('findFeedStory', () => {
  let requests = 0;
  let respond: () => Response;
  beforeEach(() => {
    requests = 0;
    respond = () => new Response(item(URL_1, 'One', 'Jane Doe'));
    configureStoryFeeds({ fetch: async (url) => { requests++; assert.match(url, /^https:\/\/rss\.nytimes\.com\//); return respond(); } });
  });

  test('reads the feeds once for posts that arrive together, and at most every 10 minutes', async () => {
    const [found, missing] = await Promise.all([findFeedStory(`${URL_1}?smid=x`, NOW), findFeedStory(URL_1.replace('one', 'fake'), NOW)]);
    assert.deepStrictEqual(found, { title: 'One', authors: ['Jane Doe'] });
    assert.strictEqual(missing, null);
    assert.strictEqual(requests, FEEDS.length);

    await findFeedStory(URL_1.replace('one', 'fake'), NOW + FEED_REFRESH_MS - 1);
    assert.strictEqual(requests, FEEDS.length);
    respond = () => new Response('');
    await findFeedStory(URL_1.replace('one', 'fake'), NOW + FEED_REFRESH_MS);
    assert.strictEqual(requests, FEEDS.length * 2);
    assert.ok(await findFeedStory(URL_1, NOW + FEED_REFRESH_MS), 'Remembered after it leaves the feeds');
  });

  test("doesn't read the feeds for old or undated stories", async () => {
    assert.strictEqual(await findFeedStory('https://www.nytimes.com/2021/05/01/style/zed.html', NOW), null);
    assert.strictEqual(await findFeedStory('https://www.nytimes.com/video/us/1/x.html', NOW), null);
    assert.strictEqual(requests, 0);
  });

  test('finds nothing, without failing, when the feeds are down, and retries after a minute', async () => {
    const warn = console.warn;
    console.warn = () => {};
    try {
      respond = () => new Response('', { status: 503 });
      assert.strictEqual(await findFeedStory(URL_1, NOW), null);
      respond = () => new Response(item(URL_1, 'One'));
      assert.strictEqual(await findFeedStory(URL_1, NOW + FEED_RETRY_MS - 1), null);
      assert.ok(await findFeedStory(URL_1, NOW + FEED_RETRY_MS));
    } finally {
      console.warn = warn;
    }
  });
});

// Runs only against a disposable database. Never point this at the shared nytdata database.
const testDatabaseUrl = process.env.TEST_DATABASE_URL;

describe('saveArticle (Postgres)', { skip: !testDatabaseUrl && 'TEST_DATABASE_URL is not set' }, () => {
  const schema = `nyt_save_test_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const originalQuery = pool.query;
  let testPool: pg.Pool;

  before(async () => {
    testPool = new pg.Pool({ connectionString: testDatabaseUrl, options: `-c search_path=${schema}` });
    await testPool.query(`CREATE SCHEMA ${schema}`);
    // As in production (Prisma's schema)
    await testPool.query(`
      CREATE TABLE "Article" (id SERIAL PRIMARY KEY, url TEXT NOT NULL UNIQUE, section TEXT NOT NULL, subsection TEXT, title TEXT,
        share_count INTEGER DEFAULT 0, date_created TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE "Author" (id SERIAL PRIMARY KEY, name TEXT NOT NULL UNIQUE, bsky_label BOOLEAN NOT NULL DEFAULT false);
      CREATE TABLE "_ArticleToAuthor" ("A" INTEGER NOT NULL REFERENCES "Article"(id), "B" INTEGER NOT NULL REFERENCES "Author"(id), PRIMARY KEY ("A", "B"));
      INSERT INTO "Author" (name) VALUES ('Jane Doe');`);
    pool.query = testPool.query.bind(testPool) as any;
  });

  after(async () => {
    pool.query = originalQuery;
    await testPool.query(`DROP SCHEMA ${schema} CASCADE`);
    await testPool.end();
  });

  const saved = async () => (await testPool.query(`
    SELECT a.url, a.section, a.subsection, a.title, array_remove(array_agg(u.name ORDER BY u.name), NULL) AS authors
    FROM "Article" a LEFT JOIN "_ArticleToAuthor" j ON j."A" = a.id LEFT JOIN "Author" u ON u.id = j."B" GROUP BY a.id ORDER BY a.id`)).rows;

  test('saves a story once with new and existing authors, even when posts arrive together', async () => {
    const story = { url: `${URL_1}?smid=x`, section: 'us', subsection: null, title: 'One', authors: ['New Name', 'Jane Doe', 'Jane Doe'] };
    const ids = await Promise.all([1, 2, 3, 4].map(() => saveArticle(story)));
    assert.ok(ids[0]);
    assert.strictEqual(new Set(ids).size, 1);
    assert.deepStrictEqual(await saved(), [{ url: URL_1, section: 'us', subsection: null, title: 'One', authors: ['Jane Doe', 'New Name'] }]);

    // A story that's already there keeps its details
    assert.strictEqual(await saveArticle({ ...story, section: 'world', title: 'Other' }), ids[0]);
    assert.strictEqual((await saved())[0].title, 'One');
    assert.strictEqual((await saved())[0].section, 'us');
    // No authors is fine too
    assert.ok(await saveArticle({ ...story, url: URL_1.replace('one', 'two'), authors: [] }));
  });

  test('returns null instead of failing the post when it cannot save', async (t) => {
    t.mock.method(console, 'error', () => {});
    assert.strictEqual(await saveArticle({ url: 'https://www.nytimes.com/x', section: null as any, subsection: null, title: 'X', authors: ['Unsaved'] }), null);
    assert.strictEqual((await testPool.query(`SELECT 1 FROM "Author" WHERE name = 'Unsaved'`)).rows.length, 0, 'Nothing is half saved');
  });
});
