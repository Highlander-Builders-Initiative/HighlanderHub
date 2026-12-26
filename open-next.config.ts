import { defineCloudflareConfig } from "@opennextjs/cloudflare";
import d1NextTagCache from "@opennextjs/cloudflare/overrides/tag-cache/d1-next-tag-cache";
import d1IncrementalCache from "./cloudflare/d1-incremental-cache";

export default defineCloudflareConfig({
  incrementalCache: d1IncrementalCache,
  tagCache: d1NextTagCache,
});
