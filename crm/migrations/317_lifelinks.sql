-- 317: LVLUP LifeLinks. One switch, off, and one new table.
--
-- lifelinks: a family nominates one of its own LVLUP students for something good the student did in the
-- community, at home, at school or work, or at a tournament. It takes the place of the paper nomination
-- form. Staff can also enter one at the desk. Staff approve or decline it. An approved nomination means a
-- LifeLink clip for the student's belt, and staff mark it when the clip was handed out. Until the switch
-- is on the Worker answers that it is not on, nothing is saved, and no page shows. The Worker that is live
-- today does not know the name and runs with it.
--
--   lifelink_nominations   one row for each nomination: the student, the category, the reason, who sent it,
--                          where it stands, and who approved, declined or handed out the clip, and when.
--
-- Additive: no existing table or column changes. Nothing is charged, nothing is discounted, and nothing
-- is sent to anybody.
-- The list of switch names only grows, so this file can run before or after any other file that adds
-- a switch, and it can run twice.
-- Undo: migrations/undo/317_lifelinks.sql.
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
             'participant_email', 'session_copy', 'party_concierge', 'first_class_followups', 'achievements', 'lifelinks'];
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in ('
    || (select string_agg(distinct quote_literal(k), ', ') from unnest(keys) as k) || '))';
end $$;

insert into crm_feature_flags (key, enabled, note) values
  ('lifelinks', false, 'LVLUP LifeLinks: nominations in the families'' app and the staff LifeLinks page. Off until the owner turns it on.')
on conflict (key) do nothing;

create table if not exists lifelink_nominations (
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null references members (id) on delete cascade,
  -- The four on the paper form: community (gold), home (green), school_work (red), tourney (purple).
  category text not null,
  reason text not null,
  -- family: sent from the families' app. desk: written down by staff at the school.
  source text not null default 'family',
  -- The sign-in that sent it: a parent's or a student's email, or the staff login at the desk.
  nominated_by text,
  -- waiting: nobody has answered. approved: a clip is waiting at the school. handed_out: the student has
  -- the clip. declined: not this time.
  status text not null default 'waiting',
  decided_by text,
  decided_at timestamptz,
  -- For staff only. The family never reads it.
  decline_note text,
  handed_by text,
  handed_at timestamptz,
  created_at timestamptz not null default now(),
  check (category in ('community', 'home', 'school_work', 'tourney')),
  check (char_length(reason) between 1 and 600),
  check (source in ('family', 'desk')),
  check (status in ('waiting', 'approved', 'declined', 'handed_out')),
  check (decline_note is null or char_length(decline_note) <= 300),
  -- An answer has a name and a time, and a nomination nobody answered has neither.
  check ((status = 'waiting') = (decided_at is null)),
  check ((status = 'handed_out') = (handed_at is not null))
);

-- A student's own list, newest first, and the count of those still waiting.
create index if not exists lifelink_nominations_member_idx on lifelink_nominations (member_id, created_at desc);
-- The staff lists: waiting, and clips to hand out.
create index if not exists lifelink_nominations_open_idx on lifelink_nominations (status, created_at) where status in ('waiting', 'approved');

-- Only the CRM's own login reads this. Closed to the public roles, like every other table.
alter table lifelink_nominations enable row level security;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on table lifelink_nominations from anon, authenticated';
  end if;
end $$;
