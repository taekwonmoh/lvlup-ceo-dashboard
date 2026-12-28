-- Undo 254. Put the Worker from before it back first, or turn lesson_alerts off and wait 10 minutes.
-- It stops when the switch is on. It takes away the instructors' mobile numbers, what they were told,
-- and the switch. The message log keeps its rows, and keeps the lesson_alert name if one was sent.

do $$
declare
  part record;
  names text[];
  def text;
begin
  if exists (select 1 from crm_feature_flags where key = 'lesson_alerts' and enabled) then
    raise exception 'Keep 254. lesson_alerts is on. Turn it off first.';
  end if;
  delete from crm_feature_flags where key = 'lesson_alerts';
  for part in select * from (values
      ('crm_feature_flags', 'key', 'crm_feature_flags_key_check', 'lesson_alerts'),
      ('outbound_message_log', 'kind', 'outbound_message_log_kind_check', 'lesson_alert')
    ) as v(tbl, col, chk, added)
  loop
    execute format('select coalesce(array_agg(distinct %I::text), ''{}'') from %I', part.col, part.tbl) into names;
    select pg_get_constraintdef(c.oid) into def
      from pg_constraint c
      join pg_class t on t.oid = c.conrelid
     where t.relname = part.tbl
       and t.relnamespace = 'public'::regnamespace
       and c.conname = part.chk;
    if def is null or part.added = any (names) then continue; end if;
    names := array(select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1]);
    names := array(select distinct k from unnest(names) as k where k <> part.added order by 1);
    execute format('alter table %I drop constraint %I', part.tbl, part.chk);
    execute format('alter table %I add constraint %I check (%I in (%s))', part.tbl, part.chk, part.col,
      (select string_agg(quote_literal(k), ', ' order by k) from unnest(names) as k));
  end loop;
end $$;

drop index if exists audit_log_moved_off_idx;
drop table if exists lesson_alert_outbox;
drop table if exists lesson_alert_state;
drop table if exists lesson_alert_settings;
drop table if exists instructor_alert_contacts;

delete from schema_migrations where name = '254_lesson_alerts.sql';
