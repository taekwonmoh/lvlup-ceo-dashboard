-- Undo 314: the column goes, and every event blocks private lessons again as before 314.
-- Publish a Worker that runs without the column first (any Worker does: it asks whether the column is there).
-- Which events were marked is lost: note them first with
--   select id, name, location_id, starts_on, ends_on from events where not blocks_lessons;
-- Safe to run twice.
alter table events drop column if exists blocks_lessons;
