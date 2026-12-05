-- An admin's delete and "different events" decision take the lock that
-- publication and reconciliation hold while they rewrite listings, so a
-- pipeline run cannot undo either one mid-run.
--
-- Deleting used to be two statements outside that lock: publication could
-- read no tombstone, the admin could then tombstone and delete the row, and
-- publication's insert recreated it. A "different" decision could land after
-- reconciliation read the queue, and the merge it planned went ahead.
-- verification/admin-overrides/AdminOverrides.tla checks both orders.

create or replace function public.delete_event(target_id text)
returns void
language plpgsql security invoker set search_path = public
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('source_assessments_publication', 0));
  insert into deleted_events(event_id, deleted_at) values (target_id, now())
  on conflict (event_id) do update set deleted_at = excluded.deleted_at;
  delete from events where id = target_id;
end;
$$;
revoke all on function public.delete_event(text) from public, anon, authenticated;
grant execute on function public.delete_event(text) to service_role;

-- Records both listings as they are when the decision is saved.
create or replace function public.mark_events_different(first_id text, second_id text)
returns void
language plpgsql security invoker set search_path = public
as $$
declare first events%rowtype; second events%rowtype;
begin
  perform pg_advisory_xact_lock(hashtextextended('source_assessments_publication', 0));
  if first_id = second_id then raise exception 'Choose two different events'; end if;
  select * into first from events where id = first_id;
  if not found then raise exception 'Event no longer exists: %', first_id; end if;
  select * into second from events where id = second_id;
  if not found then raise exception 'Event no longer exists: %', second_id; end if;
  insert into event_duplicate_reviews(event_id, other_event_id, status, kept_event_id,
    event_snapshot, other_snapshot, decided_at)
  values (least(first_id collate "C", second_id), greatest(first_id collate "C", second_id),
    'different', null,
    to_jsonb(case when first_id collate "C" < second_id then first else second end),
    to_jsonb(case when first_id collate "C" < second_id then second else first end), now())
  on conflict (event_id, other_event_id) do update set
    status = excluded.status, kept_event_id = excluded.kept_event_id,
    event_snapshot = excluded.event_snapshot, other_snapshot = excluded.other_snapshot,
    decided_at = excluded.decided_at;
end;
$$;
revoke all on function public.mark_events_different(text, text) from public, anon, authenticated;
grant execute on function public.mark_events_different(text, text) to service_role;

-- Reconciliation planned its merges from the queue as it read it; a pair an
-- admin has since judged different aborts the remap, and the next run plans
-- again with the decision.
create or replace function public.remap_assessed_event_sources(removals jsonb)
returns integer
language plpgsql security invoker set search_path = public
as $$
declare item jsonb; replacement text; existing events%rowtype; removed integer := 0;
begin
  perform pg_advisory_xact_lock(hashtextextended('source_assessments_publication', 0));
  for item in select value from jsonb_array_elements(removals) loop
    select * into existing from events where id = item->>'id' for update;
    if not found or existing.is_locked then continue; end if;
    if not ((starts_with(existing.id, 'ig_') and existing.source = 'instagram')
       or (starts_with(existing.id, 'ucr_events_') and existing.source = 'campus_website')) then
      raise exception 'Only imported duplicates can be removed';
    end if;
    if item->>'updated_at' is not null and existing.updated_at <> (item->>'updated_at')::timestamptz then
      raise exception 'Event changed during source reconciliation: %', existing.id;
    end if;
    replacement := item->>'replacement_id';
    if existing.source = 'campus_website'
       and (replacement is null or not exists(
         select 1 from events where id = replacement and source = 'instagram'
           and starts_with(id, 'ig_'))) then
      raise exception 'Retired campus listings must reconcile into Instagram';
    end if;
    if replacement = existing.id then raise exception 'Cannot replace an event with itself'; end if;
    if replacement is not null and not exists(select 1 from events where id = replacement) then
      raise exception 'Canonical replacement is missing: %', replacement;
    end if;
    if replacement is not null and exists(select 1 from event_duplicate_reviews
        where event_id = least(existing.id collate "C", replacement)
          and other_event_id = greatest(existing.id collate "C", replacement)
          and status = 'different') then
      raise exception 'Admin judged % and % different during source reconciliation', existing.id, replacement;
    end if;
    update source_assessments set
      event_ids = array(select distinct value from unnest(array_remove(event_ids, existing.id)
        || case when replacement is null then '{}'::text[] else array[replacement] end) as value),
      known_event_ids = array(select distinct value from unnest(known_event_ids
        || case when replacement is null then '{}'::text[] else array[replacement] end) as value),
      updated_at = now()
    where event_ids @> array[existing.id];
    delete from events where id = existing.id;
    removed := removed + 1;
  end loop;
  return removed;
end;
$$;
revoke all on function public.remap_assessed_event_sources(jsonb) from public, anon, authenticated;
grant execute on function public.remap_assessed_event_sources(jsonb) to service_role;
