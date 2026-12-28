-- Family referral links. When a new student's first tuition payment goes through, the family that
-- sent them gets one tuition payment free (two when they pay every 2 weeks).
--
-- Numbered 256. Additive and idempotent. Safe to re-run, and a re-run never undoes an owner's change.
-- Safe to apply before the new Worker: the one that is live reads and writes none of this.
-- Charges nothing, changes no bill, and sends nothing. The switch starts off.

-- ---------------------------------------------------------------------------
-- The switch. One for the business, because the two families can be at different schools.
-- Widen, never narrow: a name the check already allows stays allowed, with or without a saved row.
-- ---------------------------------------------------------------------------
do $$
declare
  keys text[];
  def text;
  quoted text;
begin
  select coalesce(array_agg(distinct key), '{}') into keys from crm_feature_flags;
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  if def is not null then
    keys := keys || array(select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1]);
  end if;
  select array_agg(distinct k) into keys from unnest(array['family_referrals'] || keys) as k;
  select string_agg(quote_literal(k), ', ' order by k) into quoted from unnest(keys) as k;
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in (' || quoted || '))';
end $$;

insert into crm_feature_flags (key, enabled, note) values
  ('family_referrals', false, 'Family referral links stay off until an owner turns them on under Memberships.')
on conflict (key) do nothing;

-- One row. starts_at is set each time an owner turns it on, and cleared when it is turned off, so
-- nothing from before that moment, or from a time it was off, can earn anything by itself.
create table if not exists family_referral_settings (
  id integer primary key default 1 check (id = 1),
  starts_at timestamptz,
  -- A new family that enrolls up to this day may already be counted in the Holiday Referral Contest. Staff say so.
  contest_until date default '2027-01-31',
  bank_wait_days integer not null default 7 check (bank_wait_days between 1 and 60),
  check_wait_days integer not null default 10 check (check_wait_days between 1 and 60),
  -- The email "You earned a free tuition payment" goes out for rewards earned from this moment on. Empty means off, and no screen sets it.
  email_from timestamptz,
  updated_by text,
  updated_at timestamptz not null default now()
);

-- The list of account emails learns that one, and keeps every name it had. The older Worker never writes it.
do $$
declare
  kinds text[];
  def text;
  quoted text;
begin
  select pg_get_constraintdef(c.oid) into def from pg_constraint c
   where c.conrelid = 'public.transactional_messages'::regclass and c.conname = 'transactional_messages_kind_check';
  if def is null or position('''referral_reward''' in def) > 0 then return; end if;
  kinds := array(select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1]) || array['referral_reward'];
  select string_agg(quote_literal(k), ', ' order by k) into quoted from (select distinct unnest(kinds) as k) x;
  execute 'alter table transactional_messages drop constraint if exists transactional_messages_kind_check';
  execute 'alter table transactional_messages add ' || 'constraint transactional_messages_kind_check check (kind in (' || quoted || '))';
end $$;

insert into family_referral_settings (id, updated_by) values (1, 'migration 256') on conflict (id) do nothing;

comment on table family_referral_settings is
  'Family referral links. On only when the family_referrals switch is on and starts_at is set, which only the owner screen does.';

-- ---------------------------------------------------------------------------
-- One reward per new family, ever. It counts payments, never dollars.
-- ---------------------------------------------------------------------------
create table if not exists family_referral_awards (
  id uuid primary key default gen_random_uuid(),
  referral_id uuid unique references referrals (id),
  -- Null only while two families may have sent them, so staff have to say.
  referrer_family_id uuid references families (id),
  new_family_id uuid not null references families (id),
  new_member_id uuid references members (id),
  -- The school the new student joined.
  location_id text not null references locations (id),
  status text not null default 'waiting' check (status in ('waiting', 'check', 'earned', 'placed', 'used', 'taken_back', 'declined')),
  -- Why it needs a person, was taken back, or was declined.
  reason text,
  -- Something to tell staff about a reward that is already used. Cleared when they have seen it.
  look text,
  source text not null check (source in ('link', 'staff')),
  -- The day the link was first used, or staff said who sent them. A membership from before it is not a new one.
  sent_on date not null,
  first_payment_ref text,
  -- Every payment that closed the first bill. Two parents can each pay a part.
  first_payment_refs text[] not null default '{}',
  first_paid_on date,
  clears_on date,
  -- 1, or 2 every 2 weeks, or 4 every week. Worked out again while the family still has some to come.
  payments_count integer check (payments_count between 1 and 4),
  -- Staff chose which student's payments are free.
  chosen_schedule_id uuid references imported_billing_schedules (id),
  -- What staff are asked now, and what they already said yes to. A yes is only for that one question: each names
  -- the payment or the other family it is about, such as same_card:FAMILY. Who said it is in family_referral_changes.
  question text,
  answered text[] not null default '{}',
  decided_by text,
  decided_at timestamptz,
  earned_at timestamptz,
  created_by text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint family_referral_awards_two_families_chk check (referrer_family_id is null or referrer_family_id <> new_family_id),
  constraint family_referral_awards_referrer_chk check (referrer_family_id is not null or status in ('check', 'declined'))
);

create unique index if not exists family_referral_awards_new_family_uidx on family_referral_awards (new_family_id) where status <> 'declined';
create index if not exists family_referral_awards_referrer_idx on family_referral_awards (referrer_family_id, status);
create index if not exists family_referral_awards_status_idx on family_referral_awards (status, location_id);

comment on table family_referral_awards is
  'Family referral links: one row per new family. waiting: their first tuition payment has not gone through. check: staff have to look. earned: a free payment is owed and no bill is chosen yet. placed: it is on a bill. used, taken_back, declined.';

-- Each free payment, and the bill it is on. The money itself is an ordinary tuition credit for the whole bill.
create table if not exists family_referral_payments (
  id uuid primary key default gen_random_uuid(),
  award_id uuid not null references family_referral_awards (id),
  slot integer not null check (slot between 1 and 4),
  schedule_id uuid not null references imported_billing_schedules (id),
  due_on date not null,
  cents integer not null check (cents > 0),
  -- One of how many: 1 of 1, 1 of 2 every 2 weeks, or 1 of 4 every week. What is left counts from this when the family pays another way.
  part_of integer not null default 1 check (part_of in (1, 2, 4)),
  credit_id uuid not null unique references tuition_credits (id),
  state text not null default 'placed' check (state in ('placed', 'used', 'canceled')),
  why text,
  used_on date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists family_referral_payments_slot_uidx on family_referral_payments (award_id, slot) where state <> 'canceled';
create unique index if not exists family_referral_payments_bill_uidx on family_referral_payments (schedule_id, due_on) where state <> 'canceled';

comment on table family_referral_payments is
  'Which tuition payment is free because of a referral. credit_id is the ordinary tuition credit that pays it.';

-- Who changed what, and why. Rows are only added.
create table if not exists family_referral_changes (
  id uuid primary key default gen_random_uuid(),
  award_id uuid references family_referral_awards (id),
  lead_id uuid references leads (id),
  family_id uuid references families (id),
  action text not null,
  before jsonb not null default '{}'::jsonb,
  after jsonb not null default '{}'::jsonb,
  why text not null default '' check (char_length(why) <= 300),
  by_email text not null,
  created_at timestamptz not null default now()
);

create index if not exists family_referral_changes_award_idx on family_referral_changes (award_id, created_at);
create index if not exists family_referral_changes_lead_idx on family_referral_changes (lead_id, created_at) where lead_id is not null;

alter table family_referral_settings enable row level security;
alter table family_referral_awards enable row level security;
alter table family_referral_payments enable row level security;
alter table family_referral_changes enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on family_referral_settings, family_referral_awards, family_referral_payments, family_referral_changes from anon, authenticated';
  end if;
end $$;
