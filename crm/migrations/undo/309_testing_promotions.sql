-- Undo 309: drop the Promote testers tables and the two rank-history columns
-- this migration added. Rank awards already written stay on member_rank_events.
-- Safe to run twice.

drop table if exists testing_promotion_results;
drop table if exists testing_promotion_drafts;
drop table if exists testing_promotion_batches;

alter table member_rank_events drop constraint if exists member_rank_events_testing_event_fk;
drop index if exists member_rank_events_testing_event_idx;
alter table member_rank_events drop column if exists testing_event_id;
alter table member_rank_events drop column if exists awarded_by;
