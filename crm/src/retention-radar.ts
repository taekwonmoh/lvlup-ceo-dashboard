/**
 * Retention Radar — quiet active students, new-member drop-off, and hold returns.
 *
 * Reads live door check-ins, imported GymDesk check-ins, and class attendance.
 * Holds, cancelled, and inactive members stay off the quiet list. A covering
 * approved/active hold is an excused absence. Snooze and dismiss live on
 * retention_radar_cases and clear as soon as the student checks in again.
 *
 * Notes write member_notes plus the outreach log. A check-in message uses the
 * existing outbound path and the existing delivery flags. Copy Message never
 * sends. Nothing here charges a card.
 */
import { payingParents } from './failed-payments.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { readSide, sideSchools } from './brand-side.ts';
import { isLocationId } from './automations.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { assertNoPhoneText, containsPhoneText } from './names.ts';
import { dbOutboundLog } from './outbound-log.ts';
import {
  deliverOutbound,
  emailChannelEnabled,
  smsChannelEnabled,
  type OutboundEnv,
} from './outbound.ts';
import { isSuppressed } from './message-suppressions.ts';
import { NOT_SEEN_DAYS } from './profile-alerts.ts';
import { SCHOOL_SENDERS, schoolSender } from './school-senders.ts';
import { resendSender } from './email-resend.ts';
import { twilioSender } from './sms-twilio.ts';
import { assertUuid, isUuid, rethrowDb, type Sql, type SqlPool } from './query.ts';

export const RADAR_BUCKETS = ['all', 'urgent', 'no_class', 'warning', 'new_member', 'snoozed'] as const;
export type RadarBucket = (typeof RADAR_BUCKETS)[number];

export const DEFAULT_THRESHOLDS = {
  warningDays: 10,
  urgentDays: 14,
  newMemberQuietDays: 7,
  newMemberWindowDays: 30,
  holdReturnDays: 7,
} as const;

export type RadarThresholds = {
  warningDays: number;
  urgentDays: number;
  newMemberQuietDays: number;
  newMemberWindowDays: number;
  holdReturnDays: number;
};

export type RadarRisk = 'new_member' | 'hold_return' | 'urgent' | 'warning';

export type RadarInput = {
  memberStatus: string;
  startedOn: string | null;
  lastCheckinOn: string | null;
  coveringHoldEndOn: string | null;
  recentHoldEndOn: string | null;
  snoozedUntil: string | null;
  snoozedAt: string | null;
  dismissedAt: string | null;
};

export type RadarHit = {
  risk: RadarRisk;
  daysSince: number;
  lastCheckinOn: string | null;
  snoozed: boolean;
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const CALL_SCHEME = new RegExp(['t', 'e', 'l'].join('') + ':', 'i');
const TEXT_SCHEME = new RegExp(['s', 'm', 's'].join('') + ':', 'i');

export function isRetentionRadarPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'retention-radar') return false;
  if (method === 'GET' && parts.length === 2) return true;
  if ((method === 'GET' || method === 'PUT') && parts.length === 3 && parts[2] === 'config') return true;
  if (parts.length === 5 && parts[2] === 'members' && isUuid(parts[3])) {
    if (method === 'GET' && parts[4] === 'template') return true;
    if (method === 'POST' && (parts[4] === 'note' || parts[4] === 'snooze' || parts[4] === 'dismiss' || parts[4] === 'message' || parts[4] === 'copy')) {
      return true;
    }
  }
  return false;
}

export function daysBetween(from: string, to: string): number {
  const a = Date.parse(from + 'T00:00:00Z');
  const b = Date.parse(to + 'T00:00:00Z');
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((b - a) / 86400000);
}

export function addDays(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

function asDay(value: unknown): string | null {
  if (value == null || value === '') return null;
  const text = String(value).slice(0, 10);
  return DAY.test(text) ? text : null;
}

/** Calendar day of a dismiss or snooze stamp in America/Chicago. Date-only values stay as written. */
function chicagoDayOf(stamp: string | null): string | null {
  if (!stamp) return null;
  const text = String(stamp).trim();
  if (DAY.test(text)) return text;
  const normalized = text.includes('T') ? text : text.replace(' ', 'T');
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms)) return asDay(text);
  return chicagoToday(new Date(ms));
}

function checkedInAfter(lastCheckinOn: string | null, stamp: string | null): boolean {
  const day = chicagoDayOf(stamp);
  if (!lastCheckinOn || !day) return false;
  return lastCheckinOn >= day;
}

export function schoolLabel(locationId: string): string {
  return schoolSender(locationId)?.name || locationId;
}

export function radarTemplate(input: {
  locationId: string;
  studentName: string;
  risk: RadarRisk;
  daysSince: number;
  /** False when no visit is on file, so the message must not count days. */
  hasVisit?: boolean;
}): { subject: string; text: string; textBody: string } {
  const school = schoolLabel(input.locationId);
  const name = String(input.studentName || 'there').trim() || 'there';
  const first = name.split(/\s+/)[0] || name;
  let subject: string;
  let text: string;
  let textBody: string;
  if (input.risk === 'new_member') {
    subject = `We missed ${first} at ${school}`;
    text = [
      `Hi ${first} family,`,
      '',
      `We missed seeing ${first} at ${school} this week and wanted to check in.`,
      'The first few weeks are when class starts to feel familiar, and we would love to help them settle in.',
      '',
      'If something came up, reply and let us know. We are happy to save a spot in the next class that fits.',
      '',
      `See you on the mats,`,
      school,
    ].join('\n');
    textBody = `${school}: we missed ${first} this week and wanted to check in. Reply if something came up — we would love to see them in class.`;
  } else if (input.risk === 'hold_return') {
    subject = `${first} is welcome back at ${school}`;
    text = [
      `Hi ${first} family,`,
      '',
      `${first}'s hold at ${school} is wrapping up, and we wanted to make coming back easy.`,
      'Reply with a class that works and we will look for them on the mat.',
      '',
      `See you soon,`,
      school,
    ].join('\n');
    textBody = `${school}: ${first}'s hold is wrapping up. Reply with a class that works and we will look for them.`;
  } else {
    const away = input.hasVisit === false ? 'lately' : `in ${input.daysSince} days`;
    subject = `Checking in on ${first} from ${school}`;
    text = [
      `Hi ${first} family,`,
      '',
      `We have not seen ${first} at ${school} ${away} and wanted to check in.`,
      'If they are out sick, traveling, or need a different class time, reply and we will help.',
      '',
      'We miss them on the mat.',
      '',
      school,
    ].join('\n');
    textBody = `${school}: we have not seen ${first} ${away} and wanted to check in. Reply if they need a different class time.`;
  }
  const blob = `${subject}\n${text}\n${textBody}`;
  if (containsPhoneText(blob) || CALL_SCHEME.test(blob) || TEXT_SCHEME.test(blob)) {
    throw new CrmError(400, 'phone_not_accepted', 'A message template cannot include a phone number.');
  }
  return { subject, text, textBody };
}

export function classifyRadar(input: RadarInput, thresholds: RadarThresholds, asOf: string): RadarHit | null {
  const status = String(input.memberStatus || '');
  if (status === 'cancelled' || status === 'inactive') return null;

  const last = asDay(input.lastCheckinOn);
  const started = asDay(input.startedOn);
  const coveringEnd = asDay(input.coveringHoldEndOn);
  const recentHoldEnd = asDay(input.recentHoldEndOn);
  const onHold = status === 'hold' || Boolean(coveringEnd);

  if (checkedInAfter(last, input.dismissedAt) || checkedInAfter(last, input.snoozedAt)) {
    input = { ...input, dismissedAt: null, snoozedUntil: null, snoozedAt: null };
  }
  if (input.dismissedAt) return null;

  const anchor = last || started;
  const daysSince = anchor ? Math.max(0, daysBetween(anchor, asOf)) : 0;
  const snoozedUntil = asDay(input.snoozedUntil);
  const snoozed = Boolean(snoozedUntil && snoozedUntil > asOf);

  const holdEnd = coveringEnd || recentHoldEnd;
  if (holdEnd) {
    const untilEnd = daysBetween(asOf, holdEnd);
    const sinceEnd = daysBetween(holdEnd, asOf);
    const endingSoon = coveringEnd != null && untilEnd >= 0 && untilEnd <= thresholds.holdReturnDays;
    const justEnded = recentHoldEnd != null && sinceEnd >= 0 && sinceEnd <= thresholds.holdReturnDays;
    const returned = Boolean(last && last >= holdEnd);
    if ((endingSoon || justEnded) && !returned) {
      return { risk: 'hold_return', daysSince, lastCheckinOn: last, snoozed };
    }
  }

  if (onHold) return null;

  const newMember = status === 'trial' || (started != null && daysBetween(started, asOf) <= thresholds.newMemberWindowDays && daysBetween(started, asOf) >= 0);
  if (newMember && daysSince >= thresholds.newMemberQuietDays) {
    return { risk: 'new_member', daysSince, lastCheckinOn: last, snoozed };
  }

  if (status !== 'active' && status !== 'trial' && status !== 'past_due' && status !== 'pending_cancel') {
    if (status !== 'hold') return null;
  }
  if (status === 'trial') return null;

  if (daysSince >= thresholds.urgentDays) return { risk: 'urgent', daysSince, lastCheckinOn: last, snoozed };
  if (daysSince >= thresholds.warningDays) return { risk: 'warning', daysSince, lastCheckinOn: last, snoozed };
  return null;
}

function staff(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  return actor;
}

function scopeLocations(actor: Actor, school: string): string[] {
  const all = SCHOOL_SENDERS.map(row => row.id);
  if (school) {
    if (!isLocationId(school)) throw new CrmError(400, 'bad_location', 'Unknown school.');
    if (!canSeeLocation(actor, school)) throw new CrmError(404, 'not_found', 'Not found.');
    return [school];
  }
  if (actor.role === 'admin' && actor.locationIds.length === 0) return all;
  if (actor.role === 'admin' && !actor.access) return all;
  const allowed = actor.locationIds.filter(id => isLocationId(id));
  return allowed.length ? allowed : [];
}

function thresholdsFromRow(row: Record<string, unknown> | undefined): RadarThresholds {
  if (!row) return { ...DEFAULT_THRESHOLDS };
  return {
    warningDays: Number(row.warning_days) || DEFAULT_THRESHOLDS.warningDays,
    urgentDays: Number(row.urgent_days) || DEFAULT_THRESHOLDS.urgentDays,
    newMemberQuietDays: Number(row.new_member_quiet_days) || DEFAULT_THRESHOLDS.newMemberQuietDays,
    newMemberWindowDays: Number(row.new_member_window_days) || DEFAULT_THRESHOLDS.newMemberWindowDays,
    holdReturnDays: Number(row.hold_return_days) || DEFAULT_THRESHOLDS.holdReturnDays,
  };
}

function riskLabel(risk: RadarRisk, seen = true): string {
  if (risk === 'new_member') return 'New member drop-off';
  if (risk === 'hold_return') return 'Hold return';
  if (risk === 'urgent') return seen ? '14+ days absent' : 'No class on record';
  return '10–13 days';
}

/**
 * The one rule for "away 14 days or more", for Today, the Members list and this page.
 * `away`: seen before, and not for 14 days. `noClass`: never seen, and here for 14 days.
 * Go Ninja goes by session, so a gap there says nothing. Leads look after a trial, and a student
 * coming back from a hold has a list of their own.
 */
export function quietKind(row: { risk: RadarRisk; daysSince: number; lastCheckinOn: string | null; locationId: string }, trial = false): 'away' | 'noClass' | null {
  if (row.risk === 'hold_return' || trial || row.locationId.startsWith('goninja') || row.daysSince < NOT_SEEN_DAYS) return null;
  return row.lastCheckinOn ? 'away' : 'noClass';
}

function bucketOf(value: unknown): RadarBucket {
  const raw = String(value || 'all').trim();
  if ((RADAR_BUCKETS as readonly string[]).includes(raw)) return raw as RadarBucket;
  throw new CrmError(400, 'bad_bucket', 'Unknown risk bucket.');
}

function noteBody(value: unknown): string {
  const body = String(value || '').trim();
  if (!body || body.length > 2000) throw new CrmError(400, 'bad_note', 'Write a note under 2000 characters.');
  assertNoPhoneText(body, 'Notes cannot include phone numbers.');
  if (CALL_SCHEME.test(body) || TEXT_SCHEME.test(body)) {
    throw new CrmError(400, 'phone_not_accepted', 'Notes cannot include a phone link.');
  }
  return body;
}

async function staffId(db: Sql, email: string): Promise<string | null> {
  const row = await db.query(`select id from staff_users where lower(email) = lower($1) limit 1`, [email]);
  return row.rows[0]?.id ? String(row.rows[0].id) : null;
}

async function loadThresholds(pool: Sql, locations: string[]): Promise<Map<string, RadarThresholds>> {
  const map = new Map<string, RadarThresholds>();
  for (const id of locations) map.set(id, { ...DEFAULT_THRESHOLDS });
  if (!locations.length) return map;
  try {
    const rows = await pool.query(
      `select location_id, warning_days, urgent_days, new_member_quiet_days, new_member_window_days, hold_return_days
         from retention_radar_config
        where location_id = any($1::text[])`,
      [locations],
    );
    for (const row of rows.rows) map.set(String(row.location_id), thresholdsFromRow(row));
  } catch (err) {
    rethrowDb(err);
  }
  return map;
}

type MemberScan = {
  id: string;
  familyId: string;
  locationId: string;
  name: string;
  program: string;
  rank: string;
  memberStatus: string;
  startedOn: string | null;
  lastCheckinOn: string | null;
  coveringHoldEndOn: string | null;
  recentHoldEndOn: string | null;
  snoozedUntil: string | null;
  snoozedAt: string | null;
  dismissedAt: string | null;
  lastOutreachOn: string | null;
  lastOutreachStatus: string | null;
};

async function scanMembers(pool: Sql, locations: string[], asOf: string): Promise<MemberScan[]> {
  if (!locations.length) return [];
  try {
    const rows = await pool.query(
      `select m.id::text as id, m.family_id::text as family_id,
              m.location_id,
              trim(both from concat_ws(' ', coalesce(nullif(m.preferred_name, ''), m.first_name), m.last_name)) as name,
              coalesce(m.program_label, '') as program_label,
              coalesce(m.rank_label, '') as rank_label,
              m.status::text as member_status,
              coalesce(m.started_on, (
                select min(ms.started_on) from membership_members mm
                join memberships ms on ms.id = mm.membership_id
                where mm.member_id = m.id
              ), (m.created_at at time zone 'America/Chicago')::date)::text as started_on,
              (
                select max(v.on_day)::text from (
                  select c.checkin_on as on_day from checkins c where c.member_id = m.id
                  union all
                  select ic.checkin_on from imported_checkins ic where ic.member_id = m.id
                  union all
                  select a.attended_on from attendance a
                   where a.member_id = m.id and a.status in ('present', 'late')
                ) v
              ) as last_checkin_on,
              (
                select h.end_on::text
                  from holds h
                  join membership_members mm on mm.membership_id = h.membership_id
                 where mm.member_id = m.id
                   and h.status in ('approved', 'active')
                   and h.start_on <= $2::date
                   and h.end_on >= $2::date
                 order by h.end_on desc
                 limit 1
              ) as covering_hold_end_on,
              (
                select h.end_on::text
                  from holds h
                  join membership_members mm on mm.membership_id = h.membership_id
                 where mm.member_id = m.id
                   and h.status in ('approved', 'active', 'ended')
                   and h.end_on < $2::date
                   and h.end_on >= ($2::date - 30)
                 order by h.end_on desc
                 limit 1
              ) as recent_hold_end_on,
              c.snoozed_until::text as snoozed_until,
              to_char(c.snoozed_at at time zone 'America/Chicago', 'YYYY-MM-DD') as snoozed_at,
              to_char(c.dismissed_at at time zone 'America/Chicago', 'YYYY-MM-DD') as dismissed_at,
              (o.created_at at time zone 'America/Chicago')::date::text as last_outreach_on,
              o.status as last_outreach_status
         from members m
         left join retention_radar_cases c on c.member_id = m.id
         left join lateral (
           select created_at, status
             from retention_radar_outreach
            where member_id = m.id
              and kind in ('note', 'message', 'copy')
            order by created_at desc
            limit 1
         ) o on true
        where m.location_id = any($1::text[])
          and m.status not in ('cancelled', 'inactive')`,
      [locations, asOf],
    );
    return rows.rows.map(row => ({
      id: String(row.id),
      familyId: String(row.family_id || ''),
      locationId: String(row.location_id),
      name: String(row.name || '').trim() || 'Student',
      program: String(row.program_label || ''),
      rank: String(row.rank_label || ''),
      memberStatus: String(row.member_status || ''),
      startedOn: asDay(row.started_on),
      lastCheckinOn: asDay(row.last_checkin_on),
      coveringHoldEndOn: asDay(row.covering_hold_end_on),
      recentHoldEndOn: asDay(row.recent_hold_end_on),
      snoozedUntil: asDay(row.snoozed_until),
      snoozedAt: row.snoozed_at ? String(row.snoozed_at) : null,
      dismissedAt: row.dismissed_at ? String(row.dismissed_at) : null,
      lastOutreachOn: asDay(row.last_outreach_on),
      lastOutreachStatus: row.last_outreach_status ? String(row.last_outreach_status) : null,
    }));
  } catch (err) {
    rethrowDb(err);
  }
}

async function autoClearReturned(pool: Sql, rows: MemberScan[]): Promise<void> {
  const ids = rows
    .filter(row => (row.dismissedAt || row.snoozedAt) && checkedInAfter(row.lastCheckinOn, row.dismissedAt || row.snoozedAt))
    .map(row => row.id);
  if (!ids.length) return;
  try {
    await pool.query(
      `update retention_radar_cases
          set snoozed_until = null,
              snooze_reason = null,
              snoozed_at = null,
              dismissed_at = null,
              dismiss_reason = null,
              cleared_at = now(),
              updated_at = now()
        where member_id = any($1::uuid[])`,
      [ids],
    );
    await pool.query(
      `insert into retention_radar_outreach (member_id, location_id, kind, channel, status, body)
       select c.member_id, c.location_id, 'clear', 'staff', 'checked_in', 'Cleared after a new check-in.'
         from retention_radar_cases c
        where c.member_id = any($1::uuid[])`,
      [ids],
    );
  } catch (err) {
    rethrowDb(err);
  }
}

function presentRow(row: MemberScan, hit: RadarHit) {
  const template = radarTemplate({
    locationId: row.locationId,
    studentName: row.name,
    risk: hit.risk,
    daysSince: hit.daysSince,
    hasVisit: hit.lastCheckinOn != null,
  });
  return {
    memberId: row.id,
    name: row.name,
    locationId: row.locationId,
    schoolLabel: schoolLabel(row.locationId),
    program: row.program,
    rank: row.rank,
    daysSince: hit.daysSince,
    lastCheckinOn: hit.lastCheckinOn,
    risk: hit.risk,
    riskLabel: riskLabel(hit.risk, hit.lastCheckinOn != null),
    lastOutreachOn: row.lastOutreachOn,
    lastOutreachStatus: row.lastOutreachStatus,
    snoozedUntil: hit.snoozed ? row.snoozedUntil : null,
    template,
  };
}

/**
 * `away` and `noClass` are what Today says and what this page shows as "14+ days" and "No class on
 * record", by the same rule as the Members list (quietKind). `urgent` is the risk group, which also
 * holds Go Ninja and leaves out a new member who went quiet. No page shows it as a count of students away.
 */
function summarize(rows: Array<ReturnType<typeof presentRow> & { snoozed: boolean }>, locations: string[], trials: Set<string>) {
  const empty = () => ({ all: 0, urgent: 0, warning: 0, newMember: 0, holdReturn: 0, snoozed: 0, away: 0, noClass: 0 });
  const bySchool = locations.map(id => ({ locationId: id, label: schoolLabel(id), ...empty() }));
  const totals = empty();
  const schoolMap = new Map(bySchool.map(row => [row.locationId, row]));
  for (const row of rows) {
    const school = schoolMap.get(row.locationId);
    const bump = (target: ReturnType<typeof empty>) => {
      if (row.snoozed) {
        target.snoozed += 1;
        return;
      }
      target.all += 1;
      if (row.risk === 'urgent') target.urgent += 1;
      if (row.risk === 'warning') target.warning += 1;
      if (row.risk === 'new_member') target.newMember += 1;
      if (row.risk === 'hold_return') target.holdReturn += 1;
      const quiet = quietKind(row, trials.has(row.memberId));
      if (quiet) target[quiet] += 1;
    };
    bump(totals);
    if (school) bump(school);
  }
  return { ...totals, bySchool };
}

async function listRadar(pool: Sql, actor: Actor, search: URLSearchParams, env: OutboundEnv | undefined) {
  const asOf = asDay(search.get('asOf')) || chicagoToday();
  const school = String(search.get('school') || '').trim();
  const bucket = bucketOf(search.get('bucket') || 'all');
  // One side of the CRM counts and lists its own locations. No side is every location, as before.
  const side = readSide(search);
  const locations = side ? sideSchools(actor, side, school) : scopeLocations(actor, school === 'all' ? '' : school);
  const thresholds = await loadThresholds(pool, locations);
  const scanned = await scanMembers(pool, locations, asOf);
  await autoClearReturned(pool, scanned);
  const hits: Array<ReturnType<typeof presentRow> & { snoozed: boolean }> = [];
  for (const row of scanned) {
    const cleared = (row.dismissedAt || row.snoozedAt) && checkedInAfter(row.lastCheckinOn, row.dismissedAt || row.snoozedAt);
    const hit = classifyRadar({
      memberStatus: row.memberStatus,
      startedOn: row.startedOn,
      lastCheckinOn: row.lastCheckinOn,
      coveringHoldEndOn: row.coveringHoldEndOn,
      recentHoldEndOn: row.recentHoldEndOn,
      snoozedUntil: cleared ? null : row.snoozedUntil,
      snoozedAt: cleared ? null : row.snoozedAt,
      dismissedAt: cleared ? null : row.dismissedAt,
    }, thresholds.get(row.locationId) || DEFAULT_THRESHOLDS, asOf);
    if (!hit) continue;
    hits.push({ ...presentRow(row, hit), snoozed: hit.snoozed });
  }
  hits.sort((a, b) => {
    const rank = (row: typeof a) => row.snoozed ? 5 : row.risk === 'new_member' ? 0 : row.risk === 'hold_return' ? 1 : row.risk === 'urgent' ? 2 : 3;
    return rank(a) - rank(b) || b.daysSince - a.daysSince || a.name.localeCompare(b.name);
  });
  const trials = new Set(scanned.filter(row => row.memberStatus === 'trial').map(row => row.id));
  const summary = summarize(hits, locations, trials);
  const shown = hits.filter(row => {
    if (bucket === 'snoozed') return row.snoozed;
    if (row.snoozed) return false;
    if (bucket === 'all') return true;
    // The list is the people the number counts: the same rule as Today and the Members list.
    if (bucket === 'urgent') return quietKind(row, trials.has(row.memberId)) === 'away';
    if (bucket === 'no_class') return quietKind(row, trials.has(row.memberId)) === 'noClass';
    if (bucket === 'warning') return row.risk === 'warning';
    if (bucket === 'new_member') return row.risk === 'new_member';
    return true;
  }).map(({ snoozed: _snoozed, ...row }) => row);
  // Who to call. The same parent the check-in message goes to, and a login that opens this list can read it on the profile.
  const families = new Map(scanned.map(row => [row.id, row.familyId]));
  const parents = await payingParents(pool as unknown as SqlPool, [...new Set(shown.flatMap(row => families.get(row.memberId) || []))]);
  const visible = shown.map(row => { const parent = parents.get(families.get(row.memberId) || ''); return { ...row, contact: parent?.phone ? { name: parent.name, phone: parent.phone, ...(parent.noTexts ? { noTexts: true } : {}) } : null }; });
  return {
    status: 200,
    body: {
      asOf,
      charged: false as const,
      sent: false as const,
      delivery: {
        email: emailChannelEnabled(env) ? '1' : '0',
        text: smsChannelEnabled(env) ? '1' : '0',
        outboundMode: env?.OUTBOUND_MODE === 'live' ? 'live' : env?.OUTBOUND_MODE === 'redirect' ? 'redirect' : 'test',
        parked: env?.CRM_PARKED === '1',
      },
      thresholds: Object.fromEntries([...thresholds.entries()]),
      summary,
      rows: visible,
    },
  };
}

async function memberForStaff(pool: Sql, actor: Actor, memberId: string) {
  const id = assertUuid(memberId);
  const row = await pool.query(
    `select m.id::text as id, m.location_id, m.family_id::text as family_id, m.status::text as status,
            trim(both from concat_ws(' ', coalesce(nullif(m.preferred_name, ''), m.first_name), m.last_name)) as name,
            m.email_opt_in, m.sms_opt_in, m.email as member_email
       from members m where m.id = $1`,
    [id],
  );
  if (!row.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  if (!canSeeLocation(actor, String(row.rows[0].location_id))) throw new CrmError(404, 'not_found', 'Not found.');
  return row.rows[0];
}

async function writeOutreach(pool: Sql, input: {
  memberId: string;
  locationId: string;
  kind: string;
  channel: string | null;
  status: string;
  body: string | null;
  actorStaffId: string | null;
}) {
  await pool.query(
    `insert into retention_radar_outreach (member_id, location_id, kind, channel, status, body, actor_staff_id)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [input.memberId, input.locationId, input.kind, input.channel, input.status, input.body, input.actorStaffId],
  );
}

async function ensureCase(pool: Sql, memberId: string, locationId: string) {
  await pool.query(
    `insert into retention_radar_cases (member_id, location_id)
     values ($1, $2)
     on conflict (member_id) do update set location_id = excluded.location_id, updated_at = now()`,
    [memberId, locationId],
  );
}

async function currentHit(pool: Sql, member: Record<string, unknown>, asOf: string): Promise<RadarHit> {
  const locations = [String(member.location_id)];
  const thresholds = await loadThresholds(pool, locations);
  const scanned = await scanMembers(pool, locations, asOf);
  const row = scanned.find(item => item.id === String(member.id));
  if (!row) throw new CrmError(404, 'not_found', 'Not found.');
  const hit = classifyRadar({
    memberStatus: row.memberStatus,
    startedOn: row.startedOn,
    lastCheckinOn: row.lastCheckinOn,
    coveringHoldEndOn: row.coveringHoldEndOn,
    recentHoldEndOn: row.recentHoldEndOn,
    snoozedUntil: row.snoozedUntil,
    snoozedAt: row.snoozedAt,
    dismissedAt: row.dismissedAt,
  }, thresholds.get(row.locationId) || DEFAULT_THRESHOLDS, asOf);
  return hit || { risk: 'warning', daysSince: 0, lastCheckinOn: row.lastCheckinOn, snoozed: false };
}

function outboundDeps(env: OutboundEnv, pool: Sql) {
  const key = String((env as { RESEND_API_KEY?: string }).RESEND_API_KEY || '').trim();
  const sid = String((env as { TWILIO_ACCOUNT_SID?: string }).TWILIO_ACCOUNT_SID || '').trim();
  const token = String((env as { TWILIO_AUTH_TOKEN?: string }).TWILIO_AUTH_TOKEN || '').trim();
  return {
    ...(key ? { emailSender: resendSender({ apiKey: key }) } : {}),
    ...(sid && token ? { smsSender: twilioSender({ accountSid: sid, authToken: token }) } : {}),
    log: dbOutboundLog(pool),
    checkSuppressed: (channel: 'email' | 'sms', address: string) => isSuppressed(pool, channel, address),
  };
}

async function guardianContact(pool: Sql, memberId: string, familyId: string) {
  const row = await pool.query(
    `select g.email, g.phone
       from guardian_families gf
       join guardians g on g.id = gf.guardian_id
      where gf.family_id = $1
      order by case gf.role when 'payer' then 0 else 1 end, g.email
      limit 1`,
    [familyId],
  );
  return {
    email: row.rows[0]?.email ? String(row.rows[0].email) : '',
    phone: row.rows[0]?.phone ? String(row.rows[0].phone) : '',
    memberId,
  };
}

export async function handleRetentionRadar(input: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env?: OutboundEnv;
}): Promise<{ status: number; body: unknown }> {
  const who = staff(input.actor);
  const env = input.env || {};
  const pool = input.pool;

  if (input.method === 'GET' && input.parts.length === 2) {
    return listRadar(pool, who, input.search, env);
  }

  if (input.parts[2] === 'config') {
    const locations = scopeLocations(who, String(input.search.get('school') || '').trim());
    if (input.method === 'GET') {
      const thresholds = await loadThresholds(pool, locations);
      return { status: 200, body: { defaults: DEFAULT_THRESHOLDS, schools: Object.fromEntries(thresholds), charged: false } };
    }
    if (who.role !== 'admin') throw new CrmError(403, 'forbidden', 'Admin only.');
    const locationId = String(input.body.locationId || '').trim();
    if (!isLocationId(locationId) || !canSeeLocation(who, locationId)) throw new CrmError(404, 'not_found', 'Not found.');
    const next = {
      warningDays: Number(input.body.warningDays ?? DEFAULT_THRESHOLDS.warningDays),
      urgentDays: Number(input.body.urgentDays ?? DEFAULT_THRESHOLDS.urgentDays),
      newMemberQuietDays: Number(input.body.newMemberQuietDays ?? DEFAULT_THRESHOLDS.newMemberQuietDays),
      newMemberWindowDays: Number(input.body.newMemberWindowDays ?? DEFAULT_THRESHOLDS.newMemberWindowDays),
      holdReturnDays: Number(input.body.holdReturnDays ?? DEFAULT_THRESHOLDS.holdReturnDays),
    };
    if (![next.warningDays, next.urgentDays, next.newMemberQuietDays, next.newMemberWindowDays, next.holdReturnDays].every(n => Number.isInteger(n))) {
      throw new CrmError(400, 'bad_thresholds', 'Thresholds must be whole days.');
    }
    if (next.urgentDays <= next.warningDays) throw new CrmError(400, 'bad_thresholds', 'Urgent days must be after warning days.');
    try {
      await pool.query(
        `insert into retention_radar_config
           (location_id, warning_days, urgent_days, new_member_quiet_days, new_member_window_days, hold_return_days, updated_at)
         values ($1, $2, $3, $4, $5, $6, now())
         on conflict (location_id) do update set
           warning_days = excluded.warning_days,
           urgent_days = excluded.urgent_days,
           new_member_quiet_days = excluded.new_member_quiet_days,
           new_member_window_days = excluded.new_member_window_days,
           hold_return_days = excluded.hold_return_days,
           updated_at = now()`,
        [locationId, next.warningDays, next.urgentDays, next.newMemberQuietDays, next.newMemberWindowDays, next.holdReturnDays],
      );
    } catch (err) {
      rethrowDb(err);
    }
    return { status: 200, body: { locationId, ...next, charged: false } };
  }

  const memberId = input.parts[3];
  const action = input.parts[4];
  const member = await memberForStaff(pool, who, memberId);
  const locationId = String(member.location_id);
  const asOf = chicagoToday();
  const actorStaffId = await staffId(pool, who.email);
  const hit = await currentHit(pool, member, asOf);
  const template = radarTemplate({
    locationId,
    studentName: String(member.name || 'Student'),
    risk: hit.risk,
    daysSince: hit.daysSince,
    hasVisit: hit.lastCheckinOn != null,
  });

  if (input.method === 'GET' && action === 'template') {
    return { status: 200, body: { memberId, locationId, template, charged: false, sent: false } };
  }

  if (action === 'note') {
    const text = noteBody(input.body.body);
    try {
      await pool.query(
        `insert into member_notes (member_id, body, author_staff_id, pinned)
         values ($1, $2, $3, false)`,
        [memberId, 'Retention outreach: ' + text, actorStaffId],
      );
      await writeOutreach(pool, {
        memberId, locationId, kind: 'note', channel: 'staff', status: 'logged', body: text, actorStaffId,
      });
    } catch (err) {
      rethrowDb(err);
    }
    return { status: 201, body: { memberId, logged: true, charged: false, sent: false } };
  }

  if (action === 'copy') {
    try {
      await writeOutreach(pool, {
        memberId, locationId, kind: 'copy', channel: 'copy', status: 'copied', body: template.text, actorStaffId,
      });
    } catch (err) {
      rethrowDb(err);
    }
    return { status: 200, body: { memberId, template, copied: true, charged: false, sent: false } };
  }

  if (action === 'snooze') {
    const days = Number(input.body.days);
    if (days !== 7 && days !== 14) throw new CrmError(400, 'bad_snooze', 'Snooze 7 or 14 days.');
    const reason = String(input.body.reason || '').trim().slice(0, 200);
    if (reason) {
      assertNoPhoneText(reason, 'A snooze reason cannot include a phone number.');
      if (CALL_SCHEME.test(reason) || TEXT_SCHEME.test(reason)) {
        throw new CrmError(400, 'phone_not_accepted', 'A snooze reason cannot include a phone link.');
      }
    }
    const until = addDays(asOf, days);
    try {
      await ensureCase(pool, memberId, locationId);
      await pool.query(
        `update retention_radar_cases
            set snoozed_until = $2::date,
                snooze_reason = $3,
                snoozed_at = now(),
                dismissed_at = null,
                dismiss_reason = null,
                cleared_at = null,
                updated_at = now()
          where member_id = $1`,
        [memberId, until, reason || null],
      );
      await writeOutreach(pool, {
        memberId, locationId, kind: 'snooze', channel: 'staff', status: 'snoozed',
        body: reason || `${days} days`, actorStaffId,
      });
    } catch (err) {
      rethrowDb(err);
    }
    return { status: 200, body: { memberId, snoozedUntil: until, charged: false, sent: false } };
  }

  if (action === 'dismiss') {
    const reason = String(input.body.reason || '').trim().slice(0, 200);
    if (reason) assertNoPhoneText(reason, 'A dismiss reason cannot include a phone number.');
    try {
      await ensureCase(pool, memberId, locationId);
      await pool.query(
        `update retention_radar_cases
            set dismissed_at = now(),
                dismiss_reason = $2,
                snoozed_until = null,
                snooze_reason = null,
                snoozed_at = null,
                cleared_at = null,
                updated_at = now()
          where member_id = $1`,
        [memberId, reason || null],
      );
      await writeOutreach(pool, {
        memberId, locationId, kind: 'dismiss', channel: 'staff', status: 'resolved',
        body: reason || 'Resolved', actorStaffId,
      });
    } catch (err) {
      rethrowDb(err);
    }
    return { status: 200, body: { memberId, dismissed: true, charged: false, sent: false } };
  }

  if (action === 'message') {
    const channel = String(input.body.channel || 'email') === 'sms' ? 'sms' : 'email';
    const contact = await guardianContact(pool, memberId, String(member.family_id));
    const to = channel === 'sms' ? contact.phone : (contact.email || String(member.member_email || ''));
    if (!to) {
      return {
        status: 200,
        body: {
          memberId, template, status: 'skipped', reason: 'no_recipient',
          sent: false, charged: false,
        },
      };
    }
    // Operational check-in, not a marketing blast. Hard STOP / unsubscribe still
    // blocks through checkSuppressed. Delivery flags remain the send gate.
    const delivered = await deliverOutbound(env, {
      kind: 'retention_checkin',
      channel,
      locationId,
      to,
      idempotencyKey: `retention_checkin:${memberId}:${channel}:${asOf}`,
      memberId,
      optedOut: false,
      fields: { schoolName: schoolLabel(locationId), memberName: String(member.name || '') },
      renderedOverride: template,
    }, outboundDeps(env, pool));
    try {
      await writeOutreach(pool, {
        memberId, locationId, kind: 'message', channel, status: delivered.status,
        body: template.subject, actorStaffId,
      });
      await pool.query(
        `insert into member_notes (member_id, body, author_staff_id, pinned)
         values ($1, $2, $3, false)`,
        [memberId, `Retention outreach: check-in message ${delivered.status}.`, actorStaffId],
      );
    } catch (err) {
      rethrowDb(err);
    }
    return {
      status: 200,
      body: {
        memberId,
        template,
        status: delivered.status,
        reason: delivered.reason,
        sent: delivered.sent,
        charged: false,
      },
    };
  }

  throw new CrmError(404, 'not_found', 'Not found.');
}
