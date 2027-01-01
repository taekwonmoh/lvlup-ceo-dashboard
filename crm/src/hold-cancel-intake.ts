/**
 * Public hold/cancel intake helpers: read the website form, match one student,
 * and fingerprint a request so a second submit does not process twice.
 * Matching never guesses. No match, or more than one, stays in staff review.
 */
import { createHash } from 'node:crypto';
import { CrmError } from './errors.ts';
import { addDays } from './holds.ts';
import { addMonths } from './hold-proration.ts';
import type { Sql } from './query.ts';

export const HOLD_CYCLE_DAYS = 70;

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const LOC_CODE: Record<string, string> = {
  waunakee: 'waunakee',
  verona: 'verona',
  eastmadison: 'eastmad',
  eastmad: 'eastmad',
  deforest: 'deforest',
  goninjawaunakee: 'goninjaW',
  goninjaw: 'goninjaW',
  goninjaverona: 'goninjaV',
  goninjav: 'goninjaV',
};

export type MatchStatus = 'matched' | 'unmatched' | 'ambiguous' | 'unchecked';

export type ParsedIntake = {
  kinds: Array<'hold' | 'cancel'>;
  locationId: string;
  studentName: string;
  email: string;
  membershipId: string | null;
  reasonHold: string;
  reasonCancel: string;
  holdStart: string | null;
  holdEnd: string | null;
  holdLength: string | null;
  actions: string;
  feedback: string;
  agreementVersion: string;
  receivedOn: string | null;
};

export type StudentMatch = {
  status: MatchStatus;
  memberId: string | null;
  membershipId: string | null;
  reviewReason: string | null;
};

export function schoolFromForm(raw: unknown): string {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  if (LOC_CODE[text.toLowerCase().replace(/[^a-z]/g, '')]) {
    return LOC_CODE[text.toLowerCase().replace(/[^a-z]/g, '')];
  }
  return text;
}

export function cleanEmail(raw: unknown): string {
  return String(raw ?? '').trim().toLowerCase();
}

export function assertEmail(raw: unknown): string {
  const email = cleanEmail(raw);
  if (!EMAIL_RE.test(email) || email.length > 160) {
    throw new CrmError(400, 'bad_email', 'Please check the email address.');
  }
  return email;
}

export function normName(raw: unknown): string {
  return String(raw ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
}

function oneLine(raw: unknown, max: number): string {
  return String(raw ?? '').trim().replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').slice(0, max);
}

function actionTokens(body: Record<string, unknown>): string[] {
  const raw = Array.isArray(body.actions) ? body.actions : (body.action ? [body.action] : []);
  return raw.map(item => oneLine(item, 40)).filter(Boolean);
}

function holdEndFor(startOn: string, length: string | null, givenEnd: string | null): string {
  if (givenEnd) return givenEnd;
  if (length === 'cycle') return addDays(startOn, HOLD_CYCLE_DAYS - 1);
  return addDays(addMonths(startOn, 1), -1);
}

/** Read either the CRM body or the website form body. */
export function parseHoldCancelIntake(body: Record<string, unknown>): ParsedIntake {
  const locationId = schoolFromForm(body.locationId || body.location || body.school);
  const studentName = oneLine(body.name || body.studentName || body.student, 160);
  const email = body.email == null || body.email === '' ? '' : assertEmail(body.email);
  const membershipId = body.membershipId ? String(body.membershipId) : null;
  const tokens = actionTokens(body);
  const actionLine = tokens.join(', ') + (body.actionOther ? ', Other: ' + oneLine(body.actionOther, 300) : '');
  const kinds: Array<'hold' | 'cancel'> = [];
  if (body.kind === 'hold' || body.kind === 'cancel') kinds.push(body.kind);
  else {
    if (/hold/i.test(actionLine) || body.reasonHold || body.holdStart) kinds.push('hold');
    if (/cancel/i.test(actionLine) || body.reasonCancel) kinds.push('cancel');
  }
  if (!kinds.length && (body.kind || actionLine)) {
    throw new CrmError(400, 'bad_kind', 'Kind must be hold or cancel.');
  }
  if (!kinds.length) throw new CrmError(400, 'bad_kind', 'Kind must be hold or cancel.');

  const holdLength = /cycle/i.test(actionLine) ? 'cycle' : /month/i.test(actionLine) ? 'month' : (body.holdLength ? String(body.holdLength) : null);
  let holdStart: string | null = null;
  let holdEnd: string | null = null;
  if (kinds.includes('hold')) {
    const start = String(body.holdStart ?? body.requestedOn ?? '').trim();
    if (!DATE_RE.test(start)) throw new CrmError(400, 'bad_date', 'holdStart must be a YYYY-MM-DD date.');
    holdStart = start;
    const givenEnd = String(body.holdEnd ?? body.holdEndOn ?? '').trim();
    holdEnd = holdEndFor(start, holdLength, DATE_RE.test(givenEnd) ? givenEnd : null);
  }

  const reasonHold = oneLine(body.reasonHold || (kinds.includes('hold') ? body.reason : ''), 500);
  const reasonCancel = oneLine(body.reasonCancel || (kinds.includes('cancel') && !kinds.includes('hold') ? body.reason : body.reasonCancel || ''), 500);
  if (kinds.includes('hold') && !reasonHold && body.reason) {
    // Website hold reason may already be in reasonHold. A CRM body uses reason.
  }

  return {
    kinds,
    locationId,
    studentName,
    email,
    membershipId,
    reasonHold: reasonHold || (kinds.includes('hold') ? oneLine(body.reason, 500) : ''),
    reasonCancel: reasonCancel || (kinds.includes('cancel') ? oneLine(body.reason, 500) : ''),
    holdStart,
    holdEnd,
    holdLength,
    actions: actionLine || kinds.join(', '),
    feedback: oneLine(body.feedback, 2000),
    agreementVersion: oneLine(body.agreementVersion, 80),
    receivedOn: body.receivedOn ? String(body.receivedOn) : null,
  };
}

export function requestFingerprint(input: {
  email: string;
  studentName: string;
  locationId: string;
  kind: string;
  holdStart?: string | null;
  holdEnd?: string | null;
  reason: string;
}): string {
  const basis = [
    cleanEmail(input.email),
    normName(input.studentName),
    input.locationId,
    input.kind,
    input.holdStart || '',
    input.holdEnd || '',
    oneLine(input.reason, 500).toLowerCase(),
  ].join('\n');
  return createHash('sha256').update(basis).digest('hex');
}

function nameMatches(typed: string, row: { first_name: string; last_name: string; preferred_name: string | null }): boolean {
  const want = normName(typed);
  if (!want) return false;
  const full = normName(`${row.first_name} ${row.last_name}`);
  const preferred = row.preferred_name ? normName(`${row.preferred_name} ${row.last_name}`) : '';
  const first = normName(row.first_name);
  return want === full || (preferred !== '' && want === preferred) || want === first;
}

/**
 * One student at this school whose family email matches and whose name matches.
 * Zero or several students is not a match. A shared membership is not a match.
 */
export async function matchHoldCancelStudent(db: Sql, input: {
  locationId: string;
  email: string;
  studentName: string;
  membershipId?: string | null;
}): Promise<StudentMatch> {
  if (input.membershipId) {
    const found = await db.query(
      `select ms.id::text as membership_id, m.id::text as member_id, ms.location_id, ms.status::text as status
         from memberships ms
         join membership_members mm on mm.membership_id = ms.id
         join members m on m.id = mm.member_id
        where ms.id = $1`,
      [input.membershipId],
    );
    if (!found.rowCount) return { status: 'unmatched', memberId: null, membershipId: null, reviewReason: 'membership_missing' };
    if (String(found.rows[0].location_id) !== input.locationId) {
      return { status: 'unmatched', memberId: null, membershipId: null, reviewReason: 'wrong_school' };
    }
    const members = new Set(found.rows.map(row => String(row.member_id)));
    if (members.size !== 1) {
      return { status: 'ambiguous', memberId: null, membershipId: String(found.rows[0].membership_id), reviewReason: 'shared_membership' };
    }
    return {
      status: 'matched',
      memberId: String(found.rows[0].member_id),
      membershipId: String(found.rows[0].membership_id),
      reviewReason: null,
    };
  }

  if (!input.email || !input.studentName) {
    return { status: 'unchecked', memberId: null, membershipId: null, reviewReason: 'name_or_email_missing' };
  }

  let rows: Array<Record<string, unknown>> = [];
  try {
    const found = await db.query(
      `select m.id::text as member_id, m.first_name, m.last_name, m.preferred_name,
              ms.id::text as membership_id, ms.status::text as status,
              (select count(*)::int from membership_members o
                join members om on om.id = o.member_id
               where o.membership_id = ms.id and o.member_id <> m.id
                 and om.status::text not in ('cancelled', 'inactive')) as others
         from members m
         join membership_members mm on mm.member_id = m.id
         join memberships ms on ms.id = mm.membership_id
        where m.location_id = $1
          and m.status::text in ('trial', 'active', 'hold')
          and ms.status::text in ('trial', 'active', 'hold', 'past_due', 'pending_cancel')
          and (
            lower(btrim(coalesce(m.email, ''))) = $2
            or exists (
              select 1 from guardian_families gf
              join guardians g on g.id = gf.guardian_id
             where gf.family_id = m.family_id
               and $2 in (
                 lower(btrim(g.email)),
                 lower(btrim(coalesce(g.secondary_email, ''))),
                 lower(btrim(coalesce(g.email_2, '')))
               )
            )
          )`,
      [input.locationId, input.email],
    );
    rows = found.rows as Array<Record<string, unknown>>;
  } catch {
    return { status: 'unchecked', memberId: null, membershipId: null, reviewReason: 'match_unavailable' };
  }

  const named = rows.filter(row => nameMatches(input.studentName, {
    first_name: String(row.first_name || ''),
    last_name: String(row.last_name || ''),
    preferred_name: row.preferred_name ? String(row.preferred_name) : null,
  }));
  const members = [...new Set(named.map(row => String(row.member_id)))];
  if (!named.length) return { status: 'unmatched', memberId: null, membershipId: null, reviewReason: 'no_match' };
  if (members.length !== 1) return { status: 'ambiguous', memberId: null, membershipId: null, reviewReason: 'multiple_matches' };

  const own = named.filter(row => Number(row.others || 0) === 0);
  const memberships = [...new Set(own.map(row => String(row.membership_id)))];
  if (!own.length) return { status: 'ambiguous', memberId: members[0], membershipId: null, reviewReason: 'shared_membership' };
  if (memberships.length !== 1) return { status: 'ambiguous', memberId: members[0], membershipId: null, reviewReason: 'multiple_memberships' };
  return { status: 'matched', memberId: members[0], membershipId: memberships[0], reviewReason: null };
}
