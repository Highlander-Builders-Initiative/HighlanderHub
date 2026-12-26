-- Tables behind the site's cache, in D1 (not Supabase). `npm run deploy` runs
-- this first; every statement is safe to repeat.
CREATE TABLE IF NOT EXISTS cache_entries (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  last_modified INTEGER NOT NULL
) WITHOUT ROWID;

-- As @opennextjs/cloudflare creates it for its D1 tag cache.
CREATE TABLE IF NOT EXISTS revalidations (
  tag TEXT NOT NULL,
  revalidatedAt INTEGER NOT NULL,
  stale INTEGER,
  expire INTEGER DEFAULT NULL,
  UNIQUE (tag) ON CONFLICT REPLACE
);

-- Entries are keyed by build, so those of past deploys are never read again.
DELETE FROM cache_entries WHERE last_modified < (unixepoch() - 7 * 86400) * 1000;
