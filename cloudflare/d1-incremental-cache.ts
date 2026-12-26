import { getCloudflareContext } from "@opennextjs/cloudflare";
import type {
  CacheEntryType,
  CacheValue,
  IncrementalCache,
} from "@opennextjs/aws/types/overrides.js";

/**
 * Next's Data Cache and prerendered pages, in the D1 database that already
 * holds the cache tags. The adapter ships R2 (needs a paid-plan checkout) and
 * KV (1,000 writes a day on the Free plan, which the five-minute version
 * reads in src/lib/events could pass); D1 allows 100,000 and never answers
 * with an older copy.
 *
 * The table is created by cache-schema.sql. The build id in the key gives each
 * deploy its own entries.
 */
const entryKey = (key: string, type: CacheEntryType = "cache") =>
  `${process.env.OPEN_NEXT_BUILD_ID}/${type}/${key}`;

function database() {
  const db = getCloudflareContext().env.NEXT_TAG_CACHE_D1;
  if (!db) throw new Error("wrangler.jsonc must bind NEXT_TAG_CACHE_D1.");
  return db;
}

const d1IncrementalCache: IncrementalCache = {
  name: "d1-incremental-cache",

  // A failed read is a miss and a failed write is skipped: the page then reads
  // Supabase, which is slower but still right.
  async get<Type extends CacheEntryType = "cache">(key: string, type?: Type) {
    try {
      const row = await database()
        .prepare("SELECT value, last_modified FROM cache_entries WHERE key = ?")
        .bind(entryKey(key, type))
        .first<{ value: string; last_modified: number }>();
      if (!row) return null;
      return {
        value: JSON.parse(row.value) as CacheValue<Type>,
        lastModified: row.last_modified,
      };
    } catch (error) {
      console.error("[d1-cache] read failed", error);
      return null;
    }
  },

  async set(key, value, type) {
    try {
      await database()
        .prepare(
          "INSERT OR REPLACE INTO cache_entries (key, value, last_modified) VALUES (?, ?, ?)"
        )
        .bind(entryKey(key, type), JSON.stringify(value), Date.now())
        .run();
    } catch (error) {
      console.error("[d1-cache] write failed", error);
    }
  },

  async delete(key) {
    try {
      await database()
        .prepare("DELETE FROM cache_entries WHERE key = ?")
        .bind(entryKey(key))
        .run();
    } catch (error) {
      console.error("[d1-cache] delete failed", error);
    }
  },
};

export default d1IncrementalCache;
