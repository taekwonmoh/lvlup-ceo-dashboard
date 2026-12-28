-- Split payments: two payers for one student's tuition, each charged for their own share.
--
-- recurring_billing_items stays one row for each bill. A bill that is split has the status
-- 'split' and one or two rows in recurring_billing_shares, which are charged one by one.
-- manual_payments is still the record of the money: each share has its own payment there.
--
-- Idempotent, and safe to apply while the Worker from before it is live. It adds tables and
-- empty columns, allows one more status, lets a payer's own card have no family, adds one check
-- that only matters to a family with a split, and adds the switch split_payments, off. While the
-- switch is off nobody sees any of this and no split can be saved. Turns nothing on, sends
-- nothing, and charges nothing. undo/263_split_payments.sql takes it back while no split exists.

-- ---------------------------------------------------------------------------
-- 1. The terms. A change never edits a row: it closes this one and adds the next.
-- ---------------------------------------------------------------------------

create table if not exists payment_splits (
  id uuid primary key default gen_random_uuid(),
  family_id uuid not null references families (id),
  member_id uuid references members (id),
  location_id text not null references locations (id),
  share_kind text not null check (share_kind in ('percent', 'fixed')),
  first_percent integer check (first_percent between 0 and 100),
  fixed_slot smallint check (fixed_slot in (1, 2)),
  fixed_cents integer check (fixed_cents > 0),
  start_on date not null,
  ends_on date,
  replaces_id uuid references payment_splits (id),
  after_end text check (after_end in ('replaced', 'one_family_bill')),
  after_end_by text,
  after_end_at timestamptz,
  other_bills_guardian_id uuid references guardians (id),
  whole_bill_guardian_id uuid references guardians (id),
  whole_bill_profile_id uuid references payment_profiles (id),
  whole_bill_agreed_on date,
  whole_bill_recorded_by text,
  moved jsonb not null default '{}'::jsonb,
  created_by text not null,
  created_at timestamptz not null default now(),
  ended_by text,
  ended_at timestamptz,
  constraint payment_splits_percent_chk check ((share_kind = 'percent') = (first_percent is not null)),
  constraint payment_splits_fixed_chk check ((share_kind = 'fixed') = (fixed_slot is not null and fixed_cents is not null)),
  constraint payment_splits_dates_chk check (ends_on is null or ends_on >= start_on),
  constraint payment_splits_whole_bill_chk check ((whole_bill_profile_id is null) = (whole_bill_guardian_id is null)
    and (whole_bill_profile_id is null or (whole_bill_agreed_on is not null and whole_bill_recorded_by is not null)))
);
create unique index if not exists payment_splits_open_uidx
  on payment_splits (family_id, coalesce(member_id, '00000000-0000-0000-0000-000000000000'::uuid)) where ends_on is null;
create index if not exists payment_splits_family_idx on payment_splits (family_id);
create index if not exists payment_splits_member_idx on payment_splits (member_id) where member_id is not null;

comment on table payment_splits is
  'How two payers share the tuition of one student, or of every student of the family. Bills already open keep the terms they were opened with.';
comment on column payment_splits.member_id is 'Null: every student of the family.';
comment on column payment_splits.first_percent is 'What payer 1 pays. Payer 2 pays the rest.';
comment on column payment_splits.start_on is 'The first bill date it covers.';
comment on column payment_splits.ends_on is 'The first bill date it does not cover.';
comment on column payment_splits.moved is
  'By membership: the start or end after its bill was moved to an earlier day, so the same bill stays the first one in, or out. Empty: the dates above.';
comment on column payment_splits.after_end is
  'Null after an end: nothing is billed until staff say who pays. replaced: other terms took over. one_family_bill: billed like any other family again.';
comment on column payment_splits.other_bills_guardian_id is
  'Whose saved methods pay the bills of this family that are not split. Null: nobody has said, so no method that belongs to a payer is used for them.';
comment on column payment_splits.whole_bill_guardian_id is
  'With one_family_bill: who agreed to pay the whole price, with which method. Null: paid by hand.';

create table if not exists payment_split_payers (
  split_id uuid not null references payment_splits (id),
  slot smallint not null check (slot in (1, 2)),
  guardian_id uuid not null references guardians (id),
  pays_by_hand boolean not null default false,
  primary key (split_id, slot),
  unique (split_id, guardian_id)
);
create index if not exists payment_split_payers_guardian_idx on payment_split_payers (guardian_id);

-- ---------------------------------------------------------------------------
-- 2. Who agreed to what. Rows are added, never rewritten. revoked_* and date_told_* are filled in once.
-- ---------------------------------------------------------------------------

create table if not exists split_agreements (
  id uuid primary key default gen_random_uuid(),
  split_id uuid not null,
  slot smallint not null,
  guardian_id uuid not null references guardians (id),
  terms jsonb not null check (jsonb_typeof(terms) = 'array'),
  wording_version text not null,
  wording text not null,
  payment_profile_id uuid references payment_profiles (id),
  method_label text not null default '',
  how text not null check (how in ('portal', 'setup_link', 'staff_in_person')),
  recorded_by text not null,
  agreed_on date not null,
  first_charge_on date,
  date_told_at timestamptz,
  date_told_by text,
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  revoked_by text,
  revoked_reason text,
  foreign key (split_id, slot) references payment_split_payers (split_id, slot)
);
create index if not exists split_agreements_payer_idx on split_agreements (split_id, slot, created_at desc);

comment on table split_agreements is
  'A payer said yes to being charged their share. Without one, that share is due by hand and nothing is charged.';
comment on column split_agreements.terms is
  '[{membershipId, cadence, from, priceCents, shareCents}], one entry for each price known then.';
comment on column split_agreements.wording is 'The sentence next to the tick, as it was shown.';
comment on column split_agreements.first_charge_on is
  'The first charge date the payer was told. Null: they were told the school will confirm it, so nothing is charged yet.';

-- ---------------------------------------------------------------------------
-- 3. The link in the setup email, and what happened to each email.
-- ---------------------------------------------------------------------------

create table if not exists split_setup_links (
  id uuid primary key default gen_random_uuid(),
  split_id uuid not null,
  slot smallint not null,
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  sent_to text,
  send_status text check (send_status in ('sent', 'not_sent')),
  send_reason text,
  outbound_key text unique,
  created_by text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  opened_at timestamptz,
  used_at timestamptz,
  revoked_at timestamptz,
  foreign key (split_id, slot) references payment_split_payers (split_id, slot)
);
create index if not exists split_setup_links_payer_idx on split_setup_links (split_id, slot, created_at desc);

comment on column split_setup_links.token_hash is 'sha256 of the link. The link itself is never saved.';
comment on column split_setup_links.sent_to is 'Null: staff copied the link instead.';

-- ---------------------------------------------------------------------------
-- 4. Whose card or bank account it is. No row: nobody has said.
-- ---------------------------------------------------------------------------

-- A payer's own new card has an owner and no family, so nothing that looks cards up by family finds it.
alter table payment_profiles alter column family_id drop not null;

create table if not exists payer_payment_methods (
  payment_profile_id uuid not null references payment_profiles (id),
  family_id uuid not null references families (id),
  guardian_id uuid not null references guardians (id),
  is_default boolean not null default false,
  assigned_by text not null,
  assigned_at timestamptz not null default now(),
  primary key (payment_profile_id, family_id)
);
create index if not exists payer_payment_methods_guardian_idx on payer_payment_methods (guardian_id, family_id);

comment on table payer_payment_methods is
  'Which payer of a family a saved method belongs to. The other payer never sees it and it never pays the other share.';
comment on column payer_payment_methods.assigned_by is '''payer'', or the staff email.';

-- ---------------------------------------------------------------------------
-- 5. Each payer''s part of one bill.
-- ---------------------------------------------------------------------------

create table if not exists recurring_billing_shares (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null references recurring_billing_items (id),
  split_id uuid not null references payment_splits (id),
  slot smallint not null check (slot in (1, 2)),
  guardian_id uuid not null references guardians (id),
  mode text not null check (mode in ('auto', 'hand')),
  amount_cents integer not null check (amount_cents > 0),
  paid_cents integer not null default 0,
  fee_cents integer not null default 0 check (fee_cents >= 0),
  total_cents integer not null default 0 check (total_cents >= 0),
  status text not null check (status in ('due', 'planned', 'paid', 'declined', 'error', 'unconfirmed', 'waived')),
  reason text,
  needs_staff boolean not null default false,
  attempt_count integer not null default 0 check (attempt_count between 0 and 9),
  attempted_at timestamptz,
  first_failed_on date,
  retry_on date,
  payment_profile_id uuid references payment_profiles (id),
  method_label text,
  claim_key text not null unique,
  gateway_transaction_id text,
  resolved_by text,
  resolved_at timestamptz,
  resolution_note text check (char_length(coalesce(resolution_note, '')) <= 300),
  stopped_payment_ref uuid,
  notification_status text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint recurring_billing_shares_paid_chk check (paid_cents between 0 and amount_cents),
  constraint recurring_billing_shares_done_chk check (status <> 'paid' or paid_cents = amount_cents),
  unique (item_id, slot)
);
create index if not exists recurring_billing_shares_open_idx
  on recurring_billing_shares (status, created_at) where status not in ('paid', 'waived');
create index if not exists recurring_billing_shares_trans_idx
  on recurring_billing_shares (gateway_transaction_id) where gateway_transaction_id is not null;
create index if not exists recurring_billing_shares_guardian_idx on recurring_billing_shares (guardian_id);

comment on table recurring_billing_shares is
  'One payer''s part of a split bill. The parts add up to recurring_billing_items.amount_cents. A share of $0 has no row.';
comment on column recurring_billing_shares.mode is
  'Fixed when the bill opens. hand: the run never charges it by itself.';
comment on column recurring_billing_shares.paid_cents is 'Collected so far, before the card fee.';
comment on column recurring_billing_shares.stopped_payment_ref is 'The payment under this claim key was stopped at Authorize.net, so it does not pay this share.';
comment on column recurring_billing_shares.notification_status is 'What became of this payer''s own receipt email, for a parent who asked for receipts.';
comment on column recurring_billing_shares.claim_key is 'recurring:{schedule}:{bill date}:{slot}. The same key is on its payment.';

-- Takes the place of the list from 171, with 'split' added. A split bill has live_claim, so every Worker sees its month as dealt with.
alter table recurring_billing_items drop constraint if exists recurring_billing_items_status_check;
alter table recurring_billing_items drop constraint if exists recurring_items_status_or_split_check;
alter table recurring_billing_items add constraint recurring_items_status_or_split_check check (status in (
  'planned', 'charged', 'declined', 'skipped', 'missing_profile', 'error', 'unconfirmed', 'settled', 'waived', 'split'
));

-- ---------------------------------------------------------------------------
-- 6. Who paid, and other small columns. All empty, and the older Worker reads none of them.
-- ---------------------------------------------------------------------------

alter table manual_payments add column if not exists payer_guardian_id uuid references guardians (id);
alter table recurring_billing_items add column if not exists payer_guardian_id uuid references guardians (id);
alter table manual_payments add column if not exists billing_share_id uuid references recurring_billing_shares (id);
alter table manual_payments add column if not exists split_covers text check (split_covers in ('own', 'both'));
alter table pro_shop_orders add column if not exists payer_guardian_id uuid references guardians (id);
alter table event_orders add column if not exists payer_guardian_id uuid references guardians (id);
alter table message_threads add column if not exists guardian_id uuid references guardians (id);
alter table member_contacts add column if not exists added_by_guardian_id uuid references guardians (id);
alter table view_as_sessions add column if not exists guardian_id uuid references guardians (id);
alter table guardians add column if not exists second_contact_moved_to uuid references guardians (id);
create index if not exists manual_payments_payer_idx on manual_payments (payer_guardian_id) where payer_guardian_id is not null;
create index if not exists manual_payments_share_idx on manual_payments (billing_share_id) where billing_share_id is not null;

comment on column manual_payments.payer_guardian_id is
  'The parent who paid, when the family has two payers. Null: nobody said, so neither payer is shown it.';
comment on column manual_payments.split_covers is
  'What staff said a tuition payment of one of two payers is for. own: only that parent''s shares, this month and later. both: the whole bill, for both parents. Null: nobody was asked.';
comment on column recurring_billing_items.payer_guardian_id is
  'Whose card a whole bill was last sent to, when the family has or had two payers. The card can be removed before the answer comes.';
comment on column event_orders.payer_guardian_id is
  'The parent who signed in and paid, when two parents pay for the family. The other parent sees the sign-up and not the payment.';
comment on column guardians.second_contact_moved_to is
  'The second email and phone on this record became this guardian. A load from GymDesk does not put them back.';

-- ---------------------------------------------------------------------------
-- 7. The last guard. Nothing may claim the whole bill while a split covers it, or while an
-- ended split waits for staff to say who pays. 23505 is what every Worker already reads as
-- "somebody else has this bill", so it leaves the bill alone.
-- ---------------------------------------------------------------------------

create or replace function refuse_whole_bill_when_split() returns trigger
language plpgsql set search_path = public, pg_temp as $f$
begin
  -- For each student, only their newest terms count. This is splitFor() in split-terms.ts.
  if new.live_claim and new.status = 'planned' and exists (
    select 1 from memberships ms join membership_members mm on mm.membership_id = ms.id
     cross join lateral (
       select coalesce((s.moved->ms.id::text->>'end')::date, s.ends_on) as ends_on, s.after_end from payment_splits s
        where s.family_id = ms.family_id and (s.member_id is null or s.member_id = mm.member_id)
          and coalesce((s.moved->ms.id::text->>'start')::date, s.start_on) <= new.bill_date
        order by s.start_on desc, s.created_at desc limit 1) s
     where ms.id = new.membership_id and (s.ends_on is null or new.bill_date < s.ends_on or s.after_end is null)) then
    raise exception 'This bill is split between two payers.' using errcode = 'unique_violation';
  end if;
  if tg_op = 'UPDATE' and old.status = 'split' and new.status <> 'split' and exists (
    select 1 from recurring_billing_shares x where x.item_id = new.id and x.status not in ('paid', 'waived')) then
    raise exception 'This bill still has an unpaid share.' using errcode = 'unique_violation';
  end if;
  -- A bill with shares stays a split bill. As a whole one it could be charged to one payer.
  if tg_op = 'UPDATE' and new.status not in ('split', 'settled', 'waived') and exists (
    select 1 from recurring_billing_shares x where x.item_id = new.id) then
    raise exception 'This bill has shares.' using errcode = 'unique_violation';
  end if;
  return new;
end $f$;

drop trigger if exists recurring_items_split_guard on recurring_billing_items;
create trigger recurring_items_split_guard before insert or update of status, live_claim on recurring_billing_items
  for each row execute function refuse_whole_bill_when_split();

-- ---------------------------------------------------------------------------
-- 8. The switch, off. It adds one name to the list of switches and keeps every other one.
-- ---------------------------------------------------------------------------

do $$
declare
  def text;
  keys text[] := array[
    'split_payments', 'profile_edit', 'member_self_edit', 'public_enroll_checkout', 'waiver_easy_sign', 'bot_access', 'html_newsletter',
    'participant_email', 'session_copy', 'party_concierge', 'first_class_followups', 'newsletter_studio'
  ];
  quoted text;
begin
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags' and t.relnamespace = 'public'::regnamespace and c.conname = 'crm_feature_flags_key_check';
  if def is not null then keys := keys || array(select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1]); end if;
  keys := keys || coalesce((select array_agg(key) from crm_feature_flags), '{}');
  select string_agg(distinct quote_literal(k), ', ') into quoted from unnest(keys) as k;
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in (' || quoted || '))';
end $$;

insert into crm_feature_flags (key, enabled, note) values
  ('split_payments', false, 'Split payments between two parents stay off until the owner turns them on.')
on conflict (key) do nothing;

alter table payment_splits enable row level security;
alter table payment_split_payers enable row level security;
alter table split_agreements enable row level security;
alter table split_setup_links enable row level security;
alter table payer_payment_methods enable row level security;
alter table recurring_billing_shares enable row level security;

revoke all on function refuse_whole_bill_when_split() from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon')
     and exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on table payment_splits, payment_split_payers, split_agreements, split_setup_links, payer_payment_methods, recurring_billing_shares from anon, authenticated';
    execute 'revoke all on function refuse_whole_bill_when_split() from anon, authenticated';
  end if;
end $$;
