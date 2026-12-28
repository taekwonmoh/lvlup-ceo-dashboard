/**
 * The two short links of a Go Ninja party.
 *
 *   goninja.net/p/smith0205       for the guests: the last name of the family that booked, and the day.
 *                                 Anybody could guess it, so the guest page only shows what a guest may see.
 *   goninja.net/h/k7m2xq9fhw4c    for the family that booked: 12 random letters and numbers, about 59 bits.
 *                                 It shows the guest list, so nothing about it is in the guest link or page.
 *
 * Both are chosen once, when the party is booked, and kept: also when it moves, is canceled, or gets
 * another host name. The long links from before work forever.
 *
 * Migration 252 has the same rules in SQL, for parties brought over from GymDesk and the ones that were
 * there already. test/party-short-links-db.test.ts compares the two.
 */
import { randomInt } from 'node:crypto';
import { isPartyLocation } from './party-words.ts';
import type { Sql } from './query.ts';
import { choosePartyAlias, partyAliasBase } from './tinyurl.ts';

/** For a host without a name we can use. */
export const SHORT_WORDS = ['comet', 'rocket', 'tiger', 'dragon', 'falcon', 'maple', 'river', 'summit', 'thunder', 'panda', 'koala', 'otter', 'puma', 'bison', 'canyon', 'meteor', 'planet', 'galaxy', 'jungle', 'breeze'];
/** Without i, l, o, 0 and 1, which look like each other. */
export const HOST_LETTERS = 'abcdefghjkmnpqrstuvwxyz23456789';
export const HOST_SHORT = /^[a-hjkmnp-z2-9]{12}$/;
/** Always less than the 32 characters of a long code. */
export const GUEST_SHORT = /^[a-z0-9]{3,31}$/;

/** What is not a plain letter with a mark on it. */
const LETTERS: Record<string, string> = { ß: 'ss', Æ: 'ae', æ: 'ae', Œ: 'oe', œ: 'oe', Ø: 'o', ø: 'o', Ł: 'l', ł: 'l', Đ: 'd', đ: 'd', Ð: 'd', ð: 'd', Þ: 'th', þ: 'th', ı: 'i' };
const AFTER_THE_NAME = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'v', 'esq', 'md', 'phd', 'dds', 'family']);

/** "José Muñoz-Smith Jr." is munozsmith, "Sample, Jordan" is sample. Empty when nothing can be used. */
export function hostLastName(name: string): string {
  const text = String(name || '').replace(/\([^)]*\)/g, ' ').replace(/\S*@\S*/g, ' ').replace(/[^\x00-\x7f]/g, letter => LETTERS[letter] ?? letter)
    .normalize('NFKD').replace(/\s+/g, ' ').replace(/[^A-Za-z, ]/g, '').toLowerCase();
  // What the list from GymDesk says when it has no name.
  if (text.trim() === 'not known') return '';
  const parts = text.split(',').map(part => part.split(' ').filter(Boolean)).filter(words => words.some(word => !AFTER_THE_NAME.has(word)));
  const words = parts[0] ?? [];
  while (words.length > 1 && AFTER_THE_NAME.has(words[words.length - 1])) words.pop();
  const last = words[words.length - 1] ?? '';
  return last.length < 2 ? '' : last.slice(0, 24);
}

export const newHostShort = (): string => Array.from({ length: 12 }, () => HOST_LETTERS[randomInt(HOST_LETTERS.length)]).join('');

/** One at a time, so two families with the same last name on the same day never get the same link. Migration 252 uses the same lock. */
export const SHORT_LOCK = `select pg_advisory_xact_lock(hashtext('party-short-links'))`;

/**
 * Gives a new party its two short links, in the transaction that writes it. Call it before the times
 * change, because bringing parties over takes this lock first and the times after.
 *
 * A party is paid by now. Whatever goes wrong here is taken back alone, the party is booked, and its
 * long links are used. That is also what happens while migration 252 has not run.
 */
export async function giveShortCodes(client: Sql, party: { id: string; hostName: string; date: string; locationId: string }): Promise<void> {
  if (!isPartyLocation(party.locationId)) return;
  await client.query('savepoint party_short');
  try {
    await client.query(SHORT_LOCK);
    const last = hostLastName(party.hostName) || SHORT_WORDS[randomInt(SHORT_WORDS.length)];
    const near = (await client.query(`select guest_short from party_bookings where guest_short like $1 || '%'`, [partyAliasBase(last, party.date)])).rows;
    const guest = choosePartyAlias(last, party.date, party.locationId, new Set(near.map(row => String(row.guest_short))));
    await client.query(`update party_bookings set guest_short = $2, host_short = $3 where id = $1`, [party.id, guest, newHostShort()]);
  } catch (err) {
    await client.query('rollback to savepoint party_short');
    console.error(JSON.stringify({ event: 'party_short_links_failed', partyId: party.id, code: (err as { code?: string })?.code ?? 'unknown' }));
  }
  await client.query('release savepoint party_short');
}
