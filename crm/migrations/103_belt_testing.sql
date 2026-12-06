-- Belt-testing event management — extend the existing testing_events / testing_registrations
-- tables (created in 001_core) with the fields the MMD/Spark testing tool needs: an event
-- name + planning price + status, and per-student next-rank / score / paid / nominated /
-- promoted. Promotion itself still runs through the rank-event engine (RANK_EVENT_APPLY_
-- ENABLED); "promoted" here only records that a student was advanced, once per event.
--
-- Writes are gated behind BELT_TESTING_ENABLED (default '0'); while off nothing persists.
-- Nothing here charges: price_cents is a planning figure and paid is a manual checkbox.
--
-- Additive and dev-only: do NOT apply to the live DB and do NOT deploy from this repo.
-- Performs no deletion of data. Does not enable charging, deletion, delivery, QBO, or webhooks.

-- testing_events: a program is no longer required (a belt test can be school-wide), plus a
-- name, a planning price, status, and audit columns.
alter table testing_events alter column program_code drop not null;
alter table testing_events add column if not exists name text;
alter table testing_events add column if not exists price_cents integer not null default 0;
alter table testing_events drop constraint if exists testing_events_price_cents_chk;
alter table testing_events add constraint testing_events_price_cents_chk check (price_cents >= 0 and price_cents <= 1000000);
alter table testing_events add column if not exists status text not null default 'planned';
alter table testing_events drop constraint if exists testing_events_status_chk;
alter table testing_events add constraint testing_events_status_chk check (status in ('planned', 'complete', 'cancelled'));
alter table testing_events add column if not exists created_by text;
alter table testing_events add column if not exists created_at timestamptz not null default now();

create index if not exists testing_events_held_idx on testing_events (location_id, held_on desc);

-- testing_registrations: per-student scoring + promotion tracking. status gains a default so
-- an insert that omits it works, and 'withdrawn' is added to the allowed set.
alter table testing_registrations add column if not exists next_rank text;
alter table testing_registrations add column if not exists score integer;
alter table testing_registrations drop constraint if exists testing_registrations_score_chk;
alter table testing_registrations add constraint testing_registrations_score_chk check (score is null or (score >= 0 and score <= 100));
alter table testing_registrations add column if not exists paid boolean not null default false;
alter table testing_registrations add column if not exists nominated boolean not null default false;
alter table testing_registrations add column if not exists promoted boolean not null default false;
alter table testing_registrations add column if not exists promoted_at timestamptz;
alter table testing_registrations alter column status set default 'registered';

-- Widen the status CHECK (drop the generated one by definition, like migration 010) to add
-- 'withdrawn' alongside the existing values.
do $$
declare cname text;
begin
  for cname in
    select c.conname from pg_constraint c join pg_class t on t.oid = c.conrelid
    where t.relname = 'testing_registrations' and c.contype = 'c'
      and pg_get_constraintdef(c.oid) ilike '%status%'
  loop
    execute format('alter table public.testing_registrations drop constraint %I', cname);
  end loop;
end $$;
alter table testing_registrations add constraint testing_registrations_status_chk
  check (status in ('eligible', 'registered', 'passed', 'not_passed', 'no_show', 'withdrawn'));

comment on table testing_events is
  'Belt-testing events (roster + scoring + belt-order planning). Extended by migration 103. Written only by the API pool (service role), gated by BELT_TESTING_ENABLED. price_cents is a planning figure; nothing here charges. Promotion is applied by the rank-event engine, not here.';
