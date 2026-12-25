/**
 * The one Google review link a school has. Settings and the review requests page save it in
 * review_links. The automatic messages read it here too, so families never get an old one.
 * A link saved only on the older automation settings still counts until a new one is saved.
 */
import type { Sql } from './query.ts';

/** Migration 007 filled the older column with made-up addresses. They are not a school's link. */
const MADE_UP = `'^https://reviews\\.example\\.test/'`;

/** Use beside `location_automation_settings s`. Answers one column named review_url. */
export const REVIEW_URL = `coalesce((select r.url from review_links r where r.location_id = s.location_id), s.review_url) as review_url`;

export async function reviewLinkInForce(db: Sql, locationId: string): Promise<string | null> {
  const row = (await db.query(
    `select coalesce((select url from review_links where location_id = $1),
                     (select nullif(review_url, '') from location_automation_settings where location_id = $1 and review_url !~ ${MADE_UP})) as url`,
    [locationId],
  )).rows[0];
  return row?.url ? String(row.url) : null;
}

/** Saves or clears it in both places, so clearing it does not bring an old address back. */
export async function saveReviewLink(db: Sql, locationId: string, url: string | null, by: string): Promise<void> {
  if (url) {
    await db.query(
      `insert into review_links (location_id, url, updated_by, updated_at) values ($1, $2, $3, now())
       on conflict (location_id) do update set url = excluded.url, updated_by = excluded.updated_by, updated_at = now()`,
      [locationId, url, by],
    );
  } else {
    await db.query(`delete from review_links where location_id = $1`, [locationId]);
  }
  await db.query(`update location_automation_settings set review_url = $2, updated_at = now() where location_id = $1`, [locationId, url || '']);
}
