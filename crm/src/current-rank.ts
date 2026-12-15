/**
 * Current rank is the latest award. Two awards on the same day resolve to the
 * higher ladder position (ranks.sort_order). A remaining tie uses the event id
 * so the pick does not change between reads.
 */
export function currentRankOrder(eventAlias: string, rankAlias: string): string {
  return `${eventAlias}.awarded_on desc, ${rankAlias}.sort_order desc, ${eventAlias}.id desc`;
}
