/**
 * Who said no to newsletters: the link in one, "spam" pressed on any email of ours, or an emailed
 * "stop". It stops newsletters and nothing else. Receipts, tuition notices, class changes, and what
 * staff write to one family still go out. The list that stops everything is message_suppressions.
 */
import { normalizeSuppressionAddress, type Queryable } from './message-suppressions.ts';

export async function stopNewsletters(db: Queryable, address: unknown, reason: 'link' | 'spam' | 'reply'): Promise<void> {
  const email = normalizeSuppressionAddress('email', address);
  if (email) await db.query(`insert into newsletter_optouts (email, reason) values ($1, $2) on conflict (email) do update set reason = case when newsletter_optouts.reason = 'spam' then 'spam' else excluded.reason end`, [email, reason]);
}

/** 'link', 'spam', 'reply', or null when newsletters are fine. */
export async function newslettersStopped(db: Queryable, address: unknown): Promise<string | null> {
  const row = (await db.query(`select reason from newsletter_optouts where email = $1`, [normalizeSuppressionAddress('email', address)])).rows[0];
  return row ? String(row.reason) : null;
}

const plain = (text: string) => text.toLowerCase().replace(/[’']/g, '').replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim()
  .replace(/^((hi|hello|hey|please|pls|kindly|just) )+/, '').replace(/( (please|pls|thanks|thank you|now|asap))+$/, '');
const MAIL = '(e ?mails?|newsletters?|messages|mailings?|mail|updates)';
const LIST = `((the|this|your|these|all|any)( of)? )*((e ?mail|mailing|newsletter) )*(list|lists|${MAIL})`;
/** The whole sentence has to be one of these. "Stop" inside another sentence is not. */
const ASKS = new RegExp(`^(stop|stop all|opt out|opt me out|(please )?unsubscribe( me| us)?( (from|to) ${LIST})?|(id|i|we|i would|we would) ?(want|like|wish)? to (unsubscribe|opt out)( from ${LIST})?`
  + `|(stop|quit) (sending|emailing)( me| us)?( ${LIST})?( to me| to us)?|stop ${LIST}|no more ${MAIL}|(remove|take) (me|us)( off| from| out of)? ${LIST})$`);
const ENDS = /^(thanks?( you)?|thx|regards|best|sincerely|cheers|sent from|get outlook)\b/;

/** An email whose whole point is to get no more newsletters. A name or "Sent from my iPhone" under it is fine. */
export function asksToStop(subject: string, text: string): boolean {
  if (/^(re: *)*unsubscribe[.!]*$/i.test(subject.trim())) return true;
  const lines = text.split('\n').map(line => line.trim());
  const cut = lines.findIndex(line => /^[_-]{2,}$/.test(line));
  const [first, ...rest] = (cut < 0 ? lines : lines.slice(0, cut)).filter(Boolean);
  if (!first) return /^(re: *)*stop[.!]*$/i.test(subject.trim());
  // Under it only a goodbye or a name, so "Stop" and then "by the desk at 5?" is a question for staff.
  return ASKS.test(plain(first)) && rest.length <= 4
    && rest.every(line => ENDS.test(plain(line) || line.toLowerCase()) || /^([A-Z][\w.'’-]*\s*){1,3},?$/.test(line));
}
