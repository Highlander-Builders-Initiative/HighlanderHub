import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  LEDGER_VERSION, MIGRATIONS_DIR, missingMigrations, recordsItself, trackedMigrations, unrecordedMigrations,
} from '../scripts/check-migrations.mjs';

const LEDGER = '20261204010000_migration_ledger.sql';
const FOLLOW_UP = '20261125000000_follow_up_posts.sql';
const script = fileURLToPath(new URL('../scripts/check-migrations.mjs', import.meta.url));

function withMigrations(files, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'migrations-'));
  try {
    copyFileSync(join(MIGRATIONS_DIR, LEDGER), join(dir, LEDGER));
    for (const [name, sql] of Object.entries(files)) writeFileSync(join(dir, name), sql);
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// 180b862 needed 20261125000000 applied before it deployed, and only a note
// said so. Replayed as a new migration, it must name itself or fail here.
const followUp = readFileSync(join(MIGRATIONS_DIR, FOLLOW_UP), 'utf8');
const replayed = '20261205000000_follow_up_posts.sql';

test('every migration from the ledger on records its own version', () => {
  assert.deepEqual(unrecordedMigrations(), []);
  assert.equal(trackedMigrations()[0].version, LEDGER_VERSION);
});

test('no two migrations share a version, the key the ledger records', () => {
  const versions = readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith('.sql')).map((name) => name.slice(0, 14));
  assert.deepEqual(versions.filter((version, i) => versions.indexOf(version) !== i), []);
});

// The pipeline (pipeline/db.py records_itself) is tested against the same cases.
const { cases } = JSON.parse(readFileSync(
  new URL('../pipeline/tests/fixtures/migration-record-cases.json', import.meta.url), 'utf8'));

for (const { name, sql, records } of cases) {
  test(`record rule: ${name}`, () => {
    assert.equal(recordsItself(sql, '20261205000000'), records);
    withMigrations({ '20261205000000_case.sql': sql }, (dir) =>
      assert.equal(unrecordedMigrations(dir).length, records ? 0 : 1));
  });
}

test('a migration that does not record itself fails with the line to add', () => {
  withMigrations({ [replayed]: followUp }, (dir) => {
    assert.deepEqual(unrecordedMigrations(dir), [
      `supabase/migrations/${replayed} must end with: select public.record_migration('20261205000000');`,
    ]);
  });
  // Copying another file's record line is the same mistake.
  withMigrations({ [replayed]: `${followUp}\nselect public.record_migration('${LEDGER_VERSION}');\n` },
    (dir) => assert.equal(unrecordedMigrations(dir).length, 1));
});

test('code shipped before its migration names the file to apply', () => {
  withMigrations({ [replayed]: `${followUp}\nselect public.record_migration('20261205000000');\n` }, (dir) => {
    assert.deepEqual(unrecordedMigrations(dir), []);
    assert.deepEqual(missingMigrations([LEDGER_VERSION], dir), [replayed]);
    assert.deepEqual(missingMigrations([], dir), [LEDGER, replayed]);
    assert.deepEqual(missingMigrations([LEDGER_VERSION, '20261205000000'], dir), []);
  });
});

test('migrations before the ledger are never required', () => {
  const untracked = readdirSync(MIGRATIONS_DIR).filter((name) => name < LEDGER);
  assert.ok(untracked.includes(FOLLOW_UP));
  assert.ok(!missingMigrations([]).includes(FOLLOW_UP));
  assert.deepEqual(missingMigrations(trackedMigrations().map(({ version }) => version)), []);
});

test('builds that are not a production deploy check only the files', () => {
  const env = { ...process.env, VERCEL_ENV: 'preview', PRODUCTION_DEPLOY: '' };
  const run = spawnSync(process.execPath, [script], { env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
});

test('a production build without the service key refuses to deploy', () => {
  for (const deploy of [{ PRODUCTION_DEPLOY: '1' }, { VERCEL_ENV: 'production' }]) {
    const env = { ...process.env, ...deploy, SUPABASE_SERVICE_ROLE_KEY: '' };
    const run = spawnSync(process.execPath, [script], { env, encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /SUPABASE_SERVICE_ROLE_KEY/);
  }
});
