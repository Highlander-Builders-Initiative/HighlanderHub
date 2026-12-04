-- 20261204000000 took the ledger table away from public, anon and authenticated
-- but not from service_role, which Supabase's default privileges give every new
-- public table. Any holder of the service key could then insert a version
-- without applying its migration, and the deploy and pipeline checks would pass.
-- Rows are written only by record_migration(), which only the role applying a
-- migration may call; the service role reads through applied_migrations().
revoke all on table public.migration_ledger from service_role;

select public.record_migration('20261205000000');
