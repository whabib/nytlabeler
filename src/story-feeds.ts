import { normalizeNytUrl } from './database.js';

/**
 * Headlines and authors for stories that aren't in the database, from the NYT's RSS feeds.
 *
 * A post's own link card isn't used: whoever wrote the post controls it, and a made-up story
 * could end up in the hourly top stories. A story is only trusted once the NYT lists it.
 */
export interface FeedStory {
  title: string;
  authors: string[];
}

const FEED_BASE = 'https://rss.nytimes.com/services/xml/rss/nyt/';
export const FEEDS = [
  'HomePage', 'MostShared', 'US', 'Politics', 'NYRegion', 'World', 'Europe', 'MiddleEast', 'Business', 'Economy',
  'YourMoney', 'Technology', 'Science', 'Climate', 'Weather', 'Health', 'Well', 'Opinion', 'Upshot', 'Arts', 'Books',
  'Movies', 'Television', 'Theater', 'Magazine', 'tmagazine', 'Style', 'FashionandStyle', 'DiningandWine', 'Travel',
  'RealEstate', 'Obituaries',
];

/** The feeds are read at most this often, and only when a recent story is missing. */
export const FEED_REFRESH_MS = 10 * 60 * 1000;
/** Sooner when no feed could be read. */
export const FEED_RETRY_MS = 60 * 1000;
const REQUEST_TIMEOUT_MS = 5_000;
/** Feeds list each story for about a day; older ones aren't worth reading them for. */
const RECENT_MS = 7 * 24 * 60 * 60 * 1000;
/** Stories are remembered after they leave the feeds, up to this many. */
const STORY_LIMIT = 20_000;

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

let fetchImpl: Fetch = (url, init) => fetch(url, init);
const stories = new Map<string, FeedStory>();
let nextRefreshAt = 0;
let refreshing: Promise<void> | null = null;

/** Replaces fetch and forgets the stories. For tests. */
export function configureStoryFeeds(options: { fetch: Fetch }): void {
  fetchImpl = options.fetch;
  stories.clear();
  nextRefreshAt = 0;
  refreshing = null;
}

/** The feeds' headline and authors for a story, or null when the feeds don't list it. */
export async function findFeedStory(url: string, now = Date.now()): Promise<FeedStory | null> {
  const key = normalizeNytUrl(url);
  const story = stories.get(key);
  if (story) return story;
  if (!isRecent(key, now)) return null;
  // Posts that arrive during a refresh wait for it
  if (!refreshing && now >= nextRefreshAt) refreshing = refresh(now).finally(() => { refreshing = null; });
  await refreshing;
  return stories.get(key) ?? null;
}

function isRecent(url: string, now: number): boolean {
  const date = /\/(\d{4})\/(\d{2})\/(\d{2})\//.exec(url);
  if (!date) return false;
  const published = Date.UTC(Number(date[1]), Number(date[2]) - 1, Number(date[3]));
  return Math.abs(now - published) <= RECENT_MS;
}

async function refresh(now: number): Promise<void> {
  const results = await Promise.allSettled(FEEDS.map(async (feed) => {
    const response = await fetchImpl(`${FEED_BASE}${feed}.xml`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${response.status}`);
    }
    return parseFeed(await response.text());
  }));

  let read = 0;
  for (const result of results) {
    if (result.status !== 'fulfilled') continue;
    read++;
    for (const { url, ...story } of result.value) {
      stories.delete(url); // Re-added as the newest
      stories.set(url, story);
    }
  }
  while (stories.size > STORY_LIMIT) stories.delete(stories.keys().next().value!);
  nextRefreshAt = now + (read > 0 ? FEED_REFRESH_MS : FEED_RETRY_MS);
  if (read < FEEDS.length) console.warn('⚠️ [FEEDS] Read %d of %d NYT feeds.', read, FEEDS.length);
}

/** The stories in an RSS feed that have a link and a headline. */
export function parseFeed(xml: string): (FeedStory & { url: string })[] {
  const found = [];
  for (const [, item] of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const url = element(item, 'link');
    const title = element(item, 'title');
    if (url && title) found.push({ url: normalizeNytUrl(url), title, authors: parseByline(element(item, 'dc:creator')) });
  }
  return found;
}

/** Splits "A, B and C" the way the nytdata job does, so names match the authors it saved. */
export function parseByline(byline: string): string[] {
  const names = byline.replace(/^By\s+/i, '').split(/(?:,| and )+/i).map((name) => name.trim()).filter(Boolean);
  return [...new Set(names)];
}

function element(xml: string, name: string): string {
  const text = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml)?.[1] ?? '';
  const cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(text);
  return (cdata ? cdata[1] : decodeEntities(text)).replace(/\s+/g, ' ').trim();
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Decodes XML's five named entities and numeric ones, in one pass ("&amp;lt;" is "&lt;"). */
function decodeEntities(text: string): string {
  return text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(amp|lt|gt|quot|apos));/gi, (whole, hex, decimal, named) => {
    if (named) return ENTITIES[named.toLowerCase()];
    const code = hex ? parseInt(hex, 16) : Number(decimal);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}
