-- 316: the public hold/cancel form is stored in the CRM with who asked, and a
-- matched flex or monthly cancel can be scheduled from that request.
--
-- hold_cancel_requests already exists (111). These columns keep the name and
-- email the family typed, the match result, and a fingerprint so a second
-- submit of the same request does not schedule a second cancel.
--
-- Additive. No existing row is rewritten. Apply by hand, to the TEST database
-- first. Do not run npm run migrate against production.
-- Undo: migrations/undo/316_hold_cancel_intake.sql.

alter table hold_cancel_requests add column if not exists student_name text;
alter table hold_cancel_requests add column if not exists email text;
alter table hold_cancel_requests add column if not exists member_id uuid references members (id);
alter table hold_cancel_requests add column if not exists match_status text;
alter table hold_cancel_requests add column if not exists fingerprint text;
alter table hold_cancel_requests add column if not exists auto_processed boolean not null default false;
alter table hold_cancel_requests add column if not exists review_reason text;
alter table hold_cancel_requests add column if not exists feedback text;
alter table hold_cancel_requests add column if not exists actions text;
alter table hold_cancel_requests add column if not exists hold_length text;
alter table hold_cancel_requests add column if not exists last_day date;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'hold_cancel_requests_match_status_check'
  ) then
    alter table hold_cancel_requests
      add constraint hold_cancel_requests_match_status_check
      check (match_status is null or match_status in ('matched', 'unmatched', 'ambiguous', 'unchecked'));
  end if;
end $$;

create unique index if not exists hold_cancel_requests_fingerprint_open_idx
  on hold_cancel_requests (fingerprint)
  where fingerprint is not null and status in ('pending', 'approved');

create index if not exists hold_cancel_requests_member_id_idx
  on hold_cancel_requests (member_id);

comment on column hold_cancel_requests.student_name is
  'The student name typed on the public form. Used to match, never to guess.';
comment on column hold_cancel_requests.email is
  'The email typed on the public form. Matching uses this with the school and the student name.';
comment on column hold_cancel_requests.match_status is
  'matched, unmatched, ambiguous, or unchecked. Unmatched and ambiguous stay in staff review.';
comment on column hold_cancel_requests.fingerprint is
  'SHA-256 of the request. A second submit of the same open request returns the first row.';
comment on column hold_cancel_requests.auto_processed is
  'True when a matched flex or monthly cancel was scheduled from the form with no staff decision.';
comment on column hold_cancel_requests.last_day is
  'Inclusive last day of a cancel that was scheduled from this request.';

-- The list of account emails learns hold_cancel_confirm and keeps every name it had.
do $$
declare
  kinds text[];
  def text;
  quoted text;
begin
  select pg_get_constraintdef(c.oid) into def from pg_constraint c
   where c.conrelid = 'public.transactional_messages'::regclass and c.conname = 'transactional_messages_kind_check';
  if def is null or position('''hold_cancel_confirm''' in def) > 0 then return; end if;
  kinds := array(select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1]) || array['hold_cancel_confirm'];
  select string_agg(quote_literal(k), ', ' order by k) into quoted from (select distinct unnest(kinds) as k) x;
  execute 'alter table transactional_messages drop constraint if exists transactional_messages_kind_check';
  execute 'alter table transactional_messages add ' || 'constraint transactional_messages_kind_check check (kind in (' || quoted || '))';
end $$;
