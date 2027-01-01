-- 312: LVLUP achievements (badges). One switch, off, and three new tables.
--
-- achievements: students earn badges for classes, streaks, belts, tournaments, events and years with
-- LVLUP, and an instructor can give a character badge. Families see them in the app. Until the switch
-- is on the Worker answers that it is not on, no badge is worked out, nothing is saved, and no page
-- shows. The Worker that is live today does not know the name and runs with it.
--
--   member_achievements        one row for each badge a student has. A character badge that was taken
--                              back keeps its row (removed_at), so who gave it and who took it stay on file.
--   member_achievement_stats   the numbers behind the progress bars (classes, weeks in a row, ...) and when
--                              they were last worked out, so a page does not count a student's history
--                              every time it opens.
--   achievement_rewards        what a badge comes with, if anything. Empty: no badge has a reward until
--                              an owner writes one and turns it on. A reward is a line of words for the
--                              desk to hand out. It is never a discount, a credit or a charge.
--
-- Additive: no existing table or column changes. Nothing is charged and nothing is sent.
-- The list of switch names only grows, so this file can run before or after any other file that adds
-- a switch, and it can run twice.
-- Undo: migrations/undo/312_achievements.sql.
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
             'participant_email', 'session_copy', 'party_concierge', 'first_class_followups', 'achievements'];
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in ('
    || (select string_agg(distinct quote_literal(k), ', ') from unnest(keys) as k) || '))';
end $$;

insert into crm_feature_flags (key, enabled, note) values
  ('achievements', false, 'LVLUP badges in the families'' app and the staff Badges page. Off until the owner turns it on.')
on conflict (key) do nothing;

create table if not exists member_achievements (
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null references members (id) on delete cascade,
  badge_key text not null,
  earned_on date not null,
  -- computed: worked out from classes, belts and events on file. awarded: given by an instructor.
  source text not null default 'computed',
  note text,
  awarded_by text,
  created_at timestamptz not null default now(),
  -- When the family first saw it. Null: the app still has a small celebration to show.
  seen_at timestamptz,
  removed_at timestamptz,
  removed_by text,
  remove_reason text,
  -- The reward that goes with the badge, when its badge has one. Null: not handed out yet.
  reward_state text,
  reward_text text,
  reward_by text,
  reward_at timestamptz,
  check (source in ('computed', 'awarded')),
  check (char_length(badge_key) between 2 and 40),
  check (note is null or char_length(note) <= 300),
  check (remove_reason is null or char_length(remove_reason) <= 300),
  check (reward_state is null or reward_state in ('given', 'skipped')),
  check (reward_text is null or char_length(reward_text) <= 200)
);

-- A student has a badge once. One that was taken back can be given again.
create unique index if not exists member_achievements_one_uidx
  on member_achievements (member_id, badge_key) where removed_at is null;
create index if not exists member_achievements_reward_idx
  on member_achievements (badge_key, earned_on) where removed_at is null;

create table if not exists member_achievement_stats (
  member_id uuid primary key references members (id) on delete cascade,
  stats jsonb not null default '{}'::jsonb,
  computed_at timestamptz not null default now()
);
create index if not exists member_achievement_stats_age_idx on member_achievement_stats (computed_at);

create table if not exists achievement_rewards (
  badge_key text primary key,
  reward text not null default '',
  is_on boolean not null default false,
  -- Only a badge earned on this day or later comes with the reward. Null: every student who ever earned it.
  from_day date,
  updated_by text,
  updated_at timestamptz not null default now(),
  check (char_length(badge_key) between 2 and 40),
  check (char_length(reward) <= 200)
);

-- Only the CRM's own login reads these. Closed to the public roles, like every other table.
alter table member_achievements enable row level security;
alter table member_achievement_stats enable row level security;
alter table achievement_rewards enable row level security;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on table member_achievements, member_achievement_stats, achievement_rewards from anon, authenticated';
  end if;
end $$;
