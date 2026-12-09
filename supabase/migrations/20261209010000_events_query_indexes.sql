-- Index the two event reads the app runs on every cache revalidation that no
-- index served.
--
-- The calendar and upcoming-feed version checks read the newest updated_at
-- (order by updated_at desc limit 1), which otherwise sorts every matching row.
create index if not exists events_updated_at_idx on public.events (updated_at desc);

-- activeEventFilter is `ends_at >= now or (ends_at is null and starts_at >= now)`.
-- starts_at already has events_starts_at_idx; this lets the planner bitmap-OR
-- the ends_at branch instead of scanning the table. ends_at >= now implies
-- ends_at is not null, so the partial index qualifies.
create index if not exists events_ends_at_idx on public.events (ends_at)
  where ends_at is not null;

-- The public feed order (sort_at, id) is already served by
-- events_sort_at_id_idx from 20260928020000.

select public.record_migration('20261209010000');
