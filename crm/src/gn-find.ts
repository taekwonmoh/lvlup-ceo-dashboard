/**
 * Find on the Go Ninja side: a child by name, or by a parent's name or phone number.
 *
 *   GET /v1/goninja/find?q=
 *
 * It looks on the After School list, on camps, no-school days, and nights that are not over, and
 * at birthday parties that are not over. Each line says where the child is, so the page can open
 * that list. Nobody is checked in from here. A phone number finds a child and is never sent back.
 */
import { afterSchoolStudents } from './after-school.ts';
import { canSeeLocation } from './auth.ts';
import type { Answer, Ctx } from './gn-access.ts';
import { loadKids } from './gn-kids.ts';
import { AFTER_SCHOOL_AT, GN_LOCATIONS, nameWords, tidy, type Kind } from './gn-words.ts';
import { LIVE, whenSql } from './party-times.ts';

export type FoundOne = {
  where: 'after_school' | 'session' | 'party'; first: string; last: string; age: number | null; parentName: string; locationId: string;
  memberId: string | null; kidId: string | null; sessionId: string | null; kind: Kind | null; name: string; on: string | null; partyId: string | null;
};

const MOST = 12;

export async function findAnyone(ctx: Ctx): Promise<Answer> {
  const { pool, actor, sides, search, today } = ctx;
  const q = tidy(search.get('q')).slice(0, 80), digits = /^[\d\s().+-]+$/.test(q) ? q.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '') : '';
  if (digits ? digits.length < 4 : q.replace(/[^\p{L}]/gu, '').length < 2) return { status: 200, body: { found: [] } };
  // Every typed word starts a word of the name, in any order.
  const words = nameWords(q);
  const named = (name: string) => { const text = ' ' + nameWords(name).join(' '); return !digits && words.length > 0 && words.every(word => text.includes(' ' + word)); };
  const called = (phone: unknown) => digits !== '' && String(phone ?? '').replace(/\D/g, '').includes(digits);

  const found: FoundOne[] = [];
  const spots = sides.camps.length ? (await pool.query(
    `select p.kid_id::text as kid_id, s.id::text as session_id, s.kind, s.name, s.location_id,
            (select min(d.on_day)::text from gn_session_days d where d.session_id = s.id and d.on_day >= $2::date) as next_day
       from gn_spots p join gn_sessions s on s.id = p.session_id
      where p.status = 'on' and s.status = 'on' and s.location_id = any($1::text[]) and exists (select 1 from gn_session_days d where d.session_id = s.id and d.on_day >= $2::date)
      order by next_day, s.name, s.id`, [sides.camps, today])).rows : [];
  const students = sides.afterSchool.includes(AFTER_SCHOOL_AT) ? await afterSchoolStudents(pool, today) : [];
  const { byKid, byMember } = await loadKids(pool, actor, today, { kidIds: [...new Set(spots.map(spot => String(spot.kid_id)))], memberIds: students.map(student => student.memberId) });
  const hit = (kid: { first: string; last: string; parents: Array<{ name: string; phone: string }> }) => named(`${kid.first} ${kid.last}`) || kid.parents.some(parent => named(parent.name) || called(parent.phone));
  for (const student of students) {
    const kid = byMember.get(student.memberId)!;
    if (hit(kid)) found.push({ ...line(kid), where: 'after_school', locationId: AFTER_SCHOOL_AT, name: 'After School' });
  }
  for (const spot of spots) {
    const kid = byKid.get(String(spot.kid_id))!;
    if (hit(kid)) found.push({ ...line(kid), where: 'session', locationId: spot.location_id, sessionId: spot.session_id, kind: spot.kind, name: spot.name, on: spot.next_day });
  }
  const parties = (await pool.query(
    `select b.id::text as id, s.location_id, ${whenSql('s')}, coalesce(nullif(b.child_name, ''), b.child_first, '') as child_name, b.child_age::text as age, b.host_name, b.host_phone
       from party_bookings b join party_slots s on s.id = b.slot_id
      where b.${LIVE} and s.location_id = any($1::text[]) and s.starts_at >= ($2::date::timestamp at time zone 'America/Chicago') order by s.starts_at, b.id limit 1000`,
    [GN_LOCATIONS.filter(id => canSeeLocation(actor, id)), today])).rows;
  for (const party of parties) {
    if (!named(party.child_name) && !named(party.host_name) && !called(party.host_phone)) continue;
    const [first, ...last] = tidy(party.child_name).split(' ');
    found.push({ where: 'party', first, last: last.join(' '), age: Number(party.age) || null, parentName: tidy(party.host_name), locationId: party.location_id, memberId: null, kidId: null, sessionId: null, kind: null, name: 'Birthday party', on: party.date, partyId: party.id });
  }
  // What is next comes first: After School is today, then by day.
  found.sort((a, b) => (a.on ?? '').localeCompare(b.on ?? '') || a.first.localeCompare(b.first, 'en') || a.last.localeCompare(b.last, 'en'));
  return { status: 200, body: { found: found.slice(0, MOST), more: found.length > MOST } };
}

const line = (kid: { first: string; last: string; age: number | null; memberId: string | null; kidId: string | null; parents: Array<{ name: string }> }) => ({
  first: kid.first, last: kid.last, age: kid.age, parentName: kid.parents[0]?.name || '', memberId: kid.memberId, kidId: kid.kidId, sessionId: null, kind: null, on: null, partyId: null,
});
