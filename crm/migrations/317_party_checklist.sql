-- 317: the Go Ninja party playbook checklist, saved on each party booking.
-- One switch, off: crm_feature_flags.party_checklist (PARTY_CHECKLIST_ENABLED).
-- A second switch, off: crm_feature_flags.party_checklist_slack. Slack is not posted
-- from this file. The Worker that is live today does not know these names.
--
--   party_checklist_runs    one row for a booking: last-party switch, tip, incident,
--                           supplies running low, group-photo skip, and completion.
--   party_checklist_steps   one row for a step on that run: who initialed it, when,
--                           an optional note, and the Time Clocked In extra on step 1.
--
-- Additive. No existing table or row is changed or removed. Nothing is charged or sent.
-- Apply by hand, to the TEST database first. Do not run npm run migrate against production.
-- Undo: migrations/undo/317_party_checklist.sql.
--
-- The list of switch names only grows: every name it allows now and every name stored stays allowed.
do $$
declare
  keys text[];
  def text;
begin
  select coalesce(array_agg(distinct key), '{}') into keys from crm_feature_flags;
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  keys := keys || array(select (regexp_matches(coalesce(def, ''), '''([a-z0-9_]+)''', 'g'))[1])
    || array['profile_edit', 'member_self_edit', 'public_enroll_checkout', 'waiver_easy_sign', 'bot_access', 'html_newsletter',
             'participant_email', 'session_copy', 'party_concierge', 'first_class_followups', 'party_checklist', 'party_checklist_slack'];
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in ('
    || (select string_agg(distinct quote_literal(k), ', ') from unnest(keys) as k) || '))';
end $$;

insert into crm_feature_flags (key, enabled, note) values
  ('party_checklist', false, 'PARTY_CHECKLIST_ENABLED. Go Ninja party playbook checklist on the staff party page. Off until the owner turns it on. Stored here so the Worker needs no new binding.'),
  ('party_checklist_slack', false, 'Slack summary when a party checklist is completed. Off. The CRM has no party Slack post path yet, so turning this on still sends nothing.')
on conflict (key) do nothing;

create table if not exists party_checklist_runs (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null unique references party_bookings (id) on delete cascade,
  last_party boolean not null default false,
  tip_cents integer,
  incident jsonb not null default '{}'::jsonb,
  supplies_low text,
  party_started_at timestamptz,
  photo_skipped boolean not null default false,
  completed_at timestamptz,
  completed_by uuid references staff_users (id) on delete set null,
  completed_by_name text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (tip_cents is null or tip_cents >= 0),
  check (supplies_low is null or char_length(supplies_low) <= 2000),
  check (completed_by_name is null or char_length(completed_by_name) <= 120)
);

create table if not exists party_checklist_steps (
  run_id uuid not null references party_checklist_runs (id) on delete cascade,
  step_key text not null,
  initialed_by uuid references staff_users (id) on delete set null,
  initialed_name text,
  initialed_at timestamptz,
  note text,
  extra text,
  primary key (run_id, step_key),
  check (step_key in ('1','2','3','4','5','6','7','8','9','10','11','12','13','14','15','16','17','18','19','20','21','22','23','24')),
  check (note is null or char_length(note) <= 1000),
  check (extra is null or char_length(extra) <= 40),
  check (initialed_name is null or char_length(initialed_name) <= 120)
);

create index if not exists party_checklist_steps_run_idx on party_checklist_steps (run_id);

comment on table party_checklist_runs is
  'One playbook checklist for a Go Ninja party booking. last_party makes step 22 required.';
comment on table party_checklist_steps is
  'One playbook step on a party checklist. The server stamps the signed-in staff name and time.';
comment on column party_checklist_runs.tip_cents is
  'Tip recorded for this party, in cents. Null when nobody entered one.';
comment on column party_checklist_runs.incident is
  'Incident or injury report: occurred, who, what, firstAid, parentNotified, managerNotified.';
comment on column party_checklist_steps.extra is
  'Step 1 Time Clocked In. Other steps leave this empty.';
comment on column party_checklist_runs.photo_skipped is
  'True when staff skipped the group photo. Bytes are not stored: party photos have no CRM file store yet.';

alter table party_checklist_runs enable row level security;
alter table party_checklist_steps enable row level security;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on table party_checklist_runs, party_checklist_steps from anon, authenticated';
  end if;
end $$;
