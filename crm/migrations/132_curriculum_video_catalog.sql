-- Curriculum videos copied from taekwonmoh/lvlupma-website @ 4b4186f6302db1cb27a7c7c5438199c8b6b68ebd.
-- Vimeo ids and unlisted hashes only. Player URLs are built in crm/src/curriculum.ts
-- and always include texttrack=false, plus h= when a hash is stored.
-- Cycle videos: 66 (c2=12, c3=12, c4=12, c5=10, c6=14, bonus2=6).
-- All-cycle videos: 309. Coming soon placeholders: 16. Unique Vimeo ids: 341.
-- Low-confidence titles: 24. Cycles 2 and 3 keep the card default when data-cN-title is absent.
-- Groups: comp_forms_soon=5, comp_forms=2, comp_weapons=7, bb_forms=1, bb_forms_soon=2, bb_weapons_overview=10, legacy_soon=9, xma=4, cb_weapons=28, bb_weapons_pages=257.
-- Gaps: cycle 1 (Discipline, starts 2026-12-14) has no videos. Mini Tigers and Go Ninja have no videos.
-- Coming soon slots are stored with a null vimeo id. c6 board-break slots store technique options in note and have no video.
-- c5 self-defense for intermediate and advanced has a title and no video.
-- YouTube embeds are not imported: youtube bonus advanced: Choong Jung 2B — Part 1; youtube bonus advanced: Choong Jung 2B — Part 2; youtube bonus advanced: Choong Jung 2B — Part 3.
-- The default iframe on a cycle card duplicates cycle 4 and is not a second video.
-- count cycle_videos=66
-- count content_videos=309
-- count coming_soon=16
-- count unique_vimeo_ids=341
-- count low_confidence=24
-- count lesson_rows=78
-- Idempotent upserts. RLS stays on. No client policy is created.
-- DO NOT APPLY to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy this file.

alter table curriculum_lessons add column if not exists vimeo_hash text;
alter table curriculum_lessons add column if not exists title_confidence text;
alter table content_items add column if not exists vimeo_hash text;
alter table content_items add column if not exists source_key text;

do $$ begin
  if not exists (
    select 1 from pg_constraint where conname = 'curriculum_lessons_title_confidence_chk'
  ) then
    alter table curriculum_lessons
      add constraint curriculum_lessons_title_confidence_chk
      check (title_confidence is null or title_confidence in ('low', 'high'));
  end if;
end $$;

create unique index if not exists content_items_source_key_uidx on content_items (source_key);

create table if not exists curriculum_lesson_clips (
  level text not null,
  cycle_no integer not null check (cycle_no between 1 and 6),
  slot integer not null,
  clip_no integer not null check (clip_no >= 1),
  vimeo_id text not null,
  vimeo_hash text,
  label text,
  primary key (level, cycle_no, slot, clip_no),
  foreign key (level, cycle_no, slot) references curriculum_lessons (level, cycle_no, slot)
);

comment on table curriculum_lesson_clips is
  'Extra Vimeo clips for one curriculum card. clip_no 1 is the card primary. Unlisted hash is h=. No client policy.';

alter table curriculum_lesson_clips enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on curriculum_lesson_clips from anon, authenticated';
  end if;
end $$;

insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('tigers', 2, 1, 'kick', 'Tigers — Side Kicks', 'Belief · Kicks', '1173046081', null, false, 'Low-confidence title: this cycle has no data-cN-title, so the card default is kept.', 'low')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('tigers', 3, 1, 'kick', 'Tigers — Side Kicks', 'Communication · Kicks', '1190120887', null, false, 'Low-confidence title: this cycle has no data-cN-title, so the card default is kept.', 'low')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('tigers', 4, 1, 'kick', 'Tigers — Side Kicks', 'Respect · Kicks', '1205919254', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('tigers', 5, 1, 'one_step', 'Wrist Grab Defense (Self-Defense)', 'Self-Esteem · Self Defense', '1221222916', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('tigers', 6, 1, 'sparring', 'Boxing: 4 Count', 'Honesty · Boxing', '1238947017', '0fe9b4b054', false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('tigers', 2, 2, 'weapon', 'Tigers — Beginner Bo Staff Form', 'Belief · Bo Staff', '1067024726', null, false, 'Low-confidence title: this cycle has no data-cN-title, so the card default is kept.', 'low')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('tigers', 3, 2, 'weapon', 'Tigers — Beginner Bo Staff Form', 'Communication · Bo Staff', '1190124648', null, false, 'Low-confidence title: this cycle has no data-cN-title, so the card default is kept.', 'low')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('tigers', 4, 2, 'weapon', 'Tigers — Beginner Bo Staff Form', 'Respect · Bo Staff', '1088635081', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('tigers', 5, 2, 'weapon', 'Tiger Nunchucks Form', 'Self-Esteem · Nunchucks', '925184145', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('tigers', 6, 2, 'weapon', 'Nunchucks & Form', 'Honesty · Tournament Polish', '925184145', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('tigers', 2, 3, 'form', 'Tigers — RAON the Lion Form', 'Belief · Form', '469146754', null, false, 'Low-confidence title: this cycle has no data-cN-title, so the card default is kept.', 'low')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('tigers', 3, 3, 'form', 'Tigers — RAON the Lion Form', 'Communication · Form', '1051298576', null, false, 'Low-confidence title: this cycle has no data-cN-title, so the card default is kept.', 'low')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('tigers', 4, 3, 'form', 'Tigers — RAON the Lion Form', 'Respect · Form', '925181614', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('tigers', 5, 3, 'form', 'Suri the Eagle Form', 'Self-Esteem · Form', '950020300', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('tigers', 6, 3, 'board_break', 'Board Break', 'Honesty · Board Break', null, null, false, 'Palm Heel', 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('tigers', 2, 4, 'stripe', 'Tiger — Red Stripe (Baeoh Form)', 'Belief · ⭐ Bonus · Tigers', '1183172794', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('tigers', 2, 5, 'stripe', 'Tiger — Blue Stripe Sword Practice', 'Belief · ⭐ Bonus · Tigers', '1183173391', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('tigers', 1, 1, 'kick', 'Coming soon', 'Discipline · Coming soon', null, null, false, 'Coming soon. Cycle 1 (Discipline) has no videos on the members site.', 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('tigers', 1, 2, 'weapon', 'Coming soon', 'Discipline · Coming soon', null, null, false, 'Coming soon. Cycle 1 (Discipline) has no videos on the members site.', 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('tigers', 1, 3, 'form', 'Coming soon', 'Discipline · Coming soon', null, null, false, 'Coming soon. Cycle 1 (Discipline) has no videos on the members site.', 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('beginners', 2, 1, 'sparring', 'Beginners — Sparring Kick Combo: #3 Side Kick + #2 Round Kick', 'Belief · Sparring Combo', '1173043113', null, false, 'Low-confidence title: this cycle has no data-cN-title, so the card default is kept.', 'low')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('beginners', 3, 1, 'sparring', 'Beginners — Sparring Kick Combo: #3 Side Kick + #2 Round Kick', 'Communication · Sparring Combo', '1190120744', null, false, 'Low-confidence title: this cycle has no data-cN-title, so the card default is kept.', 'low')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('beginners', 4, 1, 'sparring', 'Beginners — Sparring Kick Combo: #3 Side Kick + #2 Round Kick', 'Respect · Sparring Combo', '1205919883', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('beginners', 5, 1, 'one_step', 'Wrist Grab Defense (Self-Defense)', 'Self-Esteem · Self Defense', '1221223451', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('beginners', 6, 1, 'sparring', 'Boxing: 4 Count', 'Honesty · Boxing', '1238947017', '0fe9b4b054', false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('beginners', 2, 2, 'weapon', 'Beginners — Beginner Bo Staff Form', 'Belief · Bo Staff', '944979614', null, false, 'Low-confidence title: this cycle has no data-cN-title, so the card default is kept.', 'low')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('beginners', 3, 2, 'weapon', 'Beginners — Beginner Bo Staff Form', 'Communication · Bo Staff', '1190124400', null, false, 'Low-confidence title: this cycle has no data-cN-title, so the card default is kept.', 'low')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('beginners', 4, 2, 'weapon', 'Beginners — Beginner Bo Staff Form', 'Respect · Bo Staff', '1088635081', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('beginners', 5, 2, 'weapon', 'Beginner Nunchuck Form', 'Self-Esteem · Nunchucks', '925185475', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('beginners', 6, 2, 'weapon', 'Nunchucks & Form', 'Honesty · Tournament Polish', '925185475', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('beginners', 2, 3, 'form', 'Beginners — Songahm 3B', 'Belief · Form', '1176066760', 'a373d3fd1a', false, 'Low-confidence title: this cycle has no data-cN-title, so the card default is kept.', 'low')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('beginners', 3, 3, 'form', 'Beginners — Songahm 3B', 'Communication · Form', '1190119960', null, false, 'Low-confidence title: this cycle has no data-cN-title, so the card default is kept.', 'low')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('beginners', 4, 3, 'form', 'Beginners — Songahm 3B', 'Respect · Form', '1176066760', 'a373d3fd1a', false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('beginners', 5, 3, 'form', 'Songahm 3A', 'Self-Esteem · Form', '1152939667', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('beginners', 6, 3, 'board_break', 'Board Break', 'Honesty · Board Break', null, null, false, 'Palm Heel|Front Kick', 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('beginners', 2, 4, 'stripe', 'Songahm 3 — Practice Video', 'Belief · ⭐ Bonus · Beginners', '1183171528', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('beginners', 1, 1, 'sparring', 'Coming soon', 'Discipline · Coming soon', null, null, false, 'Coming soon. Cycle 1 (Discipline) has no videos on the members site.', 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('beginners', 1, 2, 'weapon', 'Coming soon', 'Discipline · Coming soon', null, null, false, 'Coming soon. Cycle 1 (Discipline) has no videos on the members site.', 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('beginners', 1, 3, 'form', 'Coming soon', 'Discipline · Coming soon', null, null, false, 'Coming soon. Cycle 1 (Discipline) has no videos on the members site.', 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('intermediate', 2, 1, 'sparring', 'Intermediate — Sparring Kick Combo: Sliding Side Kick · #2 Round · Reverse Side Kick', 'Belief · Sparring Combo', '1173042792', null, false, 'Low-confidence title: this cycle has no data-cN-title, so the card default is kept.', 'low')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('intermediate', 3, 1, 'sparring', 'Intermediate — Sparring Kick Combo: Sliding Side Kick · #2 Round · Reverse Side Kick', 'Communication · Sparring Combo', '1190120373', null, false, 'Low-confidence title: this cycle has no data-cN-title, so the card default is kept.', 'low')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('intermediate', 4, 1, 'sparring', 'Intermediate — Sparring Kick Combo: Sliding Side Kick · #2 Round · Reverse Side Kick', 'Respect · Sparring Combo', '1205920999', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('intermediate', 5, 1, 'one_step', 'Wrist Grab to Arm Bar Defense (Self-Defense)', 'Self-Esteem · Self Defense', null, null, false, 'Coming soon.', 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('intermediate', 6, 1, 'sparring', 'Boxing: 7 Count', 'Honesty · Boxing', '1238997075', 'fd041ee552', false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('intermediate', 2, 2, 'weapon', 'Intermediate — Bo Staff Form (Partial)', 'Belief · Bo Staff', '944980597', null, false, 'Low-confidence title: this cycle has no data-cN-title, so the card default is kept.', 'low')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('intermediate', 3, 2, 'weapon', 'Intermediate — Bo Staff Form (Partial)', 'Communication · Bo Staff', '1190124049', null, false, 'Low-confidence title: this cycle has no data-cN-title, so the card default is kept.', 'low')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('intermediate', 4, 2, 'weapon', 'Intermediate — Bo Staff Form (Partial)', 'Respect · Bo Staff', '1088635897', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('intermediate', 5, 2, 'weapon', 'Nunchuck Form', 'Self-Esteem · Nunchucks', '925187331', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('intermediate', 6, 2, 'weapon', 'Nunchucks & Form', 'Honesty · Tournament Polish', '925187331', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('intermediate', 2, 3, 'form', 'Intermediate — Inwha 1B', 'Belief · Form', '1173013611', null, false, 'Low-confidence title: this cycle has no data-cN-title, so the card default is kept.', 'low')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('intermediate', 3, 3, 'form', 'Intermediate — Inwha 1B', 'Communication · Form', '1190119469', null, false, 'Low-confidence title: this cycle has no data-cN-title, so the card default is kept.', 'low')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('intermediate', 4, 3, 'form', 'Intermediate — Inwha 1B', 'Respect · Form', '1173013611', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('intermediate', 5, 3, 'form', 'In Wha 1A', 'Self-Esteem · Form', '1152941273', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('intermediate', 6, 3, 'board_break', 'Board Break', 'Honesty · Board Break', null, null, false, 'Hammerfist|Round Kick', 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('intermediate', 2, 4, 'stripe', 'Inwha 2B — Practice Video', 'Belief · ⭐ Bonus · Intermediate', '1183177377', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('intermediate', 2, 5, 'weapon', 'Intermediate Sword', 'Belief · ⭐ Bonus · Intermediate', '1183162726', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('intermediate', 1, 1, 'sparring', 'Coming soon', 'Discipline · Coming soon', null, null, false, 'Coming soon. Cycle 1 (Discipline) has no videos on the members site.', 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('intermediate', 1, 2, 'weapon', 'Coming soon', 'Discipline · Coming soon', null, null, false, 'Coming soon. Cycle 1 (Discipline) has no videos on the members site.', 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('intermediate', 1, 3, 'form', 'Coming soon', 'Discipline · Coming soon', null, null, false, 'Coming soon. Cycle 1 (Discipline) has no videos on the members site.', 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('advanced', 2, 1, 'sparring', 'Advanced — Sparring Kick Combo: Sliding Side Kick · #2 Round · Reverse Side Kick', 'Belief · Sparring Combo', '1173122332', null, false, 'Low-confidence title: this cycle has no data-cN-title, so the card default is kept.', 'low')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('advanced', 3, 1, 'sparring', 'Advanced — Sparring Kick Combo: Sliding Side Kick · #2 Round · Reverse Side Kick', 'Communication · Sparring Combo', '1190128916', null, false, 'Low-confidence title: this cycle has no data-cN-title, so the card default is kept.', 'low')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('advanced', 4, 1, 'sparring', 'Advanced — Sparring Kick Combo: Sliding Side Kick · #2 Round · Reverse Side Kick', 'Respect · Sparring Combo', '1205920999', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('advanced', 5, 1, 'one_step', 'Wrist Grab to Arm Bar Defense (Self-Defense)', 'Self-Esteem · Self Defense', null, null, false, 'Coming soon.', 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('advanced', 6, 1, 'sparring', 'Boxing: 7 Count', 'Honesty · Boxing', '1238997075', 'fd041ee552', false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('advanced', 2, 2, 'weapon', 'Advanced — Bo Staff Form', 'Belief · Bo Staff', '944982454', null, false, 'Low-confidence title: this cycle has no data-cN-title, so the card default is kept.', 'low')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('advanced', 3, 2, 'weapon', 'Advanced — Bo Staff Form', 'Communication · Bo Staff', '1190124049', null, false, 'Low-confidence title: this cycle has no data-cN-title, so the card default is kept.', 'low')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('advanced', 4, 2, 'weapon', 'Advanced — Bo Staff Form', 'Respect · Bo Staff', '1088634636', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('advanced', 5, 2, 'weapon', 'Nunchuck Form', 'Self-Esteem · Nunchucks', '925187331', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('advanced', 6, 2, 'weapon', 'Nunchucks & Form', 'Honesty · Tournament Polish', '925187331', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('advanced', 2, 3, 'form', 'Advanced — Choong Jung 2B', 'Belief · Form', '1173014280', null, false, 'Low-confidence title: this cycle has no data-cN-title, so the card default is kept.', 'low')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('advanced', 3, 3, 'form', 'Advanced — Choong Jung 2B', 'Communication · Form', '1190121177', null, false, 'Low-confidence title: this cycle has no data-cN-title, so the card default is kept.', 'low')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('advanced', 4, 3, 'form', 'Advanced — Choong Jung 2B', 'Respect · Form', '1173014280', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('advanced', 5, 3, 'form', 'Choong Jung 2A', 'Self-Esteem · Form', '1152945624', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('advanced', 6, 3, 'board_break', 'Board Break', 'Honesty · Board Break', null, null, false, 'Back Elbow|Round Kick', 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('advanced', 2, 4, 'weapon', 'Advanced Sword', 'Belief · ⭐ Bonus · Advanced', '1183161562', null, false, null, 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('advanced', 1, 1, 'sparring', 'Coming soon', 'Discipline · Coming soon', null, null, false, 'Coming soon. Cycle 1 (Discipline) has no videos on the members site.', 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('advanced', 1, 2, 'weapon', 'Coming soon', 'Discipline · Coming soon', null, null, false, 'Coming soon. Cycle 1 (Discipline) has no videos on the members site.', 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;
insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values ('advanced', 1, 3, 'form', 'Coming soon', 'Discipline · Coming soon', null, null, false, 'Coming soon. Cycle 1 (Discipline) has no videos on the members site.', 'high')
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;

update curriculum_lessons set
  vimeo_id = null,
  vimeo_hash = null,
  title_confidence = null,
  note = 'Not on the members-site card list.'
where level in ('tigers', 'beginners', 'intermediate', 'advanced')
  and cycle_no between 1 and 6
  and (level, cycle_no, slot) not in (('tigers', 2, 1), ('tigers', 3, 1), ('tigers', 4, 1), ('tigers', 5, 1), ('tigers', 6, 1), ('tigers', 2, 2), ('tigers', 3, 2), ('tigers', 4, 2), ('tigers', 5, 2), ('tigers', 6, 2), ('tigers', 2, 3), ('tigers', 3, 3), ('tigers', 4, 3), ('tigers', 5, 3), ('tigers', 6, 3), ('tigers', 2, 4), ('tigers', 2, 5), ('tigers', 1, 1), ('tigers', 1, 2), ('tigers', 1, 3), ('beginners', 2, 1), ('beginners', 3, 1), ('beginners', 4, 1), ('beginners', 5, 1), ('beginners', 6, 1), ('beginners', 2, 2), ('beginners', 3, 2), ('beginners', 4, 2), ('beginners', 5, 2), ('beginners', 6, 2), ('beginners', 2, 3), ('beginners', 3, 3), ('beginners', 4, 3), ('beginners', 5, 3), ('beginners', 6, 3), ('beginners', 2, 4), ('beginners', 1, 1), ('beginners', 1, 2), ('beginners', 1, 3), ('intermediate', 2, 1), ('intermediate', 3, 1), ('intermediate', 4, 1), ('intermediate', 5, 1), ('intermediate', 6, 1), ('intermediate', 2, 2), ('intermediate', 3, 2), ('intermediate', 4, 2), ('intermediate', 5, 2), ('intermediate', 6, 2), ('intermediate', 2, 3), ('intermediate', 3, 3), ('intermediate', 4, 3), ('intermediate', 5, 3), ('intermediate', 6, 3), ('intermediate', 2, 4), ('intermediate', 2, 5), ('intermediate', 1, 1), ('intermediate', 1, 2), ('intermediate', 1, 3), ('advanced', 2, 1), ('advanced', 3, 1), ('advanced', 4, 1), ('advanced', 5, 1), ('advanced', 6, 1), ('advanced', 2, 2), ('advanced', 3, 2), ('advanced', 4, 2), ('advanced', 5, 2), ('advanced', 6, 2), ('advanced', 2, 3), ('advanced', 3, 3), ('advanced', 4, 3), ('advanced', 5, 3), ('advanced', 6, 3), ('advanced', 2, 4), ('advanced', 1, 1), ('advanced', 1, 2), ('advanced', 1, 3));

insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('tigers', 2, 1, 1, '1173046081', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('tigers', 3, 1, 1, '1190120887', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('tigers', 4, 1, 1, '1205919254', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('tigers', 5, 1, 1, '1221222916', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('tigers', 6, 1, 1, '1238947017', '0fe9b4b054', null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('tigers', 2, 2, 1, '1067024726', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('tigers', 3, 2, 1, '1190124648', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('tigers', 4, 2, 1, '1088635081', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('tigers', 5, 2, 1, '925184145', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('tigers', 6, 2, 1, '925184145', null, 'Tiger Nunchucks Form')
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('tigers', 6, 2, 2, '931875863', null, 'Songahm 1A')
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('tigers', 2, 3, 1, '469146754', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('tigers', 3, 3, 1, '1051298576', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('tigers', 4, 3, 1, '925181614', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('tigers', 5, 3, 1, '950020300', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('tigers', 2, 4, 1, '1183172794', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('tigers', 2, 5, 1, '1183173391', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('beginners', 2, 1, 1, '1173043113', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('beginners', 3, 1, 1, '1190120744', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('beginners', 4, 1, 1, '1205919883', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('beginners', 5, 1, 1, '1221223451', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('beginners', 6, 1, 1, '1238947017', '0fe9b4b054', null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('beginners', 2, 2, 1, '944979614', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('beginners', 3, 2, 1, '1190124400', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('beginners', 4, 2, 1, '1088635081', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('beginners', 5, 2, 1, '925185475', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('beginners', 6, 2, 1, '925185475', null, 'Beginner Nunchuck Form')
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('beginners', 6, 2, 2, '1238998093', '11dc913d8f', 'Songahm 3 (updated)')
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('beginners', 2, 3, 1, '1176066760', 'a373d3fd1a', null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('beginners', 3, 3, 1, '1190119960', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('beginners', 4, 3, 1, '1176066760', 'a373d3fd1a', null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('beginners', 5, 3, 1, '1152939667', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('beginners', 2, 4, 1, '1183171528', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('intermediate', 2, 1, 1, '1173042792', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('intermediate', 3, 1, 1, '1190120373', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('intermediate', 4, 1, 1, '1205920999', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('intermediate', 6, 1, 1, '1238997075', 'fd041ee552', null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('intermediate', 2, 2, 1, '944980597', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('intermediate', 3, 2, 1, '1190124049', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('intermediate', 4, 2, 1, '1088635897', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('intermediate', 5, 2, 1, '925187331', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('intermediate', 6, 2, 1, '925187331', null, 'Nunchuck Form')
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('intermediate', 6, 2, 2, '1152941273', null, 'In Wha 1A')
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('intermediate', 6, 2, 3, '1238999170', '51c7c50ccd', 'In Wha 1 · Champions Division')
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('intermediate', 2, 3, 1, '1173013611', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('intermediate', 3, 3, 1, '1190119469', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('intermediate', 4, 3, 1, '1173013611', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('intermediate', 5, 3, 1, '1152941273', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('intermediate', 2, 4, 1, '1183177377', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('intermediate', 2, 5, 1, '1183162726', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('advanced', 2, 1, 1, '1173122332', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('advanced', 3, 1, 1, '1190128916', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('advanced', 4, 1, 1, '1205920999', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('advanced', 6, 1, 1, '1238997075', 'fd041ee552', null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('advanced', 2, 2, 1, '944982454', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('advanced', 3, 2, 1, '1190124049', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('advanced', 4, 2, 1, '1088634636', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('advanced', 5, 2, 1, '925187331', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('advanced', 6, 2, 1, '925187331', null, 'Nunchuck Form')
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('advanced', 6, 2, 2, '1152945624', null, 'Choong Jung 2A')
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('advanced', 6, 2, 3, '1239000947', '0acef19263', 'Choong Jung 2 · Champions Division')
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('advanced', 2, 3, 1, '1173014280', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('advanced', 3, 3, 1, '1190121177', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('advanced', 4, 3, 1, '1173014280', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('advanced', 5, 3, 1, '1152945624', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;
insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values ('advanced', 2, 4, 1, '1183161562', null, null)
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;

insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Competition · Songahm 1', 'video', null, null, null, 'taekwondo', 0, 1, 'members.html#comp-forms:1', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Competition · Songahm 3', 'video', null, null, null, 'taekwondo', 0, 2, 'members.html#comp-forms:2', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Competition · Songahm 4', 'video', null, null, null, 'taekwondo', 0, 3, 'members.html#comp-forms:3', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Competition · In Wha 1', 'video', null, '1238999170', '51c7c50ccd', 'taekwondo', 0, 4, 'members.html#comp-forms:4', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Competition · In Wha 2', 'video', null, null, null, 'taekwondo', 0, 5, 'members.html#comp-forms:5', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Competition · Choong Jung 1', 'video', null, null, null, 'taekwondo', 0, 6, 'members.html#comp-forms:6', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Competition · Choong Jung 2', 'video', null, '1239000947', '0acef19263', 'taekwondo', 0, 7, 'members.html#comp-forms:7', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Jahng Bong (Bo Staff)', 'video', null, '1175972687', 'b4c4581ccc', 'taekwondo', 0, 8, 'members.html#comp-weapons:1', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Ssahng Jeol Bong (Nunchucks)', 'video', null, '1175973735', 'f496072094', 'taekwondo', 0, 9, 'members.html#comp-weapons:2', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Ssahng Jeol Bong (Double Nunchucks)', 'video', null, '1175974623', '5a95e156d3', 'taekwondo', 0, 10, 'members.html#comp-weapons:3', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee (Single Stick)', 'video', null, '1175975620', '2421d6aeed', 'taekwondo', 0, 11, 'members.html#comp-weapons:4', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee (Double Stick)', 'video', null, '1175976527', '6d6a7134a9', 'taekwondo', 0, 12, 'members.html#comp-weapons:5', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat (Kamas)', 'video', null, '1175980296', '259bed5cb8', 'taekwondo', 0, 13, 'members.html#comp-weapons:6', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Gum Do (Sword)', 'video', null, '1175983061', 'e0f15abe5f', 'taekwondo', 0, 14, 'members.html#comp-weapons:7', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Shim Jun — 1st Dan Form', 'video', null, '1175359058', null, 'taekwondo', 15, 15, 'members.html#bb-forms:1', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Jung Yul — 2nd Dan Form', 'video', null, null, null, 'taekwondo', 15, 16, 'members.html#bb-forms:2', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Chung Jung — 3rd Dan Form', 'video', null, null, null, 'taekwondo', 15, 17, 'members.html#bb-forms:3', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Ssahng Jeol Bong', 'video', null, '1175678671', '1399bea03c', 'taekwondo', 16, 18, 'members.html#bb-weapons:1', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee', 'video', null, '1175843895', 'ef12a610fa', 'taekwondo', 16, 19, 'members.html#bb-weapons:2', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong', 'video', null, '1175851222', 'd143db0f44', 'taekwondo', 16, 20, 'members.html#bb-weapons:3', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Gum Do', 'video', null, '1175856575', '51ea83ac09', 'taekwondo', 16, 21, 'members.html#bb-weapons:4', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Oh Sung Do', 'video', null, '1175860304', '40f01b86e6', 'taekwondo', 16, 22, 'members.html#bb-weapons:5', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Ssahng Jeol Bahng', 'video', null, '1175864705', '325031d3bc', 'taekwondo', 16, 23, 'members.html#bb-weapons:6', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee', 'video', null, '1175876419', '05193adc39', 'taekwondo', 16, 24, 'members.html#bb-weapons:7', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat', 'video', null, '1175893203', 'a5cb7bc64e', 'taekwondo', 16, 25, 'members.html#bb-weapons:8', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Long Range Jahng Bong', 'video', null, '1175898502', '5e6d9a9471', 'taekwondo', 16, 26, 'members.html#bb-weapons:9', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong', 'video', null, '1175907663', '9bb1e09877', 'taekwondo', 16, 27, 'members.html#bb-weapons:10', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Legacy · Songahm 1', 'video', null, null, null, 'taekwondo', 0, 28, 'members.html#legacy:1', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Legacy · Songahm 2', 'video', null, null, null, 'taekwondo', 0, 29, 'members.html#legacy:2', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Legacy · Songahm 3', 'video', null, null, null, 'taekwondo', 0, 30, 'members.html#legacy:3', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Legacy · Songahm 4', 'video', null, null, null, 'taekwondo', 0, 31, 'members.html#legacy:4', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Legacy · Songahm 5', 'video', null, null, null, 'taekwondo', 0, 32, 'members.html#legacy:5', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Legacy · In Wha 1', 'video', null, null, null, 'taekwondo', 0, 33, 'members.html#legacy:1', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Legacy · In Wha 2', 'video', null, null, null, 'taekwondo', 0, 34, 'members.html#legacy:2', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Legacy · Choong Jung 1', 'video', null, null, null, 'taekwondo', 0, 35, 'members.html#legacy:1', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Legacy · Choong Jung 2', 'video', null, null, null, 'taekwondo', 0, 36, 'members.html#legacy:2', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('LVL1 Open Hand Form', 'video', null, '1094898268', null, 'taekwondo', 0, 37, 'members.html#xma:1', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('LVL1 Bo Staff Form', 'video', null, '1094171649', null, 'taekwondo', 0, 38, 'members.html#xma:2', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('LVL1 Kama Form', 'video', null, '1130969385', null, 'taekwondo', 0, 39, 'members.html#xma:3', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('LVL1 Double Chux Form', 'video', null, '1148543661', null, 'taekwondo', 0, 40, 'members.html#xma:4', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Jahng Bong &mdash; Full Form', 'video', null, '1175972687', 'b4c4581ccc', 'taekwondo', 0, 41, 'cb-weapons/jahng-bong.html#1', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Jahng Bong (Bo Staff) — Section 1', 'video', null, '1175971971', '0ff62e9277', 'taekwondo', 0, 42, 'cb-weapons/jahng-bong.html#2', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Jahng Bong (Bo Staff) — Section 2', 'video', null, '1175972135', '2936d5f345', 'taekwondo', 0, 43, 'cb-weapons/jahng-bong.html#3', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Jahng Bong (Bo Staff) — Section 3', 'video', null, '1175972347', 'b65b8283f5', 'taekwondo', 0, 44, 'cb-weapons/jahng-bong.html#4', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single SJB &mdash; Full Form', 'video', null, '1175973735', 'f496072094', 'taekwondo', 0, 45, 'cb-weapons/single-sjb.html#1', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Ssahng Jeol Bong (Nunchucks) — Section 1', 'video', null, '1175972920', '8b2ccc734e', 'taekwondo', 0, 46, 'cb-weapons/single-sjb.html#2', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Ssahng Jeol Bong (Nunchucks) — Section 2', 'video', null, '1175973147', '0868ba2fb0', 'taekwondo', 0, 47, 'cb-weapons/single-sjb.html#3', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Ssahng Jeol Bong (Nunchucks) — Section 3', 'video', null, '1175973410', '15b625991f', 'taekwondo', 0, 48, 'cb-weapons/single-sjb.html#4', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double SJB &mdash; Full Form', 'video', null, '1175974623', '5a95e156d3', 'taekwondo', 0, 49, 'cb-weapons/double-sjb.html#1', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Ssahng Jeol Bong (Double Nunchucks) — Section 1', 'video', null, '1175974035', 'a2ecec9109', 'taekwondo', 0, 50, 'cb-weapons/double-sjb.html#2', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Ssahng Jeol Bong (Double Nunchucks) — Section 2', 'video', null, '1175974165', 'd145e8c026', 'taekwondo', 0, 51, 'cb-weapons/double-sjb.html#3', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Ssahng Jeol Bong (Double Nunchucks) — Section 3', 'video', null, '1175974384', '7a0ccf8999', 'taekwondo', 0, 52, 'cb-weapons/double-sjb.html#4', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single BME &mdash; Full Form', 'video', null, '1175975620', '2421d6aeed', 'taekwondo', 0, 53, 'cb-weapons/single-bme.html#1', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee (Single Stick) — Section 1 &mdash; R & L', 'video', null, '1175975001', '65d8469b39', 'taekwondo', 0, 54, 'cb-weapons/single-bme.html#2', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee (Single Stick) — Section 2 &mdash; R & L', 'video', null, '1175975216', '1535d335cc', 'taekwondo', 0, 55, 'cb-weapons/single-bme.html#3', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee (Single Stick) — Section 3 &mdash; R & L', 'video', null, '1175975455', '58a273ff68', 'taekwondo', 0, 56, 'cb-weapons/single-bme.html#4', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double BME &mdash; Full Form', 'video', null, '1175976527', '6d6a7134a9', 'taekwondo', 0, 57, 'cb-weapons/double-bme.html#1', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee (Double Stick) — Section 1', 'video', null, '1175975903', '45934dfc47', 'taekwondo', 0, 58, 'cb-weapons/double-bme.html#2', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee (Double Stick) — Section 2', 'video', null, '1175976107', '448a3fcfa5', 'taekwondo', 0, 59, 'cb-weapons/double-bme.html#3', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee (Double Stick) — Section 3', 'video', null, '1175976389', '052487cc9c', 'taekwondo', 0, 60, 'cb-weapons/double-bme.html#4', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat &mdash; Full Form', 'video', null, '1175980296', '259bed5cb8', 'taekwondo', 0, 61, 'cb-weapons/ssahng-nat.html#1', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat (Kamas) — Section 1', 'video', null, '1175976885', 'daa86f7aa6', 'taekwondo', 0, 62, 'cb-weapons/ssahng-nat.html#2', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat (Kamas) — Section 2', 'video', null, '1175977304', 'd11c640230', 'taekwondo', 0, 63, 'cb-weapons/ssahng-nat.html#3', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat (Kamas) — Section 3', 'video', null, '1175977601', 'ba09398787', 'taekwondo', 0, 64, 'cb-weapons/ssahng-nat.html#4', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Gum Do (Sword) — Gum Do &mdash; Full Form', 'video', null, '1175983061', 'e0f15abe5f', 'taekwondo', 0, 65, 'cb-weapons/gum-do.html#1', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Gum Do (Sword) — Section 1', 'video', null, '1175981159', '9448638be5', 'taekwondo', 0, 66, 'cb-weapons/gum-do.html#2', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Gum Do (Sword) — Section 2', 'video', null, '1175981868', '90f646950b', 'taekwondo', 0, 67, 'cb-weapons/gum-do.html#3', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Gum Do (Sword) — Section 3', 'video', null, '1175982353', '4be4414eee', 'taekwondo', 0, 68, 'cb-weapons/gum-do.html#4', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Ssahng Jeol Bong — Segment 1', 'video', null, '1175676478', '87c9654d27', 'taekwondo', 16, 69, 'bb-weapons/single-ssahng-jeol-bong.html#1', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Ssahng Jeol Bong — Segment 2', 'video', null, '1175676699', '0e7371e7b6', 'taekwondo', 16, 70, 'bb-weapons/single-ssahng-jeol-bong.html#2', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Ssahng Jeol Bong — Segment 3', 'video', null, '1175676883', 'a592f27b5c', 'taekwondo', 16, 71, 'bb-weapons/single-ssahng-jeol-bong.html#3', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Ssahng Jeol Bong — Segment 4', 'video', null, '1175677150', '49ef9fc904', 'taekwondo', 16, 72, 'bb-weapons/single-ssahng-jeol-bong.html#4', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Ssahng Jeol Bong — Segment 5', 'video', null, '1175677379', '332cf1b204', 'taekwondo', 16, 73, 'bb-weapons/single-ssahng-jeol-bong.html#5', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Ssahng Jeol Bong — Segment 6', 'video', null, '1175677594', '6c321a4b9f', 'taekwondo', 16, 74, 'bb-weapons/single-ssahng-jeol-bong.html#6', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Ssahng Jeol Bong — Segment 7', 'video', null, '1175677944', '2668a0b68a', 'taekwondo', 16, 75, 'bb-weapons/single-ssahng-jeol-bong.html#7', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Ssahng Jeol Bong — Segment 8', 'video', null, '1175678152', '469a51760e', 'taekwondo', 16, 76, 'bb-weapons/single-ssahng-jeol-bong.html#8', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Ssahng Jeol Bong — Segment 9', 'video', null, '1175678447', 'ecaea92f63', 'taekwondo', 16, 77, 'bb-weapons/single-ssahng-jeol-bong.html#9', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Ssahng Jeol Bong — Ssahng Jeol Bong Form', 'video', null, '1175678671', '1399bea03c', 'taekwondo', 16, 78, 'bb-weapons/single-ssahng-jeol-bong.html#10', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Ssahng Jeol Bong — Pro Tip For Segment 3', 'video', null, '1175680003', 'aa401ad1a1', 'taekwondo', 16, 79, 'bb-weapons/single-ssahng-jeol-bong.html#11', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Ssahng Jeol Bong — Pro Tip Footwork For Segment 3', 'video', null, '1175680783', '9a4f69f777', 'taekwondo', 16, 80, 'bb-weapons/single-ssahng-jeol-bong.html#12', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Ssahng Jeol Bong — Pro Tip for Segment 4', 'video', null, '1175681036', '2aef83b4af', 'taekwondo', 16, 81, 'bb-weapons/single-ssahng-jeol-bong.html#13', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Ssahng Jeol Bong — Pro Tip for Segment 5', 'video', null, '1175681846', '8218587d1f', 'taekwondo', 16, 82, 'bb-weapons/single-ssahng-jeol-bong.html#14', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Ssahng Jeol Bong — Pro Tip for Segment 6', 'video', null, '1175820884', 'ce6a032e02', 'taekwondo', 16, 83, 'bb-weapons/single-ssahng-jeol-bong.html#15', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Ssahng Jeol Bong — Pro Tip for Segment 7', 'video', null, '1175821853', '837c52458e', 'taekwondo', 16, 84, 'bb-weapons/single-ssahng-jeol-bong.html#16', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Ssahng Jeol Bong — Pro Tip for Segments 7 and 8', 'video', null, '1175822392', '9eeb65a227', 'taekwondo', 16, 85, 'bb-weapons/single-ssahng-jeol-bong.html#17', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Ssahng Jeol Bong — Pro Tip For Segment 2', 'video', null, '1175948449', 'c96b4a9589', 'taekwondo', 16, 86, 'bb-weapons/single-ssahng-jeol-bong.html#18', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Ssahng Jeol Bong — Partner Training Drill Level 1', 'video', null, '1175822823', '0776401963', 'taekwondo', 16, 87, 'bb-weapons/single-ssahng-jeol-bong.html#19', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Ssahng Jeol Bong — Partner Training Drill Level 2', 'video', null, '1175823014', 'adc8417a90', 'taekwondo', 16, 88, 'bb-weapons/single-ssahng-jeol-bong.html#20', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Ssahng Jeol Bong — Partner Training Drill Level 3', 'video', null, '1175823126', '368452dd7b', 'taekwondo', 16, 89, 'bb-weapons/single-ssahng-jeol-bong.html#21', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Ssahng Jeol Bong — Partner Training Drill Level 4', 'video', null, '1175823338', 'f4ac9b157c', 'taekwondo', 16, 90, 'bb-weapons/single-ssahng-jeol-bong.html#22', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee — Segment 1', 'video', null, '1175823530', '4d9d1e728c', 'taekwondo', 16, 91, 'bb-weapons/single-bahng-mahng-ee.html#1', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee — Segment 2', 'video', null, '1175823723', '076c952447', 'taekwondo', 16, 92, 'bb-weapons/single-bahng-mahng-ee.html#2', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee — Segment 3', 'video', null, '1175824066', 'f15b57c1a9', 'taekwondo', 16, 93, 'bb-weapons/single-bahng-mahng-ee.html#3', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee — Segment 4', 'video', null, '1175840800', '8238347e95', 'taekwondo', 16, 94, 'bb-weapons/single-bahng-mahng-ee.html#4', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee — Segment 5', 'video', null, '1175841510', 'b07cfe4a91', 'taekwondo', 16, 95, 'bb-weapons/single-bahng-mahng-ee.html#5', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee — Segment 6', 'video', null, '1175842248', 'af6bbe4d80', 'taekwondo', 16, 96, 'bb-weapons/single-bahng-mahng-ee.html#6', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee — Segment 7', 'video', null, '1175824553', '5a9b3ede46', 'taekwondo', 16, 97, 'bb-weapons/single-bahng-mahng-ee.html#7', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee — Segment 8', 'video', null, '1175842512', '4f3a1bfa3a', 'taekwondo', 16, 98, 'bb-weapons/single-bahng-mahng-ee.html#8', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee — Segment 9', 'video', null, '1175842742', '5816ed4fe7', 'taekwondo', 16, 99, 'bb-weapons/single-bahng-mahng-ee.html#9', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee — Segment 10', 'video', null, '1175842945', 'a2db8075df', 'taekwondo', 16, 100, 'bb-weapons/single-bahng-mahng-ee.html#10', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee — Segment 11', 'video', null, '1175843155', '092ca8549f', 'taekwondo', 16, 101, 'bb-weapons/single-bahng-mahng-ee.html#11', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee — Segment 12', 'video', null, '1175843358', 'fd0efbe866', 'taekwondo', 16, 102, 'bb-weapons/single-bahng-mahng-ee.html#12', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee — Segment 13', 'video', null, '1175843667', '4f195f977e', 'taekwondo', 16, 103, 'bb-weapons/single-bahng-mahng-ee.html#13', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee — Form*', 'video', null, '1175843895', 'ef12a610fa', 'taekwondo', 16, 104, 'bb-weapons/single-bahng-mahng-ee.html#14', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee — Pro Tip for Segment 2', 'video', null, '1175844356', 'f676b629c1', 'taekwondo', 16, 105, 'bb-weapons/single-bahng-mahng-ee.html#15', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee — Pro Tip for Segment 3', 'video', null, '1175844577', '8483d4f42d', 'taekwondo', 16, 106, 'bb-weapons/single-bahng-mahng-ee.html#16', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee — Pro Tip for Segment 4', 'video', null, '1175844666', 'a5e152a4ad', 'taekwondo', 16, 107, 'bb-weapons/single-bahng-mahng-ee.html#17', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee — Pro Tip for Segment 5', 'video', null, '1175844759', '0f6c118c09', 'taekwondo', 16, 108, 'bb-weapons/single-bahng-mahng-ee.html#18', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee — Pro Tip for Segments 6 and 7', 'video', null, '1175844868', '4595c4d781', 'taekwondo', 16, 109, 'bb-weapons/single-bahng-mahng-ee.html#19', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee — Pro Tip for Segment 9', 'video', null, '1175845055', '0e1c88cb6d', 'taekwondo', 16, 110, 'bb-weapons/single-bahng-mahng-ee.html#20', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee — Pro Tip for Segment 10', 'video', null, '1175845181', 'ff72d3aa35', 'taekwondo', 16, 111, 'bb-weapons/single-bahng-mahng-ee.html#21', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee — Pro Tip for Segment 11', 'video', null, '1175845304', '4aeba8bb03', 'taekwondo', 16, 112, 'bb-weapons/single-bahng-mahng-ee.html#22', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee — Pro Tip for Segment 12', 'video', null, '1175845465', 'b81682f035', 'taekwondo', 16, 113, 'bb-weapons/single-bahng-mahng-ee.html#23', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee — Pro Tip for Segment 13', 'video', null, '1175845631', '28406ff7b2', 'taekwondo', 16, 114, 'bb-weapons/single-bahng-mahng-ee.html#24', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee — Pro Tip Bahng Mahng Ee 1-5 count Partner Drills', 'video', null, '1175845801', 'cf669ee100', 'taekwondo', 16, 115, 'bb-weapons/single-bahng-mahng-ee.html#25', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee — Pro Tip Bahng Mahng Ee 6 count Partner Drill', 'video', null, '1175846457', '0e468977e3', 'taekwondo', 16, 116, 'bb-weapons/single-bahng-mahng-ee.html#26', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee — Pro Tip Bahng Mahng Ee 8 count Partner Drill', 'video', null, '1175846755', 'c87e340a81', 'taekwondo', 16, 117, 'bb-weapons/single-bahng-mahng-ee.html#27', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Single Bahng Mahng Ee — Pro Tip Bahng Mahng Ee 10 count Partner Drill', 'video', null, '1175847198', '47c47b1d6e', 'taekwondo', 16, 118, 'bb-weapons/single-bahng-mahng-ee.html#28', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Segment 1', 'video', null, '1175847840', '7924c5c4fe', 'taekwondo', 16, 119, 'bb-weapons/mid-range-jahng-bong.html#1', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Segment 2', 'video', null, '1175847976', '58decb16c3', 'taekwondo', 16, 120, 'bb-weapons/mid-range-jahng-bong.html#2', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Segment 3', 'video', null, '1175848134', '8c5a7e5c45', 'taekwondo', 16, 121, 'bb-weapons/mid-range-jahng-bong.html#3', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Segment 4', 'video', null, '1175848262', 'c03cdf6e78', 'taekwondo', 16, 122, 'bb-weapons/mid-range-jahng-bong.html#4', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Segment 5', 'video', null, '1175848384', '1ad8dc637b', 'taekwondo', 16, 123, 'bb-weapons/mid-range-jahng-bong.html#5', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Segment 6', 'video', null, '1175848608', '38e867adf3', 'taekwondo', 16, 124, 'bb-weapons/mid-range-jahng-bong.html#6', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Segment 7', 'video', null, '1175848797', '30724f717c', 'taekwondo', 16, 125, 'bb-weapons/mid-range-jahng-bong.html#7', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Segment 8', 'video', null, '1175849056', '7039e8da2f', 'taekwondo', 16, 126, 'bb-weapons/mid-range-jahng-bong.html#8', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Segment 9', 'video', null, '1175849196', '1c9b3c1434', 'taekwondo', 16, 127, 'bb-weapons/mid-range-jahng-bong.html#9', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Segment 10', 'video', null, '1175849265', '4327bd136f', 'taekwondo', 16, 128, 'bb-weapons/mid-range-jahng-bong.html#10', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Segment 11', 'video', null, '1175849422', '53703a56f1', 'taekwondo', 16, 129, 'bb-weapons/mid-range-jahng-bong.html#11', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Segment 12', 'video', null, '1175849571', '3850d13c9d', 'taekwondo', 16, 130, 'bb-weapons/mid-range-jahng-bong.html#12', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Segment 13', 'video', null, '1175849689', 'd1419f77d4', 'taekwondo', 16, 131, 'bb-weapons/mid-range-jahng-bong.html#13', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Segment 14', 'video', null, '1175849928', 'ed69a729da', 'taekwondo', 16, 132, 'bb-weapons/mid-range-jahng-bong.html#14', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Segment 15', 'video', null, '1175850055', 'dec9c99bfc', 'taekwondo', 16, 133, 'bb-weapons/mid-range-jahng-bong.html#15', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Segment 16', 'video', null, '1175850208', 'e0c6acf868', 'taekwondo', 16, 134, 'bb-weapons/mid-range-jahng-bong.html#16', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Segment 17 Alternate View*', 'video', null, '1175850360', 'ffae3a7993', 'taekwondo', 16, 135, 'bb-weapons/mid-range-jahng-bong.html#17', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Segment 17', 'video', null, '1175850473', 'a680cf1268', 'taekwondo', 16, 136, 'bb-weapons/mid-range-jahng-bong.html#18', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Segment 18 Alternate View*', 'video', null, '1175850652', '3b25c749d7', 'taekwondo', 16, 137, 'bb-weapons/mid-range-jahng-bong.html#19', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Segment 18', 'video', null, '1175850824', '769d22dd11', 'taekwondo', 16, 138, 'bb-weapons/mid-range-jahng-bong.html#20', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Segment 19', 'video', null, '1175850919', 'fbb81fddd4', 'taekwondo', 16, 139, 'bb-weapons/mid-range-jahng-bong.html#21', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Segment 20', 'video', null, '1175851057', '99448ec394', 'taekwondo', 16, 140, 'bb-weapons/mid-range-jahng-bong.html#22', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Full Form', 'video', null, '1175851222', 'd143db0f44', 'taekwondo', 16, 141, 'bb-weapons/mid-range-jahng-bong.html#23', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Pro Tip for Segment 1', 'video', null, '1175851571', '7d91cdf72a', 'taekwondo', 16, 142, 'bb-weapons/mid-range-jahng-bong.html#24', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Pro Tip for Segment 2', 'video', null, '1175851632', '5d1377b816', 'taekwondo', 16, 143, 'bb-weapons/mid-range-jahng-bong.html#25', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Pro Tip for Segment 3', 'video', null, '1175851784', '62844d83b3', 'taekwondo', 16, 144, 'bb-weapons/mid-range-jahng-bong.html#26', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Pro Tip for Segment 4', 'video', null, '1175851912', '5d55d672d1', 'taekwondo', 16, 145, 'bb-weapons/mid-range-jahng-bong.html#27', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Pro Tip for Segment 5', 'video', null, '1175852034', '49962e962f', 'taekwondo', 16, 146, 'bb-weapons/mid-range-jahng-bong.html#28', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Pro Tip for Segment 7', 'video', null, '1175852188', 'f6ab942779', 'taekwondo', 16, 147, 'bb-weapons/mid-range-jahng-bong.html#29', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Pro Tip for Segments 8 and 9', 'video', null, '1175852281', '02e0362c3b', 'taekwondo', 16, 148, 'bb-weapons/mid-range-jahng-bong.html#30', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Pro Tip for Segment 12', 'video', null, '1175852381', '1105461b61', 'taekwondo', 16, 149, 'bb-weapons/mid-range-jahng-bong.html#31', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Pro Tip for Segment 13', 'video', null, '1175852531', 'e074c5f487', 'taekwondo', 16, 150, 'bb-weapons/mid-range-jahng-bong.html#32', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Pro Tip for Segments 14 and 15', 'video', null, '1175852628', 'e892c9e22c', 'taekwondo', 16, 151, 'bb-weapons/mid-range-jahng-bong.html#33', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Pro Tip for Segment 17', 'video', null, '1175852789', 'cbb10f5b30', 'taekwondo', 16, 152, 'bb-weapons/mid-range-jahng-bong.html#34', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Pro Tip for Segment 18', 'video', null, '1175852871', '0c0b98f6c2', 'taekwondo', 16, 153, 'bb-weapons/mid-range-jahng-bong.html#35', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Pro Tip for Segments 18 and 19', 'video', null, '1175852967', 'fd15ed5bac', 'taekwondo', 16, 154, 'bb-weapons/mid-range-jahng-bong.html#36', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Pro Tip for Segment 20', 'video', null, '1175853055', '296ab4889c', 'taekwondo', 16, 155, 'bb-weapons/mid-range-jahng-bong.html#37', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Mid-Range Jahng Bong — Pro Tip- Strikes in the Lines', 'video', null, '1175853185', '966c0f2495', 'taekwondo', 16, 156, 'bb-weapons/mid-range-jahng-bong.html#38', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Gum Do — Protech Level 1 Practical Demo #1', 'video', null, '1175853623', '835f896844', 'taekwondo', 16, 157, 'bb-weapons/gum-do.html#1', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Gum Do — Protech Level 1 Practical Demo #2', 'video', null, '1175853676', '87a68a5e6f', 'taekwondo', 16, 158, 'bb-weapons/gum-do.html#2', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Gum Do — Protech Level 1 - Footwork 1', 'video', null, '1175853744', '2617f4c5cb', 'taekwondo', 16, 159, 'bb-weapons/gum-do.html#3', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Gum Do — Protech Level 1 - Footwork 2', 'video', null, '1175854098', 'd850a44284', 'taekwondo', 16, 160, 'bb-weapons/gum-do.html#4', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Gum Do — Protech Level 1 - Footwork 3', 'video', null, '1175854255', '6f67477a68', 'taekwondo', 16, 161, 'bb-weapons/gum-do.html#5', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Gum Do — Protech Level 1 - Footwork 4', 'video', null, '1175854499', '257d20f7bb', 'taekwondo', 16, 162, 'bb-weapons/gum-do.html#6', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Gum Do — Protech Level 1 - Segments', 'video', null, '1175854723', 'eed92aa827', 'taekwondo', 16, 163, 'bb-weapons/gum-do.html#7', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Gum Do — Protech Level 1 Full Form', 'video', null, '1175856575', '51ea83ac09', 'taekwondo', 16, 164, 'bb-weapons/gum-do.html#8', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Gum Do — Protech Level 1 Segment Breakdown Front View', 'video', null, '1175950537', '1437231e27', 'taekwondo', 16, 165, 'bb-weapons/gum-do.html#9', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Gum Do — Protech Level 1 Segment Breakdown Rear View', 'video', null, '1175953030', '6bcb74f200', 'taekwondo', 16, 166, 'bb-weapons/gum-do.html#10', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Oh Sung Do — Form Segment 1', 'video', null, '1175856975', '6786ba4091', 'taekwondo', 16, 167, 'bb-weapons/oh-sung-do.html#1', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Oh Sung Do — Form Segment 2', 'video', null, '1175857330', '867bf8b870', 'taekwondo', 16, 168, 'bb-weapons/oh-sung-do.html#2', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Oh Sung Do — Form Segment 3', 'video', null, '1175857567', '525251888f', 'taekwondo', 16, 169, 'bb-weapons/oh-sung-do.html#3', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Oh Sung Do — Form Segment 4', 'video', null, '1175857796', '8e32e4ab47', 'taekwondo', 16, 170, 'bb-weapons/oh-sung-do.html#4', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Oh Sung Do — Form Segment 5', 'video', null, '1175857996', 'c6548f3b0d', 'taekwondo', 16, 171, 'bb-weapons/oh-sung-do.html#5', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Oh Sung Do — Form Segment 6', 'video', null, '1175858154', '0c50060ff7', 'taekwondo', 16, 172, 'bb-weapons/oh-sung-do.html#6', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Oh Sung Do — Form Segment 7', 'video', null, '1175858448', 'eabd41d28e', 'taekwondo', 16, 173, 'bb-weapons/oh-sung-do.html#7', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Oh Sung Do — Form Segment 8', 'video', null, '1175858703', '7f8740e6be', 'taekwondo', 16, 174, 'bb-weapons/oh-sung-do.html#8', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Oh Sung Do — Form Segment 9', 'video', null, '1175858962', '8a363d0a4d', 'taekwondo', 16, 175, 'bb-weapons/oh-sung-do.html#9', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Oh Sung Do — Form Segment 10', 'video', null, '1175859161', 'f4aede31e3', 'taekwondo', 16, 176, 'bb-weapons/oh-sung-do.html#10', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Oh Sung Do — Form Segment 11', 'video', null, '1175859361', 'd9a2c3414c', 'taekwondo', 16, 177, 'bb-weapons/oh-sung-do.html#11', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Oh Sung Do — Form Segment 12', 'video', null, '1175859539', '78b73d210b', 'taekwondo', 16, 178, 'bb-weapons/oh-sung-do.html#12', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Oh Sung Do — Form Segment 13', 'video', null, '1175859637', 'c6556be9e2', 'taekwondo', 16, 179, 'bb-weapons/oh-sung-do.html#13', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Oh Sung Do — Form Segment 14', 'video', null, '1175859760', '13fe997906', 'taekwondo', 16, 180, 'bb-weapons/oh-sung-do.html#14', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Oh Sung Do — Form Segment 15', 'video', null, '1175859942', '1b3b91a40f', 'taekwondo', 16, 181, 'bb-weapons/oh-sung-do.html#15', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Oh Sung Do — Form Segment 16', 'video', null, '1175860074', 'cbc6622de1', 'taekwondo', 16, 182, 'bb-weapons/oh-sung-do.html#16', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Oh Sung Do — Full Form', 'video', null, '1175860304', '40f01b86e6', 'taekwondo', 16, 183, 'bb-weapons/oh-sung-do.html#17', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Oh Sung Do — Drill 1', 'video', null, '1175860695', '454ad7f005', 'taekwondo', 16, 184, 'bb-weapons/oh-sung-do.html#18', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Oh Sung Do — Drill 2', 'video', null, '1175860951', 'f97517b098', 'taekwondo', 16, 185, 'bb-weapons/oh-sung-do.html#19', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Oh Sung Do — Drill 3', 'video', null, '1175861207', '2b45651c78', 'taekwondo', 16, 186, 'bb-weapons/oh-sung-do.html#20', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Oh Sung Do — Drill 4', 'video', null, '1175861587', '5e21514ba0', 'taekwondo', 16, 187, 'bb-weapons/oh-sung-do.html#21', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Oh Sung Do — Drill 5', 'video', null, '1175861723', '7c8c95ca8a', 'taekwondo', 16, 188, 'bb-weapons/oh-sung-do.html#22', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Oh Sung Do — Drill 6', 'video', null, '1175861860', '231571c54c', 'taekwondo', 16, 189, 'bb-weapons/oh-sung-do.html#23', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Oh Sung Do — Drill 7', 'video', null, '1175861959', '853ac56371', 'taekwondo', 16, 190, 'bb-weapons/oh-sung-do.html#24', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Oh Sung Do — Drill 8', 'video', null, '1175862246', '5c6a194ab7', 'taekwondo', 16, 191, 'bb-weapons/oh-sung-do.html#25', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Oh Sung Do — Drill 9', 'video', null, '1175862395', '34ce476a4f', 'taekwondo', 16, 192, 'bb-weapons/oh-sung-do.html#26', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Ssahng Jeol Bong Segment 1', 'video', null, '1175862484', 'e90f1b96f3', 'taekwondo', 16, 193, 'bb-weapons/double-ssahng-jeol-bahng.html#1', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Ssahng Jeol Bong Segment 2', 'video', null, '1175862763', '0f2602f069', 'taekwondo', 16, 194, 'bb-weapons/double-ssahng-jeol-bahng.html#2', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Ssahng Jeol Bong Segment 3', 'video', null, '1175863004', 'bdd11bb11a', 'taekwondo', 16, 195, 'bb-weapons/double-ssahng-jeol-bahng.html#3', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Ssahng Jeol Bong Segment 4', 'video', null, '1175863284', 'fb8cab73b2', 'taekwondo', 16, 196, 'bb-weapons/double-ssahng-jeol-bahng.html#4', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Ssahng Jeol Bong Segments 1-4 Overview', 'video', null, '1175863459', '8092736603', 'taekwondo', 16, 197, 'bb-weapons/double-ssahng-jeol-bahng.html#5', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Ssahng Jeol Bong Segment 5', 'video', null, '1175863650', '149d20f5bd', 'taekwondo', 16, 198, 'bb-weapons/double-ssahng-jeol-bahng.html#6', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Ssahng Jeol Bong Segment 6', 'video', null, '1175863867', 'ac08bf3b87', 'taekwondo', 16, 199, 'bb-weapons/double-ssahng-jeol-bahng.html#7', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Ssahng Jeol Bong Segment 7', 'video', null, '1175864033', 'eb56aa8bdf', 'taekwondo', 16, 200, 'bb-weapons/double-ssahng-jeol-bahng.html#8', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Ssahng Jeol Bong Segment 8', 'video', null, '1175864223', 'e5d29e1305', 'taekwondo', 16, 201, 'bb-weapons/double-ssahng-jeol-bahng.html#9', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Ssahng Jeol Bong Segment 9', 'video', null, '1175864497', 'ed17d3add8', 'taekwondo', 16, 202, 'bb-weapons/double-ssahng-jeol-bahng.html#10', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Ssahng Jeol Bong Full Form', 'video', null, '1175864705', '325031d3bc', 'taekwondo', 16, 203, 'bb-weapons/double-ssahng-jeol-bahng.html#11', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Ssahng Jeol Bong Pro Tip - #1 Count', 'video', null, '1175864944', '75ad83a831', 'taekwondo', 16, 204, 'bb-weapons/double-ssahng-jeol-bahng.html#12', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Ssahng Jeol Bong Pro Tip - #2 Count', 'video', null, '1175865156', 'c2cd589fd4', 'taekwondo', 16, 205, 'bb-weapons/double-ssahng-jeol-bahng.html#13', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Ssahng Jeol Bong Pro Tip - #3 Count', 'video', null, '1175865231', '33d82b32c4', 'taekwondo', 16, 206, 'bb-weapons/double-ssahng-jeol-bahng.html#14', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Ssahng Jeol Bong Pro Tip - #4 Count', 'video', null, '1175865390', 'f73a7c1cd9', 'taekwondo', 16, 207, 'bb-weapons/double-ssahng-jeol-bahng.html#15', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Ssahng Jeol Bong Pro Tip - #5 Count', 'video', null, '1175865682', '5f873e381a', 'taekwondo', 16, 208, 'bb-weapons/double-ssahng-jeol-bahng.html#16', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Ssahng Jeol Bong Pro Tip - #6 Count', 'video', null, '1175865862', '0ac8b814a9', 'taekwondo', 16, 209, 'bb-weapons/double-ssahng-jeol-bahng.html#17', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Ssahng Jeol Bong Pro Tip - #7 Count', 'video', null, '1175866103', 'bc81b2516a', 'taekwondo', 16, 210, 'bb-weapons/double-ssahng-jeol-bahng.html#18', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Ssahng Jeol Bong Pro Tip - #8 Count', 'video', null, '1175866364', 'e9959e0c3d', 'taekwondo', 16, 211, 'bb-weapons/double-ssahng-jeol-bahng.html#19', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Ssahng Jeol Bong Pro Tip - #9 Count', 'video', null, '1175866539', '4372466dfa', 'taekwondo', 16, 212, 'bb-weapons/double-ssahng-jeol-bahng.html#20', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Ssahng Jeol Bong Pro Tip - Defense Triple Step', 'video', null, '1175866839', '21676e222b', 'taekwondo', 16, 213, 'bb-weapons/double-ssahng-jeol-bahng.html#21', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Ssahng Jeol Bong Pro Tip - Finger Catch', 'video', null, '1175866944', '108a7d4d71', 'taekwondo', 16, 214, 'bb-weapons/double-ssahng-jeol-bahng.html#22', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee — Form Segment 1', 'video', null, '1175867239', '5f1d8f65e8', 'taekwondo', 16, 215, 'bb-weapons/double-bahng-mahng-ee.html#1', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee — Form Segment 2', 'video', null, '1175867458', '955b5b7834', 'taekwondo', 16, 216, 'bb-weapons/double-bahng-mahng-ee.html#2', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee — Form Segment 3', 'video', null, '1175868097', 'fb887dbb2f', 'taekwondo', 16, 217, 'bb-weapons/double-bahng-mahng-ee.html#3', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee — Form Segment 4', 'video', null, '1175868290', '3f49d8aed8', 'taekwondo', 16, 218, 'bb-weapons/double-bahng-mahng-ee.html#4', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee — Form Segment 5', 'video', null, '1175868471', '537e3bbcb7', 'taekwondo', 16, 219, 'bb-weapons/double-bahng-mahng-ee.html#5', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee — Form Segment 6', 'video', null, '1175868636', '84e9bd65be', 'taekwondo', 16, 220, 'bb-weapons/double-bahng-mahng-ee.html#6', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee — Form Segment 7', 'video', null, '1175870958', 'f92420114f', 'taekwondo', 16, 221, 'bb-weapons/double-bahng-mahng-ee.html#7', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee — Form Segment 8', 'video', null, '1175871097', '08e5c03de0', 'taekwondo', 16, 222, 'bb-weapons/double-bahng-mahng-ee.html#8', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee — Form Segment 9', 'video', null, '1175872850', '44b733d0e2', 'taekwondo', 16, 223, 'bb-weapons/double-bahng-mahng-ee.html#9', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee — Form Segment 10', 'video', null, '1175873560', 'd5c1bb4ad4', 'taekwondo', 16, 224, 'bb-weapons/double-bahng-mahng-ee.html#10', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee — Form Segment 11', 'video', null, '1175873684', '506e1ef670', 'taekwondo', 16, 225, 'bb-weapons/double-bahng-mahng-ee.html#11', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee — Form Segment 12', 'video', null, '1175873833', '29ad3ea217', 'taekwondo', 16, 226, 'bb-weapons/double-bahng-mahng-ee.html#12', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee — Form Segment 13', 'video', null, '1175873950', '50ae1b630d', 'taekwondo', 16, 227, 'bb-weapons/double-bahng-mahng-ee.html#13', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee — Form Segment 14', 'video', null, '1175874598', '44183d9877', 'taekwondo', 16, 228, 'bb-weapons/double-bahng-mahng-ee.html#14', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee — Full Form Overview', 'video', null, '1175876419', '05193adc39', 'taekwondo', 16, 229, 'bb-weapons/double-bahng-mahng-ee.html#15', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee — Full Form', 'video', null, '1175880569', 'a4590b3196', 'taekwondo', 16, 230, 'bb-weapons/double-bahng-mahng-ee.html#16', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee — Drill 1', 'video', null, '1175884327', '2392441e46', 'taekwondo', 16, 231, 'bb-weapons/double-bahng-mahng-ee.html#17', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee — Drill 2', 'video', null, '1175886116', 'dcc15c9bbc', 'taekwondo', 16, 232, 'bb-weapons/double-bahng-mahng-ee.html#18', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee — Drill 3', 'video', null, '1175887722', '07662be15e', 'taekwondo', 16, 233, 'bb-weapons/double-bahng-mahng-ee.html#19', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee — Drill 4', 'video', null, '1175888912', '1982710495', 'taekwondo', 16, 234, 'bb-weapons/double-bahng-mahng-ee.html#20', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee — Drill 5', 'video', null, '1175889203', '73d291a1d7', 'taekwondo', 16, 235, 'bb-weapons/double-bahng-mahng-ee.html#21', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee — Drill 6', 'video', null, '1175889389', '21446db91a', 'taekwondo', 16, 236, 'bb-weapons/double-bahng-mahng-ee.html#22', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee — Drill 7', 'video', null, '1175889741', '4c1aaf0aac', 'taekwondo', 16, 237, 'bb-weapons/double-bahng-mahng-ee.html#23', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee — Drill 8', 'video', null, '1175889956', '606145ed3c', 'taekwondo', 16, 238, 'bb-weapons/double-bahng-mahng-ee.html#24', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Double Bahng Mahng Ee — Drill 9', 'video', null, '1175890252', '134b9c563d', 'taekwondo', 16, 239, 'bb-weapons/double-bahng-mahng-ee.html#25', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat — Segment 1', 'video', null, '1175890442', 'e5a1b89449', 'taekwondo', 16, 240, 'bb-weapons/ssahng-nat.html#1', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat — Segment 2', 'video', null, '1175890618', '4126acdf5e', 'taekwondo', 16, 241, 'bb-weapons/ssahng-nat.html#2', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat — Segment 3', 'video', null, '1175890745', '7badbc1ae1', 'taekwondo', 16, 242, 'bb-weapons/ssahng-nat.html#3', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat — Segment 4', 'video', null, '1175890847', '9563dc4096', 'taekwondo', 16, 243, 'bb-weapons/ssahng-nat.html#4', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat — Segment 5', 'video', null, '1175890950', '7d60d686c4', 'taekwondo', 16, 244, 'bb-weapons/ssahng-nat.html#5', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat — Segment 6', 'video', null, '1175891126', 'f8cd3ea2ff', 'taekwondo', 16, 245, 'bb-weapons/ssahng-nat.html#6', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat — Segment 7', 'video', null, '1175891231', '32578769b9', 'taekwondo', 16, 246, 'bb-weapons/ssahng-nat.html#7', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat — Segment 8', 'video', null, '1175891489', 'acc76d6a8f', 'taekwondo', 16, 247, 'bb-weapons/ssahng-nat.html#8', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat — Segment 9', 'video', null, '1175891640', '0ab12e0467', 'taekwondo', 16, 248, 'bb-weapons/ssahng-nat.html#9', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat — Segment 10', 'video', null, '1175891735', '51cdf15cca', 'taekwondo', 16, 249, 'bb-weapons/ssahng-nat.html#10', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat — Segment 11', 'video', null, '1175891852', 'bbf00e45cf', 'taekwondo', 16, 250, 'bb-weapons/ssahng-nat.html#11', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat — Segment 12', 'video', null, '1175891961', '8a915de8ca', 'taekwondo', 16, 251, 'bb-weapons/ssahng-nat.html#12', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat — Segment 13', 'video', null, '1175892089', '68b035d997', 'taekwondo', 16, 252, 'bb-weapons/ssahng-nat.html#13', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat — Segment 14', 'video', null, '1175892353', 'b6850081fd', 'taekwondo', 16, 253, 'bb-weapons/ssahng-nat.html#14', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat — Segment 15', 'video', null, '1175892506', 'a9f4e0d885', 'taekwondo', 16, 254, 'bb-weapons/ssahng-nat.html#15', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat — Segment 16', 'video', null, '1175892592', '0782cd15bc', 'taekwondo', 16, 255, 'bb-weapons/ssahng-nat.html#16', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat — Segment 17', 'video', null, '1175892732', '786ca35256', 'taekwondo', 16, 256, 'bb-weapons/ssahng-nat.html#17', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat — Segment 18', 'video', null, '1175892825', '56d25481db', 'taekwondo', 16, 257, 'bb-weapons/ssahng-nat.html#18', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat — Segment 19', 'video', null, '1175892987', 'e8ba8a513c', 'taekwondo', 16, 258, 'bb-weapons/ssahng-nat.html#19', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat — Full Form', 'video', null, '1175893203', 'a5cb7bc64e', 'taekwondo', 16, 259, 'bb-weapons/ssahng-nat.html#20', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat — Full Pro Tip - Footwork', 'video', null, '1175893613', '8bce936f1f', 'taekwondo', 16, 260, 'bb-weapons/ssahng-nat.html#21', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat — Pro Tip - Stabs, Strikes & Lines Close up', 'video', null, '1175893794', 'dd5f1267de', 'taekwondo', 16, 261, 'bb-weapons/ssahng-nat.html#22', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat — Pro Tip - Rolls', 'video', null, '1175893971', '288ce85df7', 'taekwondo', 16, 262, 'bb-weapons/ssahng-nat.html#23', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat — Pro Tip - Kick Combination', 'video', null, '1175894152', 'ac6edaadde', 'taekwondo', 16, 263, 'bb-weapons/ssahng-nat.html#24', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat — Pro Tip - Inverted Grip', 'video', null, '1175894341', 'f61560f78d', 'taekwondo', 16, 264, 'bb-weapons/ssahng-nat.html#25', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat — Pro Tip - C-Cuts', 'video', null, '1175894550', 'fe869ab8fc', 'taekwondo', 16, 265, 'bb-weapons/ssahng-nat.html#26', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Ssahng Nat — Pro Tip - 4 Way Cut', 'video', null, '1175894766', '2ee0daec65', 'taekwondo', 16, 266, 'bb-weapons/ssahng-nat.html#27', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Long Range Jahng Bong — Segment 1', 'video', null, '1175895036', '336ad8d522', 'taekwondo', 16, 267, 'bb-weapons/long-range-jahng-bong.html#1', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Long Range Jahng Bong — Segment 2', 'video', null, '1175895208', '037302ca8d', 'taekwondo', 16, 268, 'bb-weapons/long-range-jahng-bong.html#2', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Long Range Jahng Bong — Segment 3', 'video', null, '1175895355', 'de290216de', 'taekwondo', 16, 269, 'bb-weapons/long-range-jahng-bong.html#3', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Long Range Jahng Bong — Segment 4', 'video', null, '1175895512', 'ad90de083a', 'taekwondo', 16, 270, 'bb-weapons/long-range-jahng-bong.html#4', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Long Range Jahng Bong — Segment 5', 'video', null, '1175895711', 'bf6494475a', 'taekwondo', 16, 271, 'bb-weapons/long-range-jahng-bong.html#5', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Long Range Jahng Bong — Segment 6', 'video', null, '1175895845', 'c340ea38fb', 'taekwondo', 16, 272, 'bb-weapons/long-range-jahng-bong.html#6', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Long Range Jahng Bong — Segment 7', 'video', null, '1175895973', '5859f19c18', 'taekwondo', 16, 273, 'bb-weapons/long-range-jahng-bong.html#7', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Long Range Jahng Bong — Segment 8', 'video', null, '1175896090', 'c1a4a18e94', 'taekwondo', 16, 274, 'bb-weapons/long-range-jahng-bong.html#8', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Long Range Jahng Bong — Segment 9', 'video', null, '1175896346', '691f177750', 'taekwondo', 16, 275, 'bb-weapons/long-range-jahng-bong.html#9', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Long Range Jahng Bong — Segment 10', 'video', null, '1175896523', '2f52151e0f', 'taekwondo', 16, 276, 'bb-weapons/long-range-jahng-bong.html#10', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Long Range Jahng Bong — Segment 11', 'video', null, '1175896720', '87ee03b291', 'taekwondo', 16, 277, 'bb-weapons/long-range-jahng-bong.html#11', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Long Range Jahng Bong — Segment 12', 'video', null, '1175896996', '9a67453faf', 'taekwondo', 16, 278, 'bb-weapons/long-range-jahng-bong.html#12', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Long Range Jahng Bong — Segment 13', 'video', null, '1175897239', 'dcb64757d1', 'taekwondo', 16, 279, 'bb-weapons/long-range-jahng-bong.html#13', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Long Range Jahng Bong — Segment 14', 'video', null, '1175897632', 'ebf9aa3c23', 'taekwondo', 16, 280, 'bb-weapons/long-range-jahng-bong.html#14', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Long Range Jahng Bong — Segment 15', 'video', null, '1175898101', 'a254da031b', 'taekwondo', 16, 281, 'bb-weapons/long-range-jahng-bong.html#15', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Long Range Jahng Bong — Segment 16', 'video', null, '1175898290', '2ea2ddfb76', 'taekwondo', 16, 282, 'bb-weapons/long-range-jahng-bong.html#16', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Long Range Jahng Bong — Full Form', 'video', null, '1175898502', '5e6d9a9471', 'taekwondo', 16, 283, 'bb-weapons/long-range-jahng-bong.html#17', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Long Range Jahng Bong — Pro Tip Hand Positioning', 'video', null, '1175898926', 'efa8d4f18f', 'taekwondo', 16, 284, 'bb-weapons/long-range-jahng-bong.html#18', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Long Range Jahng Bong — Pro Tip for Segment 10', 'video', null, '1175899356', '1c3fc34b8e', 'taekwondo', 16, 285, 'bb-weapons/long-range-jahng-bong.html#19', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Long Range Jahng Bong — Pro Tip Figure 8''s', 'video', null, '1175899560', '727a1213cf', 'taekwondo', 16, 286, 'bb-weapons/long-range-jahng-bong.html#20', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Long Range Jahng Bong — Pro Tip Figure 8 Combination', 'video', null, '1175899658', '0e42e4a9b3', 'taekwondo', 16, 287, 'bb-weapons/long-range-jahng-bong.html#21', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Long Range Jahng Bong — Pro Tip 9 Thrust', 'video', null, '1175899835', '8898826f78', 'taekwondo', 16, 288, 'bb-weapons/long-range-jahng-bong.html#22', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Long Range Jahng Bong — Pro Tip Safety Roll', 'video', null, '1175900008', 'b1bbb0c6ea', 'taekwondo', 16, 289, 'bb-weapons/long-range-jahng-bong.html#23', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Long Range Jahng Bong — Partner Drills', 'video', null, '1175900311', '4499fbf54b', 'taekwondo', 16, 290, 'bb-weapons/long-range-jahng-bong.html#24', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Long Range Jahng Bong — Form Overview', 'video', null, '1175900723', 'c2dc9771b1', 'taekwondo', 16, 291, 'bb-weapons/long-range-jahng-bong.html#25', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Long Range Jahng Bong — Pro Tip Waist Level Exchange', 'video', null, '1175901098', '386a4f4e0d', 'taekwondo', 16, 292, 'bb-weapons/long-range-jahng-bong.html#26', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Long Range Jahng Bong — Pro Tip Handslides', 'video', null, '1175901227', 'bcb99644c9', 'taekwondo', 16, 293, 'bb-weapons/long-range-jahng-bong.html#27', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — Form Segment 1', 'video', null, '1175901423', 'bf73dce081', 'taekwondo', 16, 294, 'bb-weapons/sam-dan-bong.html#1', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — Form Segment 2', 'video', null, '1175901952', 'a8662b8a7b', 'taekwondo', 16, 295, 'bb-weapons/sam-dan-bong.html#2', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — Form Segment 3', 'video', null, '1175902306', 'e090d5825d', 'taekwondo', 16, 296, 'bb-weapons/sam-dan-bong.html#3', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — Form Segment 4', 'video', null, '1175902544', 'a989a7ab1f', 'taekwondo', 16, 297, 'bb-weapons/sam-dan-bong.html#4', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — Form Segment 5', 'video', null, '1175902838', '242a6e7b7f', 'taekwondo', 16, 298, 'bb-weapons/sam-dan-bong.html#5', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — Form Segment 6', 'video', null, '1175903175', '05c94de65c', 'taekwondo', 16, 299, 'bb-weapons/sam-dan-bong.html#6', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — Form Segment 7', 'video', null, '1175903350', 'cedf20f38b', 'taekwondo', 16, 300, 'bb-weapons/sam-dan-bong.html#7', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — Form Segment 8', 'video', null, '1175903759', 'c0d51edb97', 'taekwondo', 16, 301, 'bb-weapons/sam-dan-bong.html#8', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — Form Segment 9', 'video', null, '1175904119', '996bf1e9ce', 'taekwondo', 16, 302, 'bb-weapons/sam-dan-bong.html#9', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — Form Segment 10', 'video', null, '1175904656', '4902b0c8cd', 'taekwondo', 16, 303, 'bb-weapons/sam-dan-bong.html#10', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — Form Segment 11', 'video', null, '1175905049', '5f6d1c4df6', 'taekwondo', 16, 304, 'bb-weapons/sam-dan-bong.html#11', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — Form Segment 12', 'video', null, '1175905464', '37ac4e5f82', 'taekwondo', 16, 305, 'bb-weapons/sam-dan-bong.html#12', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — Form Segment 13', 'video', null, '1175905806', 'e1d4d3b7cb', 'taekwondo', 16, 306, 'bb-weapons/sam-dan-bong.html#13', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — Form Segment 14', 'video', null, '1175906059', 'cb4672f9b0', 'taekwondo', 16, 307, 'bb-weapons/sam-dan-bong.html#14', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — Form Segment 15', 'video', null, '1175906412', 'f7f36e93d6', 'taekwondo', 16, 308, 'bb-weapons/sam-dan-bong.html#15', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — Form Overview', 'video', null, '1175906785', '362591c200', 'taekwondo', 16, 309, 'bb-weapons/sam-dan-bong.html#16', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — Full Form', 'video', null, '1175907663', '9bb1e09877', 'taekwondo', 16, 310, 'bb-weapons/sam-dan-bong.html#17', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — Warmup drills JBE', 'video', null, '1175908293', 'a40f7991b7', 'taekwondo', 16, 311, 'bb-weapons/sam-dan-bong.html#18', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — Warmup drills BME', 'video', null, '1175908725', 'cfaeb0ec23', 'taekwondo', 16, 312, 'bb-weapons/sam-dan-bong.html#19', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — Warmup drills SJB', 'video', null, '1175909091', '33b57554ed', 'taekwondo', 16, 313, 'bb-weapons/sam-dan-bong.html#20', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — #1 Count', 'video', null, '1175909541', '39a0719fb2', 'taekwondo', 16, 314, 'bb-weapons/sam-dan-bong.html#21', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — #2 Count', 'video', null, '1175909780', '2738653c31', 'taekwondo', 16, 315, 'bb-weapons/sam-dan-bong.html#22', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — #3 Count', 'video', null, '1175910278', '2fb04781e9', 'taekwondo', 16, 316, 'bb-weapons/sam-dan-bong.html#23', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — #4 Count', 'video', null, '1175911132', '5fcd95fa7c', 'taekwondo', 16, 317, 'bb-weapons/sam-dan-bong.html#24', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — #5 Count', 'video', null, '1175911993', '36d4791133', 'taekwondo', 16, 318, 'bb-weapons/sam-dan-bong.html#25', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — #6 Count', 'video', null, '1175912399', '945844dca0', 'taekwondo', 16, 319, 'bb-weapons/sam-dan-bong.html#26', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — #7 Count', 'video', null, '1175912737', '0869dd25ff', 'taekwondo', 16, 320, 'bb-weapons/sam-dan-bong.html#27', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — #8 Count', 'video', null, '1175912981', '488e52fb57', 'taekwondo', 16, 321, 'bb-weapons/sam-dan-bong.html#28', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — #9 Count', 'video', null, '1175913346', '641c7f4c12', 'taekwondo', 16, 322, 'bb-weapons/sam-dan-bong.html#29', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — Specialty Skills- Whirley Bird', 'video', null, '1175913745', '6f63d0ccdb', 'taekwondo', 16, 323, 'bb-weapons/sam-dan-bong.html#30', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — Specialty Skills- Advanced Catches', 'video', null, '1175913911', 'b912567de6', 'taekwondo', 16, 324, 'bb-weapons/sam-dan-bong.html#31', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values ('Sam Dan Bong — Specialty Skills- Figure 8s', 'video', null, '1175914256', 'c9dce53dff', 'taekwondo', 16, 325, 'bb-weapons/sam-dan-bong.html#32', true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;
