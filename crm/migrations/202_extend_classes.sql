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
