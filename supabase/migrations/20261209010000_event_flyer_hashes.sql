-- A fingerprint of each stored flyer, for the duplicate scorer: two listings
-- showing the same flyer are one occasion. Keyed by the event-flyers path,
-- which names one immutable file, so each flyer is downloaded and hashed once.

create table public.event_flyer_hashes (
  path       text collate "C" primary key,
  dhash      text not null check (dhash ~ '^[0-9a-f]{16}$'),
  hashed_at  timestamptz not null default now()
);

comment on table public.event_flyer_hashes is
  'Difference hash (64 bits, hex) of each stored event flyer, keyed by its event-flyers bucket path.';

alter table public.event_flyer_hashes enable row level security;
revoke all on public.event_flyer_hashes from public, anon, authenticated;
grant select, insert, update, delete on public.event_flyer_hashes to service_role;

select public.record_migration('20261209010000');
