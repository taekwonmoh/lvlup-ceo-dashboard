-- FILE 9. Migration 202_extend_classes.sql
-- Paste this whole file into the Supabase SQL editor of the production CRM and press Run.
-- All of it is saved, or nothing. Safe to run a second time. It charges nobody and sends nothing.
-- Weekly classes that keep themselves on the calendar. It starts off at every school.
begin;
set local role crm_owner;
-- Give up instead of making the live CRM wait. If it says "lock timeout", run the file again.
set local lock_timeout = '8s';
set local statement_timeout = '120s';
do $guard$
begin
  if not exists (select 1 from schema_migrations where name = '201_desk_new_card.sql') then
    raise exception 'STOP. 201_desk_new_card.sql is not in yet. Run the files in order.';
  end if;
end $guard$;

-- migration:start
-- Weekly classes can keep themselves on the calendar. One switch for each school.
--
-- Numbered 202. Additive and idempotent. Safe to re-run, and safe to apply while the Worker
-- from before it is live: that Worker neither reads nor writes it.
-- Off at every school until a lead turns it on in Schedule, Weekly classes. It sends nothing,
-- books nobody, and changes no class that is on the calendar now.
-- Undo: migrations/undo/202_extend_classes.sql.

alter table locations add column if not exists extend_classes_on boolean not null default false;

comment on column locations.extend_classes_on is
  'Set in Schedule, Weekly classes. Every morning, weekly classes at this school with no last day are put on the calendar 8 weeks ahead.';
-- migration:end

insert into schema_migrations (name) values ('202_extend_classes.sql') on conflict (name) do nothing;
commit;
select 'File 9 is saved. Go on with 10-check.sql.' as result;
