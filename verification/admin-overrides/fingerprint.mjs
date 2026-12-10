// The code AdminOverrides.tla models, one hash per statement group. When any
// of it changes, tests/admin-overrides-coverage.test.mjs fails until someone
// reruns check.sh against the change and records the new hashes:
//
//   verification/admin-overrides/check.sh
//   node verification/admin-overrides/fingerprint.mjs --write
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (path) => readFileSync(root + path, "utf8");
export const RECORD = "verification/admin-overrides/covered.json";

// The newest migration that (re)defines a SQL function, from its header to `$$;`.
function sqlFunction(name) {
  const dir = "supabase/migrations";
  const files = readdirSync(root + dir).filter((file) => file.endsWith(".sql")).sort();
  const header = new RegExp(`create (?:or replace )?function (?:public\\.)?${name}\\s*\\(`, "i");
  for (const file of files.reverse()) {
    const text = read(`${dir}/${file}`);
    const start = text.search(header);
    if (start === -1) continue;
    const bodyStart = text.indexOf("$$", start);
    const end = text.indexOf("$$", bodyStart + 2);
    return { where: `${dir}/${file}`, text: text.slice(start, end + 2) };
  }
  throw new Error(`no migration defines ${name}`);
}

// A top-level Python def or class, up to the next top-level statement.
function pythonUnit(path, name) {
  const lines = read(path).split("\n");
  const start = lines.findIndex((line) => new RegExp(`^(?:async def|def|class) ${name}\\b`).test(line));
  if (start === -1) throw new Error(`${path} has no top-level ${name}`);
  let end = start + 1;
  while (end < lines.length && (lines[end] === "" || /^[\s#)]/.test(lines[end]))) end += 1;
  return { where: path, text: lines.slice(start, end).join("\n").trimEnd() };
}

// An exported TS function, by brace matching from its signature.
function tsFunction(path, name) {
  const text = read(path);
  const start = text.search(new RegExp(`export async function ${name}\\(`));
  if (start === -1) throw new Error(`${path} has no exported ${name}`);
  let depth = 0;
  let index = text.indexOf("{", text.indexOf(")", start));
  for (; index < text.length; index += 1) {
    if (text[index] === "{") depth += 1;
    if (text[index] === "}" && --depth === 0) break;
  }
  return { where: path, text: text.slice(start, index + 1) };
}

function yamlBlock(path, key) {
  const match = read(path).match(new RegExp(`^${key}:\\n(?:[ ]+.*\\n)+`, "m"));
  if (!match) throw new Error(`${path} has no ${key} block`);
  return { where: path, text: match[0] };
}

export const UNITS = {
  "sql reconcile_source_assessments": () => sqlFunction("reconcile_source_assessments"),
  "sql remap_assessed_event_sources": () => sqlFunction("remap_assessed_event_sources"),
  "sql delete_event": () => sqlFunction("delete_event"),
  "sql mark_events_different": () => sqlFunction("mark_events_different"),
  "sql set_updated_at": () => sqlFunction("set_updated_at"),
  "py reconcile_events.main": () => pythonUnit("pipeline/reconcile_events.py", "main"),
  "py reconcile_events.plan": () => pythonUnit("pipeline/reconcile_events.py", "plan"),
  "py reconcile_events.Reviews": () => pythonUnit("pipeline/reconcile_events.py", "Reviews"),
  "py reconcile_events.load_reviews": () => pythonUnit("pipeline/reconcile_events.py", "load_reviews"),
  "py db.get_event_rows": () => pythonUnit("pipeline/db.py", "get_event_rows"),
  "py db.get_duplicate_reviews": () => pythonUnit("pipeline/db.py", "get_duplicate_reviews"),
  "py db.get_deleted_event_ids": () => pythonUnit("pipeline/db.py", "get_deleted_event_ids"),
  "py db.record_duplicate_decisions": () => pythonUnit("pipeline/db.py", "record_duplicate_decisions"),
  "py assessed_events.publish": () => pythonUnit("pipeline/assessed_events.py", "publish"),
  "ts actions.updateEvent": () => tsFunction("src/app/admin/actions.ts", "updateEvent"),
  "ts actions.deleteEvent": () => tsFunction("src/app/admin/actions.ts", "deleteEvent"),
  "ts actions.markEventsDifferent": () => tsFunction("src/app/admin/actions.ts", "markEventsDifferent"),
  "yml scrape concurrency": () => yamlBlock(".github/workflows/scrape.yml", "concurrency"),
};

export function fingerprint() {
  return Object.fromEntries(
    Object.entries(UNITS).map(([unit, locate]) => {
      const { where, text } = locate();
      return [unit, { where, sha256: createHash("sha256").update(text).digest("hex") }];
    })
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const current = fingerprint();
  if (process.argv.includes("--write")) {
    writeFileSync(root + RECORD, `${JSON.stringify(current, null, 2)}\n`);
    console.log(`wrote ${RECORD}`);
  } else {
    console.log(JSON.stringify(current, null, 2));
  }
}
