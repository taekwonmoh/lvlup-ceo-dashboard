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
