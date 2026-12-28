-- 274: the Pro Shop suggests sparring gear from Yellow Belt, not from Camo Belt.
--
-- Sparring starts at Camo Belt. A family has to get sized and order while the student is a
-- Yellow Belt, so the gear is there in time. The line seeded by 264 started at Camo Belt, which
-- is too late to order.
--
-- Changes one line of shop_rank_picks, and only while it is still exactly as 264 seeded it. A
-- line staff changed, turned off, or already moved is left alone. The Tiger Leaders line is not
-- touched. No table is altered, and nothing is charged or sent.
--
-- Needs 264. Safe to run twice: the second run finds nothing to change.
-- Nothing is shown to a family until crm_feature_flags.shop_rank_picks is on.
-- Numbered 274: 272 and 273 are used on other branches.

do $$
begin
  if to_regclass('public.shop_rank_picks') is null then return; end if; -- 264 was undone. Nothing to move.
  update shop_rank_picks
     set rank_from = 'songahm.yellow',
         why = 'Sparring starts at camo belt. Order now so the gear is ready.',
         updated_at = now()
   where seed_key = 'sparring-songahm'
     and updated_by is null
     and program = 'songahm'
     and rank_from = 'songahm.camo_recommended'
     and rank_to = 'songahm.bb9'
     and item = 'Sparring Gear'
     and why = 'From camo belt on, students spar in their own gear.';
end $$;
