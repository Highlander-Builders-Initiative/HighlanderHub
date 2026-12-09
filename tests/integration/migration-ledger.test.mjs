// Run with PGLITE_MODULE pointing to @electric-sql/pglite's ESM entrypoint.
// Applying the full history writes the ledger, which only the service role reads.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';

const { PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite');
const migrations = new URL('../../supabase/migrations/', import.meta.url);

test('applied migrations record themselves; the service role reads them and no role writes them', async () => {
  const db = new PGlite();
  const asRole = async (role, sql) => {
    await db.exec(`set role ${role}`);
    try { return await db.query(sql); } finally { await db.exec('reset role'); }
  };
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
      grant usage on schema public to anon, authenticated, service_role;
      -- Supabase's defaults: every new public table and function is granted to all three roles.
      alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
      alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
      create schema storage;
      create table storage.buckets (id text primary key, name text, public boolean,
        file_size_limit bigint, allowed_mime_types text[]);
      create table storage.objects (bucket_id text, name text, metadata jsonb,
        created_at timestamptz default now(), updated_at timestamptz default now());`);
    const files = (await readdir(migrations)).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) await db.exec(await readFile(new URL(file, migrations), 'utf8'));
    const ledger = await readFile(new URL('20261204010000_migration_ledger.sql', migrations), 'utf8');
    await db.exec(ledger); // Reapplying is harmless.

    const { rows } = await asRole('service_role', 'select version from public.applied_migrations()');
    const tracked = files.filter((f) => f >= '20261204010000').map((f) => f.slice(0, 14));
    assert.deepEqual(rows.map((r) => r.version), tracked);
    for (const role of ['anon', 'authenticated']) {
      await assert.rejects(asRole(role, 'select * from public.applied_migrations()'), { code: '42501' });
    }
    for (const role of ['anon', 'authenticated', 'service_role']) {
      await assert.rejects(asRole(role, `select public.record_migration('20991231000000')`), { code: '42501' });
      // Writing the table directly would mark a migration applied without running it.
      await assert.rejects(asRole(role, `insert into public.migration_ledger values ('20991231000000')`), { code: '42501' });
      await assert.rejects(asRole(role, 'delete from public.migration_ledger'), { code: '42501' });
    }
  } finally { await db.close(); }
});
