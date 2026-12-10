-- The pipeline now decides duplicate pairs itself: the duplicate scorer merges
-- the pairs it is sure of, and a language model judges the rest. Its decisions
-- are recorded beside the admin's, so no pair is decided twice, and kept apart
-- from them, because only an admin's decision is evidence about the scorer.

alter table public.event_duplicate_reviews
  add column decided_by text not null default 'admin'
    check (decided_by in ('admin', 'scorer', 'judge')),
  add column decision_reason text;

comment on column public.event_duplicate_reviews.decided_by is
  'Who decided the pair: an admin (also the default while it waits for one), the duplicate scorer, or the judge.';
comment on column public.event_duplicate_reviews.decision_reason is
  'For a pipeline decision, why: the score, or the judge''s reason.';

select public.record_migration('20261209000000');
