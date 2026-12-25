-- A student with two plans on two memberships is billed for both. Sometimes that is right
-- (two programs) and sometimes an old plan was never stopped. The morning run asks a person
-- once, and this is where the answer "both are right" is kept.
--
-- Numbered 180. Additive and idempotent. Safe to apply before the new Worker, which is the
-- only thing that reads it. Charges nothing and changes no bill.

create table if not exists billing_second_plans_ok (
  schedule_id uuid not null references imported_billing_schedules (id) on delete cascade,
  other_schedule_id uuid not null references imported_billing_schedules (id) on delete cascade,
  approved_by text not null,
  approved_at timestamptz not null default now(),
  note text check (note is null or char_length(note) <= 300),
  primary key (schedule_id, other_schedule_id),
  check (schedule_id < other_schedule_id)
);
create index if not exists billing_second_plans_ok_other_idx on billing_second_plans_ok (other_schedule_id);
comment on table billing_second_plans_ok is
  'Two billing schedules a person said are both right for the same student. The smaller id is first.';

alter table billing_second_plans_ok enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on billing_second_plans_ok from anon, authenticated';
  end if;
end $$;
