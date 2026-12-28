import { getDistinctCategories, slugify } from './database.js';

export interface UrlSections {
  section: string;
  subsection: string | null;
}

/** Folders the URL names differently from the section we label. */
const RENAMED: Record<string, UrlSections> = {
  bookreview: { section: 'books', subsection: null },
  // Undated election pages: /interactive/2020/elections/...
  elections: { section: 'us', subsection: 'elections' },
};

const DATED = /^\/(.*?)\/?\d{4}\/\d{2}\/\d{2}\/(.+)$/;

/**
 * The section and subsection named in a nytimes.com URL, or null when it names none:
 *
 *   /2026/11/18/us/politics/story.html             us, politics (also after /interactive, /es, ...)
 *   /live/2026/11/17/technology/event[/post]       technology (the next folder is the event)
 *   /video/us/politics/100000011226304/story.html  us, politics
 *   /interactive/2026/arts/television/story.html   arts, television
 *
 * These are only the URL's folder names. Anyone can post a made-up URL, so check them against
 * the known categories (see sectionsFromUrl) before labeling with them.
 */
export function parseUrlSections(url: string): UrlSections | null {
  let path: string;
  try {
    const { hostname, pathname } = new URL(url);
    if (hostname !== 'www.nytimes.com' && hostname !== 'nytimes.com') return null;
    path = pathname;
  } catch {
    return null;
  }

  const dated = DATED.exec(path);
  const prefix = dated ? dated[1] : path.split('/')[1];
  // The Athletic's URLs have no section: the date is followed by the story's name
  if (prefix.split('/')[0] === 'athletic') return null;

  // The folders after the date (or prefix); the last part is the story's name, never a section
  let folders: string[];
  if (dated) {
    folders = dated[2].split('/').filter(Boolean).slice(0, -1);
    if (prefix === 'live') folders = folders.slice(0, 1);
  } else {
    const undated = /^\/(?:video|interactive\/\d{4})\/(.+)$/.exec(path);
    if (!undated) return null;
    folders = undated[1].split('/').filter(Boolean).slice(0, -1).filter((folder) => !/^\d+$/.test(folder));
  }

  const [section, subsection] = folders.map(slugify);
  if (!section) return null;
  return Object.hasOwn(RENAMED, section) ? RENAMED[section] : { section, subsection: subsection || null };
}

/** How long the known categories are reused before they're read from the database again. */
export const CATEGORIES_CACHE_MS = 60 * 60 * 1000;

let known: { sections: Set<string>; subsections: Set<string>; at: number } | null = null;

/**
 * The sections and subsections that have label definitions: publish-definitions defines those
 * in the database. If the database can't be read, the last known ones stay in use.
 */
async function knownCategories(now: number) {
  if (known && now - known.at < CATEGORIES_CACHE_MS) return known;
  const { sections, subsections } = await getDistinctCategories();
  // Empty means the query failed (it logs why); try again next time
  if (sections.length > 0) {
    known = { sections: new Set(sections.map(slugify)), subsections: new Set(subsections.map(slugify)), at: now };
  }
  return known;
}

/** Forgets the known categories. For tests. */
export function resetKnownCategories(): void {
  known = null;
}

/**
 * The section and subsection to label a story with when it isn't in the database, from its
 * URL. Only categories with a label definition are used: null for an unknown section, and no
 * subsection for an unknown subsection.
 */
export async function sectionsFromUrl(url: string, now = Date.now()): Promise<UrlSections | null> {
  const parsed = parseUrlSections(url);
  if (!parsed) return null;
  const categories = await knownCategories(now);
  if (!categories?.sections.has(parsed.section)) return null;
  const subsection = parsed.subsection && categories.subsections.has(parsed.subsection) ? parsed.subsection : null;
  return { section: parsed.section, subsection };
}
