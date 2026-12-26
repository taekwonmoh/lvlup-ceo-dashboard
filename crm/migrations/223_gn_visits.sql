-- Go Ninja children checked in and picked up: when, by whom, and which login saved it.
-- And putting two rows of one child together, because that touches every table of 221 to 223.
--
-- Numbered 223. It follows 222_gn_kids_and_spots.sql.
-- Additive and idempotent. Safe to re-run. Does not charge, send, or delete rows, and adds none.
-- Safe to apply before the new Worker.

-- One child, one day, one program. A mistake is undone by closing the line and, for a pick up,
-- writing a new one with the same arrival. No line is changed back or deleted.
create table if not exists gn_visits (
  id uuid primary key default gen_random_uuid(),
  kid_id uuid not null references gn_kids (id),
  location_id text not null references locations (id) check (location_id in ('goninjaW', 'goninjaV')),
  on_day date not null,
  program text not null check (program in ('after_school', 'session')),
  session_id uuid references gn_sessions (id),
  arrived_at timestamptz not null default now(),
  arrived_by text not null,
  left_at timestamptz,
  picked_up_by text,
  picked_up_how text check (picked_up_how in ('parent', 'pickup', 'parent_said_yes')),
  id_checked text[],
  released_by text,
  undone_at timestamptz,
  undone_by text,
  undone_what text check (undone_what in ('here', 'left')),
  copied_from uuid references gn_visits (id),
  constraint gn_visits_program_chk check ((program = 'session') = (session_id is not null)),
  constraint gn_visits_left_chk check (
    (left_at is null) = (picked_up_by is null) and (left_at is null) = (released_by is null) and (left_at is null) = (picked_up_how is null)),
  constraint gn_visits_undone_chk check ((undone_at is null) = (undone_by is null) and (undone_at is null) = (undone_what is null))
);

-- Its own line, so a copy of this table without it gets it too.
alter table gn_visits add column if not exists id_name text;

-- Here once at a time. A child who was picked up and comes back the same day has a second line.
create unique index if not exists gn_visits_one_uidx
  on gn_visits (kid_id, on_day, program, coalesce(session_id, '00000000-0000-0000-0000-000000000000'::uuid)) where undone_at is null and left_at is null;
create index if not exists gn_visits_day_idx on gn_visits (location_id, on_day);

comment on table gn_visits is
  'A Go Ninja child was here, and who picked them up. arrived_by, released_by, and undone_by are the email of the login. picked_up_by is the name of the person who took the child home.';
comment on column gn_visits.picked_up_how is
  'parent: a parent on file. pickup: on the pickup list. parent_said_yes: not on the list, and staff called the parent first.';

comment on column gn_visits.id_checked is
  'Names on the “may NOT pick up” list that are close to picked_up_by. released_by looked at an ID and said it is somebody else.';
comment on column gn_visits.id_name is
  'The name on the photo ID of the person who took the child home. released_by looked at it and typed it. Needed when somebody may NOT pick up the child and this person is not on file with a first and a last name since an earlier day.';

-- Two rows are one child. Everything moves to keep_id and nothing is lost: every allergy and every
-- person who may not pick up stays, and an empty fact is filled from the other row. gone_id stays
-- as a closed row. The page and the GymDesk list both use this, after they decided it is one child.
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

revoke all on function gn_join_kids(uuid, uuid, text) from public;

alter table gn_visits enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on gn_visits from anon, authenticated';
    execute 'revoke all on function gn_join_kids(uuid, uuid, text) from anon, authenticated';
  end if;
end $$;
