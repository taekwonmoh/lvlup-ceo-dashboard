/**
 * Parents who pressed Pay for a birthday party on goninja.net and did not get it: the card was
 * declined, or somebody else had just taken the time. A list for the desk to call. It sends nothing.
 *
 * One row for a family at a location: name, phone, email, and the time they wanted. No card and no
 * payment. It goes when they book, and it is deleted 30 days after their last try. The switch
 * party_unfinished starts off, and while it is off nothing is saved.
 *
 * A family that has the time, or whose payment for it is being checked, is not on the list: somebody
 * who pressed Pay twice must not be sold the party twice.
 *
 * What the parent sees does not change. A problem here is only written to the log.
 */
import { phone10 } from './ads-leads.ts';
import { CrmError } from './errors.ts';
import { notMigrated } from './first-class.ts';
import type { Answer, PartyHost } from './party-orders.ts';
import { LIVE, whenSql } from './party-times.ts';
import { assertRateLimit, networkOf, type PublicGuardEnv } from './public-guard.ts';
import { isUuid, type Sql, type SqlPool } from './query.ts';
import { webSwitch } from './web-switch.ts';

const DAYS = 30;
type Why = 'declined' | 'time_taken' | 'other';

/** Refusals that are about the page, or that a card tester gets. Nobody has to call about those. */
const NOT_A_FAMILY = new Set(['rate_limited', 'total_changed', 'key_in_use', 'payment_being_checked', 'captcha_failed']);

const LAST10 = (phone: string) => `right(regexp_replace(coalesce(${phone}, ''), '[^0-9]', '', 'g'), 10)`;
/** SQL: is this family the one of the row `who`? The same email or the same phone. */
const isThem = (email: string, phone: string, who: { email: string; phone: string }) => `(lower(${email}) = ${who.email} or ${LAST10(phone)} = ${LAST10(who.phone)})`;
/** SQL: `who` has this time: a party, or a payment that is being checked or waits for a time. Not a party that was canceled. */
const hasTime = (slot: string, who: { email: string; phone: string }) =>
  `(exists (select 1 from party_bookings b where b.slot_id = ${slot} and b.${LIVE} and ${isThem('b.host_email', 'b.host_phone', who)})
    or exists (select 1 from party_orders o where o.slot_id = ${slot} and ${isThem('o.buyer_email', 'o.buyer_phone', who)}
      and (o.status = 'checking' or (o.status = 'paid' and (o.needs_time or exists (select 1 from party_bookings p where p.id = o.booking_id and p.${LIVE}))))))`;

export async function watchUnfinished(pool: SqlPool, env: PublicGuardEnv, input: { body: Record<string, unknown>; ip: string; host: () => PartyHost }, run: () => Promise<Answer>): Promise<Answer> {
  const after = (why: Why | 'paid') => note(pool, env, input, why).catch(err => console.error(JSON.stringify({ event: 'party_unfinished_failed', code: String(err?.code || 'error') })));
  let answer: Answer;
  try {
    answer = await run();
  } catch (err) {
    const status = err instanceof CrmError ? err.status : 500, code = err instanceof CrmError ? err.code : '';
    if (![400, 403].includes(status) && !NOT_A_FAMILY.has(code)) await after(code === 'slot_taken' ? 'time_taken' : 'other');
    throw err;
  }
  if (answer.status === 200) await after('paid');
  else if (answer.status === 402) await after('declined');
  return answer;
}

async function note(pool: SqlPool, env: PublicGuardEnv, input: { body: Record<string, unknown>; ip: string; host: () => PartyHost }, why: Why | 'paid'): Promise<void> {
  if (!await webSwitch(pool, 'party_unfinished') || !isUuid(String(input.body.slotId))) return;
  const slot = (await pool.query(`select s.location_id, ${whenSql('s')} from party_slots s where s.id = $1`, [input.body.slotId])).rows[0];
  if (!slot || !String(slot.location_id).startsWith('goninja')) return;
  const host = input.host();
  if (why === 'paid') {
    await pool.query(`delete from party_unfinished where location_id = $1 and (email = $2 or ${LAST10('phone')} = $3)`, [slot.location_id, host.email, phone10(host.phone)]);
    return;
  }
  if ((await pool.query(`select ${hasTime('$1::uuid', { email: '$2::text', phone: '$3::text' })} as has`, [input.body.slotId, host.email, host.phone])).rows[0].has) return;
  await assertRateLimit(pool, env, { ip: networkOf(input.ip) || 'unknown', endpoint: 'party-unfinished', limit: 8 });
  await assertRateLimit(pool, env, { ip: String(slot.location_id), endpoint: 'party-unfinished:location', limit: 60, windowSec: 3600 });
  await pool.query(
    `insert into party_unfinished (location_id, name, email, phone, wanted_on, wanted_at, why) values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (location_id, email) do update set name = excluded.name, phone = excluded.phone, wanted_on = excluded.wanted_on, wanted_at = excluded.wanted_at, why = excluded.why,
       tries = party_unfinished.tries + 1, tried_at = now(), handled_at = null, handled_by = null`,
    [slot.location_id, host.name, host.email, host.phone, slot.date, slot.time, why]);
}

/** The daily job, and each look at the list. */
export async function forgetUnfinished(db: Pick<Sql, 'query'>): Promise<{ unfinishedForgotten?: number }> {
  try {
    const { rowCount } = await db.query(`delete from party_unfinished where tried_at < now() - interval '${DAYS} days'`);
    return rowCount ? { unfinishedForgotten: rowCount } : {};
  } catch (err) {
    if (notMigrated(err)) return {};
    throw err;
  }
}

export type Unfinished = { id: string; name: string; phone: string; email: string; wanted: { date: string; time: string } | null; why: Why; tries: number; triedAt: string };

/** For the desk. Null while the switch is off, so the page shows nothing new. */
export async function unfinishedParties(pool: SqlPool, locationId: string): Promise<Unfinished[] | null> {
  if (!await webSwitch(pool, 'party_unfinished')) return null;
  await forgetUnfinished(pool);
  const who = { email: 'u.email', phone: 'u.phone' };
  return (await pool.query(
    `select u.*, u.wanted_on::text as wanted_on from party_unfinished u
      where u.location_id = $1 and u.handled_at is null
        and not exists (select 1 from party_orders o where o.location_id = u.location_id and o.status in ('paid', 'checking') and o.created_at >= u.tried_at and ${isThem('o.buyer_email', 'o.buyer_phone', who)})
        and not exists (select 1 from party_bookings b where b.location_id = u.location_id and b.status = 'booked' and b.created_at >= u.tried_at and ${isThem('b.host_email', 'b.host_phone', who)})
        and not exists (select 1 from party_slots s where s.location_id = u.location_id and s.starts_at = (u.wanted_on + u.wanted_at::time) at time zone 'America/Chicago' and ${hasTime('s.id', who)})
      order by u.tried_at desc limit 100`, [locationId])).rows.map(row => ({
    id: String(row.id), name: String(row.name), phone: String(row.phone), email: String(row.email), wanted: row.wanted_on ? { date: row.wanted_on, time: String(row.wanted_at || '') } : null,
    why: row.why, tries: Number(row.tries), triedAt: new Date(row.tried_at).toISOString(),
  }));
}

export async function unfinishedPlace(pool: SqlPool, id: string): Promise<string | null> {
  if (!isUuid(id)) return null;
  try { return (await pool.query(`select location_id from party_unfinished where id = $1`, [id])).rows[0]?.location_id ?? null; } catch (err) { if (notMigrated(err)) return null; throw err; }
}
/** Somebody called. A new try puts the family back on the list. */
export const unfinishedCalled = (pool: SqlPool, id: string, by: string) =>
  pool.query(`update party_unfinished set handled_at = now(), handled_by = $2 where id = $1 and handled_at is null`, [id, by]);
