/**
 * The news box on the page of a party guest. It is not ticked. A parent who ticks it becomes a lead,
 * source "party guest", and nobody has to call. Without the tick nothing is saved here.
 * The switch party_news starts off, and while it is off the page is not told about the box.
 */
import type { Sql, SqlPool } from './query.ts';
import { withTx } from './query.ts';
import { cleanEmail, cleanName } from './events-public.ts';
import { readPhone } from './party-book.ts';
import { pressSaved, saveWebRequest } from './web-leads.ts';
import { webSwitch } from './web-switch.ts';

export const NEWS_WORDS = 'Send me Go Ninja news about camps and parties.';

export const newsBox = async (db: Pick<Sql, 'query'>): Promise<{ news?: { words: string } }> => (await webSwitch(db, 'party_news') ? { news: { words: NEWS_WORDS } } : {});

/** After the guest's answer was saved. The answer stands whatever happens here, so nothing is checked before the tick and the switch. `key` is 64 letters made from the party and the press. */
export async function saveNews(pool: SqlPool, input: { locationId: string; key: string; body: Record<string, unknown> }): Promise<void> {
  if (input.body.news !== true) return;
  try {
    if (!await webSwitch(pool, 'party_news')) return;
    const name = cleanName(input.body.parentName, 'Your name'), email = cleanEmail(input.body.email), phone = input.body.phone ? readPhone(input.body.phone) : '';
    await withTx(pool, async db => {
      if (await pressSaved(db, input.key)) return;
      await saveWebRequest(db, {
        key: input.key, locationId: input.locationId, source: 'party guest', about: 'Came to a birthday party. Ticked: ' + NEWS_WORDS.replace(/\.$/, ''), message: '', name, email, phone, texts: false, attr: {}, needsCall: false,
      });
    });
  } catch (err) {
    console.error(JSON.stringify({ event: 'party_news_failed', code: String((err as { code?: string })?.code || 'error') }));
  }
}
