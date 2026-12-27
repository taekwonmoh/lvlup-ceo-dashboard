-- Takes back 224_gn_booking.sql. Not run by migrate: this folder is only for undoing by hand.
-- Undo 225 first. Then 224, then 223, then 222, then 221, then 220. It stops, and changes nothing, once anybody
-- paid, while booking is on, or after a price or the waiver was changed. Put the older Worker back first.

begin;
set local lock_timeout = '5s';

do $guard$
begin
  if exists (select 1 from gn_orders) then
    raise exception 'STOP: families have paid. The payments and their places must be kept.';
  end if;
  if exists (select 1 from gn_credits) then
    raise exception 'STOP: families have free credits. Write them down first.';
  end if;
  if exists (select 1 from gn_settings where book_weeks_on or book_days_on or book_nights_on) then
    raise exception 'STOP: booking is on. Turn it off first.';
  end if;
  if exists (select 1 from gn_settings where waiver_text is not null) or exists (select 1 from gn_prices where updated_by is not null) or exists (select 1 from gn_sessions where price_cents is not null or after_school_cents is not null) then
    raise exception 'STOP: prices or the waiver were changed in the CRM. Write them down first, then clear them.';
  end if;
end $guard$;

alter table gn_spots drop constraint if exists gn_spots_credit_chk;
alter table gn_spots drop column if exists credit_id;
drop table if exists gn_credits;
alter table gn_spots drop constraint if exists gn_spots_card_chk;
alter table gn_spots drop constraint if exists gn_spots_paid_how_check;
alter table gn_spots add constraint gn_spots_paid_how_check check (paid_how in ('not_paid', 'gymdesk', 'other'));
alter table gn_spots drop column if exists order_item_id, drop column if exists refund_due_cents, drop column if exists used_move, drop column if exists moved_from, drop column if exists moved_difference_cents, drop column if exists kept_back_cents, drop column if exists kept_price_cents,
  drop column if exists after_cancel_at, drop column if exists after_cancel_by;

alter table gn_visits drop column if exists told_checked;
alter table gn_kids drop column if exists taken_off, drop column if exists waivers;

drop table if exists gn_book_stops;
drop table if exists gn_order_items;
drop table if exists gn_order_kids;
drop table if exists gn_orders;
drop table if exists gn_price_steps;
drop table if exists gn_prices;

alter table gn_sessions drop column if exists book_open, drop column if exists price_cents, drop column if exists after_school_cents;
alter table gn_settings drop column if exists book_weeks_on, drop column if exists book_days_on, drop column if exists book_nights_on,
  drop column if exists refund_days, drop column if exists waiver_text, drop column if exists waiver_version;

-- The function as 223 made it. A test compares the two.
create or replace function gn_join_kids(keep_id uuid, gone_id uuid, who text) returns void
language plpgsql set search_path = public, pg_temp as $join$
declare
  k gn_kids%rowtype; g gn_kids%rowtype; a gn_spots%rowtype; b gn_spots%rowtype; v gn_visits%rowtype; w gn_visits%rowtype; also text[] := '{}';
  one_parent boolean; kind text; more jsonb := '[]'; names text[] := '{}'; phones text[] := '{}'; emails text[] := '{}';
  -- What gn-bring-over.ts writes on a place that is not in the newest list.
  missing constant text := 'Not in the newest GymDesk list. It may be canceled or moved there. Please check.';
begin
  perform 1 from gn_sessions where id in (select session_id from gn_spots where kid_id in (keep_id, gone_id)) order by id for update;
  perform 1 from gn_kids where id in (keep_id, gone_id) order by id for update;
  select * into k from gn_kids where id = keep_id;
  select * into g from gn_kids where id = gone_id;
  if g.joined_to = keep_id then return; end if;
  if k.id is null or g.id is null or k.id = g.id or k.joined_to is not null or g.joined_to is not null or g.member_id is not null then
    raise exception 'gn_join_kids: these two rows cannot be joined';
  end if;

  -- Who is a parent already: the ones on the student's page, and the one written on the row that stays.
  if k.member_id is not null then
    select coalesce(array_agg(replace(gn_name(concat_ws(' ', x.first_name, x.last_name)), ' ', '')), '{}'), coalesce(array_agg(right(regexp_replace(x.phone, '\D', '', 'g'), 10)) filter (where x.phone <> ''), '{}'), coalesce(array_agg(lower(btrim(x.email))) filter (where x.email <> ''), '{}')
      into names, phones, emails from members m join guardian_families f on f.family_id = m.family_id join guardians x on x.id = f.guardian_id where m.id = k.member_id;
  end if;
  names := names || array_remove(array[replace(gn_name(k.parent_name), ' ', '')], '');
  phones := phones || array_remove(array[right(regexp_replace(coalesce(k.parent_phone, ''), '\D', '', 'g'), 10)], '');
  emails := emails || array_remove(array[lower(btrim(coalesce(k.parent_email, '')))], '');
  -- One parent has one name. Without a name on both, the same phone or email says it, unless the emails differ.
  -- An email stays with its own parent.
  one_parent := k.member_id is null and case when k.parent_name is not null and g.parent_name is not null then replace(gn_name(k.parent_name), ' ', '') = replace(gn_name(g.parent_name), ' ', '')
    else (k.parent_name is null and k.parent_phone is null and k.parent_email is null) or lower(btrim(g.parent_email)) = any (emails)
      or (right(regexp_replace(g.parent_phone, '\D', '', 'g'), 10) = any (phones) and (k.parent_email is null or g.parent_email is null)) end;
  one_parent := coalesce(one_parent, false);

  -- What does not fit in a field of its own is written in the note, so nobody loses a parent, a phone number, or an email.
  kind := case
    when g.parent_name is not null and not (replace(gn_name(g.parent_name), ' ', '') = any (names)) and not (one_parent and k.parent_name is null) then 'Another parent: '
    when g.parent_phone is not null and not (right(regexp_replace(g.parent_phone, '\D', '', 'g'), 10) = any (phones)) and not (one_parent and k.parent_phone is null) then 'Another parent phone: '
    when g.parent_email is not null and not (lower(btrim(g.parent_email)) = any (emails)) and not (one_parent and k.parent_email is null) then 'Another parent email: ' end;
  if kind is not null then also := also || (kind || concat_ws(' ', g.parent_name, g.parent_phone, g.parent_email)); end if;
  -- A parent on file could always pick up, so that stays true.
  if g.parent_name is not null and not one_parent and not (replace(gn_name(g.parent_name), ' ', '') = any (names)) then
    more := jsonb_build_array(jsonb_strip_nulls(jsonb_build_object('name', g.parent_name, 'phone', coalesce(g.parent_phone, ''), 'relation', 'Parent', 'by', g.parent_by, 'at', g.parent_at)));
  end if;
  if (g.emergency_name is not null or g.emergency_phone is not null) and (k.emergency_name is not null or k.emergency_phone is not null)
     and (g.emergency_name, g.emergency_phone) is distinct from (k.emergency_name, k.emergency_phone) then
    also := also || ('Another emergency contact: ' || concat_ws(' ', g.emergency_name, g.emergency_phone));
  end if;
  if k.member_id is null and gn_name(concat_ws(' ', g.first_name, g.last_name)) <> gn_name(concat_ws(' ', k.first_name, k.last_name)) then also := also || ('Also written as ' || concat_ws(' ', g.first_name, g.last_name)); end if;
  if g.birth_date <> k.birth_date then also := also || ('Another birthday: ' || to_char(g.birth_date, 'FMMM/FMDD/YYYY')); end if;
  if lower(btrim(g.grade)) <> lower(btrim(k.grade)) then also := also || ('Another grade: ' || g.grade); end if;
  if lower(btrim(g.school)) <> lower(btrim(k.school)) then also := also || ('Another school: ' || g.school); end if;
  if lower(btrim(g.arrives)) <> lower(btrim(k.arrives)) then also := also || ('Another way of getting here: ' || g.arrives); end if;
  if lower(btrim(g.waiver_note)) <> lower(btrim(k.waiver_note)) then also := also || ('Another waiver note: ' || g.waiver_note); end if;

  update gn_kids set
    allergies = case when k.allergies is null then g.allergies when g.allergies is null or lower(btrim(g.allergies)) = lower(btrim(k.allergies)) then k.allergies else k.allergies || '. ' || g.allergies end,
    no_allergies_on = case when k.allergies is null and g.allergies is null then coalesce(k.no_allergies_on, g.no_allergies_on) end,
    no_allergies_by = case when k.allergies is null and g.allergies is null then case when k.no_allergies_on is not null then k.no_allergies_by else g.no_allergies_by end end,
    pickup = k.pickup || coalesce((select jsonb_agg(x) from jsonb_array_elements(g.pickup || more) x where not exists (select 1 from jsonb_array_elements(k.pickup) y where gn_name(y->>'name') = gn_name(x->>'name') and coalesce(x->>'phone', '') in ('', y->>'phone'))), '[]'),
    may_not = k.may_not || coalesce((select jsonb_agg(x) from jsonb_array_elements(g.may_not) x where not (k.may_not @> jsonb_build_array(x))), '[]'),
    birth_date = coalesce(k.birth_date, g.birth_date), age = coalesce(k.age, g.age),
    parent_name = case when one_parent then coalesce(k.parent_name, g.parent_name) else k.parent_name end,
    parent_by = case when one_parent and k.parent_name is null then g.parent_by else k.parent_by end, parent_at = case when one_parent and k.parent_name is null then g.parent_at else k.parent_at end,
    parent_phone = case when one_parent then coalesce(k.parent_phone, g.parent_phone) else k.parent_phone end,
    parent_email = case when one_parent then coalesce(k.parent_email, g.parent_email) else k.parent_email end,
    emergency_name = case when k.emergency_name is null and k.emergency_phone is null then g.emergency_name else k.emergency_name end,
    emergency_phone = case when k.emergency_name is null and k.emergency_phone is null then g.emergency_phone else k.emergency_phone end,
    grade = coalesce(k.grade, g.grade), school = coalesce(k.school, g.school), arrives = coalesce(k.arrives, g.arrives), days = coalesce(k.days, g.days),
    waiver_on = coalesce(k.waiver_on, g.waiver_on), waiver_note = coalesce(k.waiver_note, g.waiver_note),
    note = nullif(concat_ws(E'\n', k.note, case when g.note is distinct from k.note then g.note end, nullif(array_to_string(also, E'\n'), '')), ''),
    not_same = array(select distinct x from unnest(k.not_same || g.not_same) x where x not in (keep_id, gone_id)),
    may_be = array(select distinct x from unnest(k.may_be || g.may_be) x where x not in (keep_id, gone_id)),
    staff_changed_at = clock_timestamp(), updated_by = who, updated_at = clock_timestamp()
  where id = keep_id;

  -- Both on one date is one place. The one with a payment written on it gives it to the one that stays.
  for b in select * from gn_spots where kid_id = gone_id and status = 'on' order by id for update loop
    select * into a from gn_spots where session_id = b.session_id and kid_id = keep_id and status = 'on' for update;
    continue when not found;
    update gn_spots set
      paid_how = case when a.paid_how = 'not_paid' then b.paid_how else a.paid_how end,
      paid_cents = case when a.paid_how = 'not_paid' then b.paid_cents else a.paid_cents end,
      paid_note = case when a.paid_how = 'not_paid' then coalesce(b.paid_note, a.paid_note) else a.paid_note end,
      arrives = coalesce(a.arrives, b.arrives), note = nullif(concat_ws('. ', nullif(a.note, missing), case when b.note is distinct from a.note then nullif(b.note, missing) end), ''),
      staff_changed_at = clock_timestamp(), updated_by = who, updated_at = clock_timestamp() where id = a.id;
    update gn_spots set status = 'off', off_by = who, off_at = clock_timestamp(), off_reason = 'The same child was on this list twice.', staff_changed_at = clock_timestamp(), updated_by = who, updated_at = clock_timestamp() where id = b.id;
  end loop;
  update gn_spots set kid_id = keep_id where kid_id = gone_id;

  -- Checked in twice at one time is one visit, and the line that says who picked the child up counts.
  -- Picked up under one and checked in later under the other is a child who came back: both lines stay.
  for w in select * from gn_visits where kid_id = gone_id and undone_at is null order by arrived_at, id for update loop
    for v in select * from gn_visits where kid_id = keep_id and undone_at is null and on_day = w.on_day and program = w.program and session_id is not distinct from w.session_id
        and arrived_at < coalesce(w.left_at, 'infinity') and w.arrived_at < coalesce(left_at, 'infinity') order by arrived_at, id for update loop
      update gn_visits set undone_at = clock_timestamp(), undone_by = who, undone_what = 'here' where id = case when v.left_at is null and w.left_at is not null then v.id else w.id end;
      exit when not (v.left_at is null and w.left_at is not null);
    end loop;
  end loop;
  update gn_visits set kid_id = keep_id where kid_id = gone_id;

  update gn_kids set not_same = array_replace(not_same, gone_id, keep_id) where gone_id = any (not_same);
  update gn_kids set may_be = array_replace(may_be, gone_id, keep_id) where gone_id = any (may_be);
  update gn_kids set joined_to = keep_id where joined_to = gone_id;
  update gn_kids set joined_to = keep_id, joined_by = who, joined_at = clock_timestamp(), updated_by = who, updated_at = clock_timestamp() where id = gone_id;
  insert into audit_log (actor_email, action, entity_type, entity_id, location_id, at, detail)
    values (who, 'gn_kids_joined', 'gn_kid', keep_id, k.location_id, clock_timestamp(), jsonb_build_object('text', 'Put two lines for this child together.', 'before', to_jsonb(k), 'other', to_jsonb(g)));
end $join$;
drop function if exists gn_item_left(uuid);

delete from schema_migrations where name = '224_gn_booking.sql';
commit;
