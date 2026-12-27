import pg from 'pg';
import { DATABASE_URL, ENV } from './config.js';

const { Pool } = pg;

// Connection Pool
export const pool = new Pool({
  connectionString: DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

pool.on('error', (err) => {
  console.error('Unexpected error on idle database client', err);
});

export interface ArticleMatch {
  id: number;
  url: string;
  section: string;
  subsection: string | null;
  title: string | null;
  authors: string[];
}

/**
 * Normalizes/sanitizes a URL to match the format stored in the database.
 * E.g., strips off tracking parameters (smid, referringSource, etc.)
 */
export function normalizeNytUrl(urlStr: string): string {
  try {
    const url = new URL(urlStr);
    // Force https and www
    url.protocol = 'https:';
    if (!url.hostname.startsWith('www.')) {
      url.hostname = 'www.' + url.hostname;
    }
    // Remove query params which are usually tracking
    url.search = '';
    url.hash = '';
    return url.toString().trim();
  } catch {
    return urlStr.trim();
  }
}

/**
 * Looks up an article in the PostgreSQL DB by its normalized URL, joining its Author(s).
 */
export async function lookupArticle(url: string): Promise<ArticleMatch | null> {
  const normalized = normalizeNytUrl(url);
  const sql = `
    SELECT 
      a.id, 
      a.url, 
      a.section, 
      a.subsection, 
      a.title,
      auth.name AS author_name
    FROM "Article" a
    LEFT JOIN "_ArticleToAuthor" j ON a.id = j."A"
    LEFT JOIN "Author" auth ON j."B" = auth.id
    WHERE a.url = $1
  `;
  
  try {
    const res = await pool.query(sql, [normalized]);
    if (res.rows.length === 0) {
      return null;
    }
    
    // Group authors if there are multiple rows due to the join
    const firstRow = res.rows[0];
    const authors: string[] = res.rows
      .map((row) => row.author_name)
      .filter((name): name is string => typeof name === 'string' && name.trim() !== '');

    return {
      id: firstRow.id,
      url: firstRow.url,
      section: firstRow.section,
      subsection: firstRow.subsection || null,
      title: firstRow.title || null,
      authors: Array.from(new Set(authors)), // Deduplicate
    };
  } catch (error) {
    // Pass the URL as an argument, not in the format string (it comes from a post)
    console.error('Database error during URL lookup [%s]:', normalized, error);
    return null;
  }
}

/**
 * Saves a story that isn't in the database, with its authors, and returns its id (null if
 * that fails). The nytdata job updates stories by URL, so if it finds this one later it fills
 * in its own details. One statement, so a story is never saved without its authors.
 */
export async function saveArticle(story: {
  url: string; section: string; subsection: string | null; title: string; authors: string[];
}): Promise<number | null> {
  // Sorted, so two stories saved at once lock shared authors in the same order
  const authors = [...new Set(story.authors)].sort();
  try {
    const { rows } = await pool.query(
      `WITH article AS (
         INSERT INTO "Article" (url, section, subsection, title) VALUES ($1, $2, $3, $4)
         ON CONFLICT (url) DO UPDATE SET title = COALESCE("Article".title, EXCLUDED.title)
         RETURNING id
       ), author AS (
         INSERT INTO "Author" (name) SELECT unnest($5::text[])
         ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name -- So existing authors are returned too
         RETURNING id
       ), link AS (
         INSERT INTO "_ArticleToAuthor" ("A", "B") SELECT article.id, author.id FROM article, author
         ON CONFLICT DO NOTHING
       )
       SELECT id FROM article`,
      [normalizeNytUrl(story.url), story.section, story.subsection, story.title, authors],
    );
    return rows[0]?.id ?? null;
  } catch (error) {
    console.error('⚠️ Failed to save story %s:', story.url, error);
    return null;
  }
}

/**
 * How many opinion articles, or US politics articles, an author needs for their own label.
 * Raised from 2 to 5 on 2026-11-16; authors labeled before then keep their label definitions
 * (see getPreviouslyLabeledAuthors).
 */
export const AUTHOR_LABEL_MIN_ARTICLES = 5;

/**
 * Ids of the authors who get their own label: at least AUTHOR_LABEL_MIN_ARTICLES opinion
 * articles, or that many US politics articles. Shared by the labeler and the reports so they
 * can't drift apart.
 */
export const LABEL_AUTHOR_IDS_SQL = `
      SELECT j2."B"
      FROM "_ArticleToAuthor" j2
      JOIN "Article" a2 ON j2."A" = a2.id
      GROUP BY j2."B"
      HAVING SUM(CASE WHEN a2.section = 'opinion' THEN 1 ELSE 0 END) >= ${AUTHOR_LABEL_MIN_ARTICLES}
          OR SUM(CASE WHEN LOWER(a2.section) = 'us' AND LOWER(a2.subsection) = 'politics' THEN 1 ELSE 0 END) >= ${AUTHOR_LABEL_MIN_ARTICLES}`;

/** Postgres table the LabelerServer stores labels in, one per environment. */
export const LABELS_TABLE = `labeler.labels_${ENV.toLowerCase().replace(/[^a-z0-9_]/g, '_')}`;

/**
 * Gets the authors who get new labels: at least AUTHOR_LABEL_MIN_ARTICLES articles in the
 * 'opinion' section, or that many in the 'us' section and 'politics' subsection
 * (case-insensitive).
 */
export async function getActiveAuthors(): Promise<{ id: number; name: string; total_articles: number }[]> {
  const sql = `
    SELECT auth.id, auth.name, COUNT(j."A") AS total_articles
    FROM "Author" auth
    JOIN "_ArticleToAuthor" j ON auth.id = j."B"
    JOIN "Article" a ON j."A" = a.id
    WHERE auth.id IN (${LABEL_AUTHOR_IDS_SQL})
    GROUP BY auth.id, auth.name
    ORDER BY total_articles DESC, auth.name ASC;
  `;
  
  try {
    const res = await pool.query(sql);
    return res.rows.map((row) => ({
      id: parseInt(row.id, 10),
      name: row.name,
      total_articles: parseInt(row.total_articles, 10),
    }));
  } catch (error) {
    console.error('Database error fetching active authors:', error);
    return [];
  }
}

/**
 * Authors whose label is already on posts but who no longer meet the rule (for example since
 * it was raised to 5 articles). The labeler doesn't give them new labels, but the published
 * label definitions keep them, so the labels already on posts still show the author's name.
 * Matches each author's slug against the label values in the label table.
 */
export async function getPreviouslyLabeledAuthors(): Promise<{ id: number; name: string }[]> {
  let used;
  try {
    used = await pool.query(`SELECT DISTINCT val FROM ${LABELS_TABLE} WHERE NOT neg`);
  } catch (error) {
    // Only a missing label table (a new environment) means nobody was labeled. Any other error
    // propagates: treating it as "none" would publish definitions without these authors.
    if ((error as { code?: string } | null)?.code === UNDEFINED_TABLE) return [];
    throw error;
  }
  const values = new Set<string>(used.rows.map((row: { val: string }) => row.val));
  if (values.size === 0) return [];
  const res = await pool.query(`
    SELECT auth.id, auth.name
    FROM "Author" auth
    WHERE auth.id NOT IN (${LABEL_AUTHOR_IDS_SQL})
    ORDER BY auth.name ASC;
  `);
  return res.rows
    .map((row: { id: string | number; name: string }) => ({ id: Number(row.id), name: row.name }))
    .filter((author: { name: string }) => values.has(slugify(author.name)));
}

/** Postgres error code for a table that doesn't exist. */
const UNDEFINED_TABLE = '42P01';


/**
 * Helper to slugify names/labels for ATProto compliance.
 * ATProto expects lower-case kebab-case (a-z, 0-9, -).
 */
export function slugify(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD') // Normalize accents
    .replace(/[\u0300-\u036f]/g, '') // Strip accents
    .replace(/[^a-z0-9]+/g, '-') // Replace non-alphanumeric with hyphen
    .replace(/^-+|-+$/g, ''); // Trim leading/trailing hyphens
}

/**
 * Fetches distinct sections and subsections to establish the possible categories.
 */
export async function getDistinctCategories(): Promise<{ sections: string[]; subsections: string[] }> {
  try {
    const sectionRes = await pool.query('SELECT DISTINCT section FROM "Article" WHERE section IS NOT NULL AND section != \'\' ORDER BY section ASC;');
    const subRes = await pool.query('SELECT DISTINCT subsection FROM "Article" WHERE subsection IS NOT NULL AND subsection != \'\' ORDER BY subsection ASC;');
    
    const formatCategory = (name: string) => name.toLowerCase() === 'us' ? 'US' : name;

    const sections = Array.from(new Set(sectionRes.rows.map(r => formatCategory(r.section))));
    const subsections = Array.from(new Set(subRes.rows.map(r => r.subsection ? formatCategory(r.subsection) : ''))).filter(s => s !== '');

    return {
      sections,
      subsections
    };
  } catch (error) {
    console.error('Database error fetching categories:', error);
    return { sections: [], subsections: [] };
  }
}

/**
 * Saves a system setting to the database (environment-aware).
 */
export async function saveSetting(key: string, value: string): Promise<void> {
  const sql = `
    INSERT INTO "_Settings" (environment, key, value)
    VALUES ($1, $2, $3)
    ON CONFLICT (environment, key) DO UPDATE SET value = EXCLUDED.value;
  `;
  try {
    await pool.query(sql, [ENV, key, value]);
  } catch (err) {
    console.error(`Error saving setting ${key} for environment ${ENV}:`, err);
  }
}

/**
 * Loads a setting, first storing createValue() if there isn't one yet. Instances starting at
 * the same time all end up with the same value. Throws if the database can't be reached.
 */
export async function loadOrCreateSetting(key: string, createValue: () => string): Promise<string> {
  // Makes sure the table exists (and migrates an old one)
  await loadSetting(key, '');
  await pool.query(
    `INSERT INTO "_Settings" (environment, key, value) VALUES ($1, $2, $3) ON CONFLICT (environment, key) DO NOTHING;`,
    [ENV, key, createValue()],
  );
  const res = await pool.query(`SELECT value FROM "_Settings" WHERE environment = $1 AND key = $2;`, [ENV, key]);
  if (res.rows.length === 0) throw new Error(`Setting ${key} could not be stored`);
  return res.rows[0].value;
}

/**
 * Loads a system setting from the database (environment-aware).
 */
export async function loadSetting(key: string, defaultValue: string): Promise<string> {
  const sql = `SELECT value FROM "_Settings" WHERE environment = $1 AND key = $2;`;
  try {
    const res = await pool.query(sql, [ENV, key]);
    if (res.rows.length === 0) {
      return defaultValue;
    }
    return res.rows[0].value;
  } catch (err) {
    // If the table doesn't exist yet, or is using the old single-key schema,
    // we attempt to recreate or migrate it safely.
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS "_Settings" (
          environment VARCHAR(50) NOT NULL,
          key VARCHAR(255) NOT NULL,
          value TEXT NOT NULL,
          PRIMARY KEY (environment, key)
        );
      `);

      // Verify if the 'environment' column actually exists in the table.
      const colCheck = await pool.query(`
        SELECT column_name 
        FROM information_schema.columns 
        WHERE table_name = '_Settings' AND column_name = 'environment';
      `);

      if (colCheck.rows.length === 0) {
        console.log('🔄 Migrating old "_Settings" table to be environment-aware...');
        // Drop the old table to avoid schema conflicts, then recreate with the compound primary key
        await pool.query('DROP TABLE IF EXISTS "_Settings";');
        await pool.query(`
          CREATE TABLE "_Settings" (
            environment VARCHAR(50) NOT NULL,
            key VARCHAR(255) NOT NULL,
            value TEXT NOT NULL,
            PRIMARY KEY (environment, key)
          );
        `);
      }
    } catch (migErr) {
      console.error('Failed to auto-create/migrate _Settings table:', migErr);
    }
    return defaultValue;
  }
}
