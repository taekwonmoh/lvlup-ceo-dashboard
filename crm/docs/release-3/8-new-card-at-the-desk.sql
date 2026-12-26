-- FILE 8. Migration 201_desk_new_card.sql
-- Paste this whole file into the Supabase SQL editor of the production CRM and press Run.
-- All of it is saved, or nothing. Safe to run a second time. It charges nobody and sends nothing.
-- A card typed in at the register. It starts off at every school.
begin;
set local role crm_owner;
-- Give up instead of making the live CRM wait. If it says "lock timeout", run the file again.
set local lock_timeout = '8s';
set local statement_timeout = '120s';
do $guard$
begin
  if not exists (select 1 from schema_migrations where name = '200_membership_categories.sql') then
    raise exception 'STOP. 200_membership_categories.sql is not in yet. Run the files in order.';
  end if;
end $guard$;

-- migration:start
-- The register can charge a card that is typed in at the desk. One switch for each school.
--
-- Numbered 201. Additive and idempotent. Safe to re-run, and safe to apply while the Worker
-- from before it is live: that Worker neither reads nor writes it.
-- Off at every school until an owner turns it on in Settings, Taxes and fees. It charges
-- nothing, sends nothing, and changes no row that is there now.
-- Undo: migrations/undo/201_desk_new_card.sql.

alter table locations add column if not exists desk_new_card_on boolean not null default false;

comment on column locations.desk_new_card_on is
  'Set by an owner in Settings. Staff at this school can charge a card typed into the card form at the register.';
-- migration:end

insert into schema_migrations (name) values ('201_desk_new_card.sql') on conflict (name) do nothing;
commit;
select 'File 8 is saved. Go on with file 9.' as result;
