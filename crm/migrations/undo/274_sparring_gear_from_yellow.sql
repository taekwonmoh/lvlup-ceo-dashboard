-- Undo 274: the sparring gear line starts at Camo Belt again, with the words 264 gave it.
-- Only while the line is still exactly as 274 left it. A line staff changed since is left alone.
-- Run this before the undo of 264. Safe to run twice.

do $$
begin
  if to_regclass('public.shop_rank_picks') is null then return; end if;
  update shop_rank_picks
     set rank_from = 'songahm.camo_recommended',
         why = 'From camo belt on, students spar in their own gear.',
         updated_at = now()
   where seed_key = 'sparring-songahm'
     and updated_by is null
     and program = 'songahm'
     and rank_from = 'songahm.yellow'
     and rank_to = 'songahm.bb9'
     and item = 'Sparring Gear'
     and why = 'Sparring starts at camo belt. Order now so the gear is ready.';
end $$;
