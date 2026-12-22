-- GymDesk-style membership holds: proration, hold fee, and indefinite windows.
-- Additive only. Local tests apply this through crm/src/migrate.ts.
-- Do NOT apply this file to a live database. Do NOT deploy.
-- Nothing here charges a card, opens a gateway, or sends a message.

alter table membership_freezes add column if not exists hold_fee_cents integer not null default 0;
alter table membership_freezes add column if not exists indefinite boolean not null default false;
alter table membership_freezes add column if not exists billing_mode text not null default 'keep_day_prorate';
alter table membership_freezes add column if not exists apply_credit boolean not null default true;
alter table membership_freezes add column if not exists extend_membership boolean not null default true;
alter table membership_freezes add column if not exists remove_bookings_in_window boolean not null default true;
alter table membership_freezes add column if not exists next_bill_before date;
alter table membership_freezes add column if not exists next_bill_after date;
alter table membership_freezes add column if not exists prepaid_extension_days integer not null default 0;
alter table membership_freezes add column if not exists proration_credit_cents integer not null default 0;
alter table membership_freezes add column if not exists resume_proration_cents integer not null default 0;
alter table membership_freezes add column if not exists checkin_override boolean not null default false;
alter table membership_freezes add column if not exists updated_by text;

alter table membership_freezes drop constraint if exists membership_freezes_billing_mode_chk;
alter table membership_freezes add constraint membership_freezes_billing_mode_chk
  check (billing_mode in ('keep_day_prorate', 'shift'));

alter table membership_freezes drop constraint if exists membership_freezes_hold_fee_chk;
alter table membership_freezes add constraint membership_freezes_hold_fee_chk
  check (hold_fee_cents >= 0 and hold_fee_cents <= 100000);

alter table membership_freezes alter column end_on drop not null;

do $$
declare r record;
begin
  for r in
    select con.conname
      from pg_constraint con
     where con.conrelid = 'public.membership_freezes'::regclass
       and con.contype = 'c'
       and pg_get_constraintdef(con.oid) ilike '%end_on%'
       and con.conname <> 'membership_freezes_billing_mode_chk'
       and con.conname <> 'membership_freezes_hold_fee_chk'
  loop
    execute format('alter table membership_freezes drop constraint %I', r.conname);
  end loop;
end $$;

alter table membership_freezes drop constraint if exists membership_freezes_end_range_chk;
alter table membership_freezes add constraint membership_freezes_end_range_chk
  check (end_on is null or end_on >= start_on);

alter table membership_freezes drop constraint if exists membership_freezes_indefinite_chk;
alter table membership_freezes add constraint membership_freezes_indefinite_chk
  check (indefinite = false or end_on is null);

comment on column membership_freezes.billing_mode is
  'keep_day_prorate keeps the original bill day and prorates the gap. shift moves next_bill_on forward by the hold length.';
comment on column membership_freezes.hold_fee_cents is
  'Optional monthly fee while the hold is active. 0 drafts nothing.';
comment on column membership_freezes.checkin_override is
  'Staff override that lets a frozen member check in and book. Default is blocked.';

alter table holds alter column end_on drop not null;

do $$
declare r record;
begin
  for r in
    select con.conname
      from pg_constraint con
     where con.conrelid = 'public.holds'::regclass
       and con.contype = 'c'
       and pg_get_constraintdef(con.oid) ilike '%end_on%'
  loop
    execute format('alter table holds drop constraint %I', r.conname);
  end loop;
end $$;

alter table holds drop constraint if exists holds_end_range_chk;
alter table holds add constraint holds_end_range_chk
  check (end_on is null or end_on >= start_on);

comment on column holds.end_on is
  'Last day of the hold, inclusive. Null means the hold is indefinite.';

alter table due_billing_lines add column if not exists line_kind text not null default 'tuition';
alter table due_billing_lines drop constraint if exists due_billing_lines_kind_chk;
alter table due_billing_lines add constraint due_billing_lines_kind_chk
  check (line_kind in ('tuition', 'hold_fee', 'proration'));

alter table due_billing_lines drop constraint if exists due_billing_lines_money_chk;
alter table due_billing_lines add constraint due_billing_lines_money_chk check (
  list_cents >= 0 and discount_cents >= 0 and fee_cents >= 0
  and (
    (line_kind = 'proration')
    or (tuition_cents >= 0 and total_cents >= 0)
  )
);

comment on column due_billing_lines.line_kind is
  'tuition is the regular draft. hold_fee is the optional monthly hold fee. proration is a resume charge or credit. Nothing in this column submits a charge.';
