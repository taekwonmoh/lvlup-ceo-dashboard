/**
 * The one way a belt changes: testing results, event results, the profile, and bulk promotions.
 * Each award is one member_rank_events row, and the member's shown belt follows it. A source ref
 * (one per member and event) makes a second click or a retry change nothing.
 */
import '../ui/cycles.js';
import '../ui/rank-events.js';
import { canSeeLocation, type Actor } from './auth.ts';
import { syncBlackBeltClock } from './black-belt-progression.ts';
import { currentRankOrder } from './current-rank.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { portalBeltKey } from './member-portal-rank.ts';
import type { Sql } from './query.ts';
import { aliasKey, rankById, resolveRank } from './ranks.ts';

/** Leadership levels and instructor collars are tracked beside the belt, not as the belt. */
const NOT_A_BELT = `('legacy', 'ata_instructor')`;
const BELT_PROGRAMS = ['songahm', 'tiger', 'mini_tiger', 'goninja', 'mpk'];

export type CurrentBelt = { eventId: string | null; canonicalId: string | null; name: string | null; awardedOn: string | null; label: string | null };

export async function currentBelt(db: Sql, memberId: string): Promise<CurrentBelt> {
  const row = (await db.query(
    `select m.rank_label, m.program_label, e.id as event_id, e.canonical_id, e.name, e.awarded_on::text as awarded_on
       from members m
       left join lateral (
         select ev.id, ev.awarded_on, r.canonical_id, r.name
           from member_rank_events ev join ranks r on r.id = ev.rank_id
          where ev.member_id = m.id and r.program_code not in ${NOT_A_BELT}
          order by ${currentRankOrder('ev', 'r')} limit 1
       ) e on true
      where m.id = $1`,
    [memberId],
  )).rows[0];
  if (!row) throw new CrmError(404, 'not_found', 'No such member.');
  const label = row.rank_label == null ? null : String(row.rank_label);
  if (row.event_id) return { eventId: String(row.event_id), canonicalId: String(row.canonical_id), name: String(row.name), awardedOn: String(row.awarded_on), label };
  const canonicalId = beltFromText(label, programHint(row.program_label));
  return { eventId: null, canonicalId, name: canonicalId ? rankById(canonicalId)?.name || label : label, awardedOn: null, label };
}

export function programHint(label: unknown): string | null {
  const text = String(label || '').toLowerCase();
  if (/mini/.test(text)) return 'mini_tiger';
  if (/tiger/.test(text)) return 'tiger';
  if (/ninja|movement/.test(text)) return 'goninja';
  if (/taekwondo|songahm|tkd/.test(text)) return 'songahm';
  return null;
}

/** A typed belt name to its catalog id. A name on more than one ladder needs the member's own program. */
export function beltFromText(value: unknown, program: string | null): string | null {
  const text = String(value || '').trim();
  if (!text) return null;
  if (rankById(text)) return text;
  if (program) return resolveRank(program, text)?.rank?.canonicalId || null;
  const hits = [...new Set(BELT_PROGRAMS.map(code => resolveRank(code, text)?.rank?.canonicalId).filter(Boolean))] as string[];
  return hits.length === 1 ? hits[0] : null;
}

export function nextBelt(canonicalId: string | null): string | null {
  const engine = (globalThis as { CrmRankEvents?: { nextCanonical(id: string): string | null } }).CrmRankEvents;
  return canonicalId && engine ? engine.nextCanonical(canonicalId) : null;
}

/** The belt a test is for: one already given that day, else what staff typed, else the next step on the ladder. */
export async function testingBelt(db: Sql, memberId: string, typed: unknown, day: string): Promise<string> {
  const now = await currentBelt(db, memberId);
  const tested = await testedOn(db, memberId, now.canonicalId, day);
  if (tested) return tested.to;
  const program = now.canonicalId ? rankById(now.canonicalId)?.program || null : null;
  const target = String(typed || '').trim() ? beltFromText(typed, program) || beltFromText(typed, null) : nextBelt(now.canonicalId);
  if (!target) throw new CrmError(409, 'next_belt', 'Pick the next belt for this student first. Nobody was promoted.');
  return target;
}

export type Award = { memberId: string; canonicalId: string; awardedOn: string; source: 'staff' | 'testing'; sourceRef: string; awardedBy?: string | null; testingEventId?: string | null };
export type AwardResult = { changed: boolean; current: boolean; from: string | null; to: string; already: boolean };

/**
 * The testing award this member already has on this day, on this belt's ladder. The testing
 * roster and the event screen can both hold the same test, and one test is one belt.
 */
export async function testedOn(db: Sql, memberId: string, canonicalId: string | null, day: string) {
  const row = (await db.query(
    `select e.source_ref, e.prior_label, r.canonical_id, r.name, r.program_code,
            (select br.canonical_id from member_rank_events b join ranks br on br.id = b.rank_id
              where b.member_id = e.member_id and b.awarded_on < e.awarded_on and br.program_code = r.program_code
              order by ${currentRankOrder('b', 'br')} limit 1) as before_id
       from member_rank_events e join ranks r on r.id = e.rank_id
      where e.member_id = $1 and e.awarded_on = $2::date and e.source = 'testing'
        and r.program_code = (select program_code from ranks where canonical_id = $3)
      order by r.sort_order desc limit 1`,
    [memberId, day, canonicalId],
  )).rows[0];
  if (!row) return null;
  return { ref: row.source_ref as string | null, from: row.before_id ? String(row.before_id) : beltFromText(row.prior_label, String(row.program_code)), to: String(row.canonical_id), name: String(row.name) };
}

/** Run inside the caller's transaction. */
export async function promoteMember(client: Sql, actor: Actor, award: Award): Promise<AwardResult> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(award.awardedOn) || Number.isNaN(Date.parse(award.awardedOn))) throw new CrmError(400, 'bad_date', 'Enter the date of the promotion.');
  if (award.awardedOn > chicagoToday()) throw new CrmError(409, 'too_early', 'That test has not happened yet. Nobody was promoted.');
  await lockMember(client, actor, award.memberId);
  const rank = (await client.query(`select id, name from ranks where canonical_id = $1`, [award.canonicalId])).rows[0];
  if (!rank) throw new CrmError(404, 'not_found', 'That belt is not on file.');
  const before = await currentBelt(client, award.memberId);
  const tested = award.source === 'testing' ? await testedOn(client, award.memberId, award.canonicalId, award.awardedOn) : null;
  if (tested && tested.ref !== award.sourceRef) {
    return { changed: false, current: before.canonicalId === tested.to, from: tested.from ? rankById(tested.from)?.name || null : null, to: tested.name, already: true };
  }
  const added = await client.query(
    `insert into member_rank_events (member_id, rank_id, awarded_on, source, source_ref, prior_label, awarded_by, testing_event_id)
     select $1, $2, $3::date, $4, $5, $6, $7, $8
      where not exists (select 1 from member_rank_events where member_id = $1 and rank_id = $2 and awarded_on = $3::date)
     on conflict (source_ref) where source_ref is not null do nothing
     returning id`,
    [award.memberId, rank.id, award.awardedOn, award.source, award.sourceRef, before.label, award.awardedBy || actor.email || null, award.testingEventId || testingEventFromRef(award.sourceRef)],
  );
  const now = await currentBelt(client, award.memberId);
  if (added.rowCount) await showBelt(client, award.memberId, now, award.source);
  return { changed: !!added.rowCount, current: now.canonicalId === award.canonicalId, from: before.name, to: String(rank.name), already: false };
}

/** Takes back one award made by this app. An award with a later one after it only leaves the history. */
export async function undoPromotion(client: Sql, actor: Actor, memberId: string, sourceRef: string): Promise<boolean> {
  await lockMember(client, actor, memberId);
  const before = await currentBelt(client, memberId);
  const gone = (await client.query(
    `delete from member_rank_events e using ranks r where e.source_ref = $1 and e.member_id = $2 and r.id = e.rank_id
      returning e.id, e.prior_label, e.awarded_on::text as awarded_on, r.canonical_id`, [sourceRef, memberId],
  )).rows[0];
  if (!gone) return false;
  // An event that saved the same test no longer shows the student as moved up.
  await client.query(
    `delete from rank_event_applications where member_id = $1 and kind = 'rank_advancement' and attended_on = $2::date and to_canonical_id = $3`,
    [memberId, gone.awarded_on, gone.canonical_id],
  );
  if (before.eventId !== String(gone.id)) return true;
  const now = await currentBelt(client, memberId);
  if (now.eventId) await showBelt(client, memberId, now, 'staff');
  else await client.query(`update members set rank_label = $2 where id = $1`, [memberId, gone.prior_label]);
  return true;
}

export async function lockMember(client: Sql, actor: Actor, memberId: string): Promise<void> {
  const member = (await client.query(`select location_id from members where id = $1 for update`, [memberId])).rows[0];
  if (!member || !canSeeLocation(actor, String(member.location_id))) throw new CrmError(404, 'not_found', 'No such member at your school.');
}

/** The desk, the member app, and the black belt clock each read their own copy of the belt. */
async function showBelt(client: Sql, memberId: string, belt: CurrentBelt, source: 'staff' | 'testing'): Promise<void> {
  if (!belt.canonicalId || !belt.awardedOn) return;
  await client.query(`update members set rank_label = $2 where id = $1`, [memberId, belt.name]);
  const key = portalBeltKey(belt.canonicalId);
  if (key) {
    await client.query(
      `update member_belt_status
          set belt_system = $2, verified_rank_key = $3, verified_source = $4, verified_at = now(),
              self_reported_rank_key = null, self_reported_at = null, stripes_earned = 0, updated_at = now()
        where member_id = $1 and (belt_system, verified_rank_key) is distinct from ($2, $3)`,
      [memberId, key.system, key.key, source],
    );
  }
  await syncBlackBeltClock(client, memberId, belt.canonicalId, belt.awardedOn);
}

export function sameBelt(a: unknown, b: unknown): boolean {
  return aliasKey(String(a || '')) === aliasKey(String(b || ''));
}

/** testing:{eventId}:{memberId} is the source ref belt testing already writes. */
export function testingEventFromRef(sourceRef: string | null | undefined): string | null {
  const match = String(sourceRef || '').match(/^testing:([0-9a-f-]{36}):/i);
  return match ? match[1] : null;
}
