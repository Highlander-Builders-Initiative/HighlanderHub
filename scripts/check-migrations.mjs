// Refuses a production deploy whose code needs a migration the database lacks.
// Each migration from LEDGER_VERSION on records itself in public.migration_ledger
// (see supabase/migrations/20261204010000_migration_ledger.sql); the pipeline
// makes the same comparison in pipeline/db.py require_migrations().
//
//   node scripts/check-migrations.mjs   # runs before every `npm run build`
//
// Every build checks that each tracked migration records its own version. Only
// production deploys (`npm run deploy`, or a Vercel production build) also read
// the ledger, with the service-role key.
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const LEDGER_VERSION = '20261204010000';
export const MIGRATIONS_DIR = fileURLToPath(new URL('../supabase/migrations/', import.meta.url));

// pipeline/db.py holds the same three patterns; both are tested against
// pipeline/tests/fixtures/migration-record-cases.json.
const COMMENTS = /\/\*[\s\S]*?\*\/|--[^\n]*/g;
const RECORD = /record_migration\('(\d{14})'\)/g;
const LAST_STATEMENT = /select\s+public\.record_migration\('(\d{14})'\)\s*;\s*$/i;

/** True when the SQL records `version` once, as its last statement outside comments. */
export function recordsItself(sql, version) {
  const code = sql.replace(COMMENTS, '');
  const recorded = [...code.matchAll(RECORD)].map((m) => m[1]);
  return recorded.length === 1 && code.match(LAST_STATEMENT)?.[1] === version;
}

/** Every migration from the ledger on, as { version, name, sql }. */
export function trackedMigrations(directory = MIGRATIONS_DIR) {
  return readdirSync(directory)
    .filter((name) => name.endsWith('.sql') && name.slice(0, 14) >= LEDGER_VERSION)
    .sort()
    .map((name) => ({ version: name.slice(0, 14), name, sql: readFileSync(`${directory}/${name}`, 'utf8') }));
}

/** Files that would apply without recording themselves, each with the fix. */
export function unrecordedMigrations(directory = MIGRATIONS_DIR) {
  return trackedMigrations(directory)
    .filter(({ version, sql }) => !recordsItself(sql, version))
    .map(({ version, name }) =>
      `supabase/migrations/${name} must end with: select public.record_migration('${version}');`);
}

/** Tracked migration files the database has not applied, in order. */
export function missingMigrations(applied, directory = MIGRATIONS_DIR) {
  const done = new Set(applied);
  return trackedMigrations(directory).filter(({ version }) => !done.has(version)).map(({ name }) => name);
}

async function appliedMigrations(url, key) {
  const { createClient } = await import('@supabase/supabase-js');
  const supabase = createClient(url, key, { auth: { persistSession: false } });
  const { data, error } = await supabase.rpc('applied_migrations');
  // PGRST202: the ledger migration itself is not applied yet.
  if (error?.code === 'PGRST202') return [];
  if (error) throw new Error(`Could not read the migration ledger: ${error.message}`);
  return data.map((row) => row.version);
}

async function main() {
  const unrecorded = unrecordedMigrations();
  if (unrecorded.length) {
    console.error(unrecorded.join('\n'));
    process.exit(1);
  }
  if (!process.env.PRODUCTION_DEPLOY && process.env.VERCEL_ENV !== 'production') {
    console.log('Migration ledger: files record themselves; the database is checked on production deploys.');
    return;
  }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    console.error('Production build needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY to check migrations.');
    process.exit(1);
  }
  const missing = missingMigrations(await appliedMigrations(url, key));
  if (missing.length) {
    console.error('The production database is missing migrations this deploy needs. Apply them in order, '
      + `then redeploy:\n${missing.map((name) => `  supabase/migrations/${name}`).join('\n')}`);
    process.exit(1);
  }
  console.log(`Migration ledger: all ${trackedMigrations().length} tracked migrations are applied.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
