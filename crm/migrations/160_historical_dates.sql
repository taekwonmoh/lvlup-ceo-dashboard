-- Historical cancel dates for former members.
--
-- Numbered 160. Latest file on main before this change is 159.
-- Additive and idempotent. Safe to apply on CRM PROD.
-- Queries that read imported_former_members.canceled_on treat a missing
-- column or a null date as "no cancel date yet" until a later backfill.

alter table imported_former_members add column if not exists canceled_on date;

comment on column imported_former_members.canceled_on is
  'GymDesk cancel date for a former member. Null until the historical backfill. KPI cancel counts skip nulls.';
