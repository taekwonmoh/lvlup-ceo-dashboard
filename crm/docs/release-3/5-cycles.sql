-- FILE 5. Migration 192_cycles_2027.sql
-- Paste this whole file into the Supabase SQL editor of the production CRM and press Run.
-- All of it is saved, or nothing. Safe to run a second time. It charges nobody and sends nothing.
-- The five LVLUP cycles of 2027. Nothing on screen reads these rows today.
begin;
set local role crm_owner;
-- Give up instead of making the live CRM wait. If it says "lock timeout", run the file again.
set local lock_timeout = '8s';
set local statement_timeout = '120s';
do $guard$
begin
  if not exists (select 1 from schema_migrations where name = '190_money_per_school.sql') then
    raise exception 'STOP. 190_money_per_school.sql is not in yet. Run the files in order.';
  end if;
end $guard$;

-- migration:start
-- The owner's 2027 cycles: five of them, 9 to 11 weeks each.
--
-- Numbered 192. Migrations 184 to 191 belong to other branches.
-- Safe to run twice. Do not apply this file to a live database by hand.
--
-- The dates the CRM uses live in crm/ui/cycles.js. These tables are copies:
--   curriculum_cycles  nothing in the CRM reads it today. This keeps it from
--                      holding the old 2027 calendar of six 8-week cycles.
--   testing_cycles     the ATA promotion job looks up a test date here by id.
--                      It had no 2027 rows, so a 2027 id was refused.
--
-- test_from is the first belt-test day and test_on is the last.
-- Honesty (cycle 6 of 2026) tested December 18-19, 2026. Earlier 2026 rows stay
-- as they were. There is no Honesty cycle in 2027. The cycle that starts
-- December 20, 2027 has no life skill or test days yet, so it has no row.

alter table curriculum_cycles add column if not exists test_from date;
update curriculum_cycles set test_from = test_on where test_from is null;

comment on column curriculum_cycles.test_from is 'First belt-test day. test_on is the last.';

update curriculum_cycles set test_from = '2026-12-18', test_on = '2026-12-19'
 where start_on = '2026-10-19' and cycle_no = 6;

-- The old 2027 calendar, by its own start dates.
delete from curriculum_cycles
 where start_on in ('2026-12-14', '2027-02-08', '2027-04-05', '2027-05-31', '2027-07-26', '2027-09-20');

insert into curriculum_cycles (start_on, cycle_no, theme, motto, test_from, test_on) values
  ('2027-01-02', 1, 'Discipline', 'Do the right thing even when it is hard.', '2027-03-12', '2027-03-13'),
  ('2027-03-15', 2, 'Belief', 'Believe you can, then train like it.', '2027-05-21', '2027-05-22'),
  ('2027-05-24', 3, 'Communication', 'Say it clearly and listen all the way.', '2027-07-30', '2027-07-31'),
  ('2027-08-02', 4, 'Respect', 'Respect yourself, your partners, and the school.', '2027-10-01', '2027-10-02'),
  ('2027-10-04', 5, 'Self-Esteem', 'Know your worth and keep growing.', '2027-12-17', '2027-12-18')
on conflict (start_on) do update set
  cycle_no = excluded.cycle_no, theme = excluded.theme, motto = excluded.motto,
  test_from = excluded.test_from, test_on = excluded.test_on;

update testing_cycles set test_on = '2026-12-19' where id = '2026-c6';

insert into testing_cycles (id, name, test_on, status) values
  ('2027-c1', 'Cycle 1', '2027-03-13', 'upcoming'),
  ('2027-c2', 'Cycle 2', '2027-05-22', 'upcoming'),
  ('2027-c3', 'Cycle 3', '2027-07-31', 'upcoming'),
  ('2027-c4', 'Cycle 4', '2027-10-02', 'upcoming'),
  ('2027-c5', 'Cycle 5', '2027-12-18', 'upcoming')
on conflict (id) do update set test_on = excluded.test_on;

alter table curriculum_cycles enable row level security;
alter table testing_cycles enable row level security;
-- migration:end

insert into schema_migrations (name) values ('192_cycles_2027.sql') on conflict (name) do nothing;
commit;
select 'File 5 is saved. Go on with file 6.' as result;
