-- Code kept shipping before the migration it needed: every one of 20260926010000,
-- 20260927000000, 20260928000000, 20260928020000, 20261114000000/010000 and
-- 20261125000000 came with a note saying "apply this before deploying", and
-- nothing checked it. Migrations are applied by hand (psql or the SQL editor),
-- so Supabase's own migration table is never written.
--
-- From this migration on, each file records itself as its last statement:
--   select public.record_migration('<its 14-digit version>');
-- The pipeline (pipeline/db.py client()) and the production app build
-- (scripts/check-migrations.mjs) refuse to run until every recorded file in
-- supabase/migrations is in this ledger. tests/migration-ledger.test.mjs fails
-- a file that does not record its own version.
--
-- Migrations before this one are already applied to production and are not
-- tracked.
create table if not exists public.migration_ledger (
  version text primary key check (version ~ '^\d{14}$'),
  applied_at timestamptz not null default now()
);
alter table public.migration_ledger enable row level security;
revoke all on table public.migration_ledger from public, anon, authenticated;

create or replace function public.record_migration(migration_version text)
returns void
language sql security definer set search_path = ''
as $$
  insert into public.migration_ledger (version) values (migration_version)
  on conflict (version) do nothing;
$$;
revoke all on function public.record_migration(text) from public, anon, authenticated, service_role;

create or replace function public.applied_migrations()
returns table(version text)
language sql stable security definer set search_path = ''
as $$
  select version from public.migration_ledger order by version;
$$;
revoke all on function public.applied_migrations() from public, anon, authenticated;
grant execute on function public.applied_migrations() to service_role;

select public.record_migration('20261204000000');
