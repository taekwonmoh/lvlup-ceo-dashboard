-- UNDO of file 5. Only when going back. Takes the 12 new Verona first class series and their classes away. It stops when a family is booked in one of them.
-- The old series stay ended, and the old classes stay canceled.
begin;
set local role crm_owner;
set local lock_timeout = '8s';
set local statement_timeout = '120s';
do $$
declare
  n int;
begin
  select count(*) into n from bookings b join class_sessions s on s.id = b.session_id join class_templates t on t.id = s.template_id
   where t.location_id = 'verona' and t.trial_open and t.active and t.starts_on = '2027-01-02';
  if n > 0 then raise exception 'STOP: % bookings are in the new Verona first classes. Turn Verona off in Settings, Free classes, and call those families first.', n; end if;
  select count(*) into n from class_templates where location_id = 'verona' and trial_open and active and starts_on = '2027-01-02';
  if n not in (0, 12) then raise exception 'STOP: % series found. Expected 12.', n; end if;
  delete from class_sessions where template_id in (select id from class_templates where location_id = 'verona' and trial_open and active and starts_on = '2027-01-02');
  delete from class_templates where location_id = 'verona' and trial_open and active and starts_on = '2027-01-02';
  raise notice 'OK: % series taken away.', n;
end $$;
commit;
select 'The new Verona first classes are gone.' as result;
