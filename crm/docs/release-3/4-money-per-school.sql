-- FILE 4. Migration 190_money_per_school.sql
-- Paste this whole file into the Supabase SQL editor of the production CRM and press Run.
-- All of it is saved, or nothing. Safe to run a second time. It charges nobody and sends nothing.
-- Payments, school by school. Everybody keeps what they have today.
begin;
set local role crm_owner;
-- Give up instead of making the live CRM wait. If it says "lock timeout", run the file again.
set local lock_timeout = '8s';
set local statement_timeout = '120s';
do $guard$
begin
  if not exists (select 1 from schema_migrations where name = '188_free_class_booking.sql') then
    raise exception 'STOP. 188_free_class_booking.sql is not in yet. Run the files in order.';
  end if;
end $guard$;

-- migration:start
-- Money per school: whether a person's payments, billing, register, payroll, and
-- report switches reach each of their schools.
--
-- Numbered 190. Additive. Everyone keeps exactly what they have today, because the
-- choice starts on for every school a person already has. An owner turns it off for
-- one school on the staff access screen. The switches in migration 140 still decide
-- which money pages a person has; this only decides at which schools.
--
-- An owner with no listed schools has no rows here and still sees every school.

alter table staff_location_grants
  add column if not exists money_access boolean not null default true;

comment on column staff_location_grants.money_access is
  'Off: this person works at the school but sees no payments, tuition, revenue, or reports there.';
-- migration:end

insert into schema_migrations (name) values ('190_money_per_school.sql') on conflict (name) do nothing;
commit;
select 'File 4 is saved. Go on with file 5.' as result;
