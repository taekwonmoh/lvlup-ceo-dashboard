-- The LVLUP / Go Ninja switch for single logins that an owner names, while it is open to the owners only.
--
-- Numbered 232. It follows 220_two_sides.sql. 224 to 231 are kept for other work.
-- Additive and idempotent. Safe to re-run. It names nobody, so nothing changes for anyone.
-- Safe to apply before or after the new Worker: an older Worker reads only open_to, and the new one
-- reads a missing column as an empty list.
--
-- A named login gets the sides its own locations are on, as it would under 'staff'. It never gets Both,
-- and it gets no right: what it may see and do still comes from its locations and its switches.
-- The list counts only while open_to is 'owners'. With 'off' it is ignored. With 'staff' it is not needed.
-- Before the walls between the two brands are live, name only somebody who may see both brands'
-- details of a family today already (see docs/crm/GO-NINJA-SIDE.md).
alter table crm_sides add column if not exists also_logins text[] not null default '{}';

-- Every entry is one sign-in email as the Worker compares it: lowercase, no spaces around or inside,
-- one @, and no empty entry. The Worker matches the whole email, letter for letter.
alter table crm_sides drop constraint if exists crm_sides_also_logins_chk;
alter table crm_sides add constraint crm_sides_also_logins_chk check (
  cardinality(also_logins) = 0
  or (
    array_position(also_logins, null) is null
    and array_to_string(also_logins, ',') = lower(array_to_string(also_logins, ','))
    and array_to_string(also_logins, ',') ~ '^[^[:space:],@]+@[^[:space:],@]+(,[^[:space:],@]+@[^[:space:],@]+)*$'
    -- As many @ as entries, so two emails typed as one entry are refused too.
    and length(array_to_string(also_logins, ',')) - length(replace(array_to_string(also_logins, ','), '@', '')) = cardinality(also_logins)
  )
);

comment on column crm_sides.also_logins is
  'Sign-in emails, lowercase, that have the switch while open_to is owners. Each gets the sides of its own locations, never Both, and no right. Ignored while open_to is off.';

-- The table is closed to the public since 220 (row level security, nothing for anon or authenticated).
-- A new column is behind the same rules. Said again here, so this file is safe on its own.
alter table crm_sides enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on crm_sides from anon, authenticated';
  end if;
end $$;
