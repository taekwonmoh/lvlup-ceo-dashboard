/**
 * Cross-school class grants for family booking.
 *
 * membership_location_access already opens another school for staff booking and
 * door check-in. Family booking used to refuse every class that was not at the
 * member's own school. An active grant now lets that member book the classes the
 * grant covers. A grant with no class list and no name still covers every class
 * at that school. The weekly cap counts only bookings under that grant, Monday
 * through Sunday in America/Chicago.
 *
 * Staff booking and door check-in stay on the school-level grant.
 */
import type { Actor } from './auth.ts';
import { addDays, mondayOf } from './class-access.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { memberAtHomeSchool, HOME_SCHOOL_CLASS_MESSAGE } from './home-school.ts';
import type { Sql } from './query.ts';
import { platformRoleOf } from './scope.ts';

const SCHOOL_NAMES: Record<string, string> = {
  waunakee: 'Waunakee', eastmad: 'East Madison', verona: 'Verona', deforest: 'DeForest',
  goninjaW: 'Go Ninja Waunakee', goninjaV: 'Go Ninja Verona',
};

export type ClassGrant = {
  memberId: string;
  membershipId: string;
  locationId: string;
  classTemplateIds: string[] | null;
  classNameMatch: string | null;
  maxBookingsPerWeek: number | null;
};

export type GrantSession = {
  id?: unknown;
  location_id?: unknown;
  locationId?: unknown;
  template_id?: unknown;
  templateId?: unknown;
  title?: unknown;
  starts_at?: unknown;
  startsAt?: unknown;
};

const LIVE = `ms.status::text in ('active', 'trial', 'past_due', 'hold', 'pending_cancel')`;

export function schoolName(locationId: string): string {
  return SCHOOL_NAMES[locationId] || locationId;
}

function text(value: unknown): string {
  return String(value ?? '').trim();
}

function idsOf(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.length) return null;
  return value.map(id => String(id)).filter(Boolean);
}

/** One word for a class title: small letters, one space, every dash alike. */
export function grantNameKey(value: unknown): string {
  return String(value ?? '').replace(/\u00a0/g, ' ').replace(/[\u2010-\u2014\u2212]/g, '-').toLowerCase().replace(/\s+/g, ' ').trim();
}

export function grantCoversClass(grant: ClassGrant, session: GrantSession): boolean {
  const school = text(session.location_id ?? session.locationId);
  if (!school || school !== grant.locationId) return false;
  const templates = grant.classTemplateIds;
  const name = grant.classNameMatch ? grantNameKey(grant.classNameMatch) : '';
  if (!templates && !name) return true;
  const templateId = text(session.template_id ?? session.templateId);
  // Picked classes are the grant. A name match is used only when no classes were picked.
  if (templates) return Boolean(templateId && templates.includes(templateId));
  return Boolean(name && grantNameKey(session.title).includes(name));
}

export function grantWeekMessage(grant: ClassGrant, sessionTitle?: unknown): string {
  const cap = grant.maxBookingsPerWeek || 1;
  const school = schoolName(grant.locationId);
  const named = grant.classNameMatch ? grant.classNameMatch.replace(/\s+/g, ' ').trim() : '';
  const title = String(sessionTitle ?? '');
  const label = named || (/legacy/i.test(title) ? 'Legacy' : '');
  const kind = label ? `${label} class` : 'class';
  const many = cap === 1 ? `1 ${kind}` : `${cap} ${kind}es`;
  return `You can book ${many} per week at ${school}.`;
}

export function grantScopeMessage(grant: ClassGrant): string {
  const school = schoolName(grant.locationId);
  if (grant.classNameMatch) return `This class is not included in the ${grant.classNameMatch} access at ${school}.`;
  return `This class is not included in the access at ${school}.`;
}

function rowGrant(row: Record<string, unknown>): ClassGrant {
  const cap = row.max_bookings_per_week == null || row.max_bookings_per_week === '' ? null : Number(row.max_bookings_per_week);
  return {
    memberId: String(row.member_id),
    membershipId: String(row.membership_id),
    locationId: String(row.location_id),
    classTemplateIds: idsOf(row.class_template_ids),
    classNameMatch: text(row.class_name_match) || null,
    maxBookingsPerWeek: cap != null && Number.isFinite(cap) && cap >= 1 ? Math.round(cap) : null,
  };
}

/** Grants on a live membership this student is on. */
export async function loadMemberGrants(db: Sql, memberIds: string[]): Promise<ClassGrant[]> {
  const ids = [...new Set(memberIds.filter(Boolean))];
  if (!ids.length) return [];
  const rows = await db.query(
    `/* location-grant */
     select mm.member_id::text as member_id, a.membership_id::text as membership_id, a.location_id,
            a.class_template_ids, a.class_name_match, a.max_bookings_per_week
       from membership_members mm
       join memberships ms on ms.id = mm.membership_id
       join membership_location_access a on a.membership_id = ms.id
      where mm.member_id = any($1::uuid[])
        and ${LIVE}`,
    [ids],
  );
  return (rows.rows as Record<string, unknown>[]).map(rowGrant);
}

export function grantsFor(grants: ClassGrant[], memberId: string, locationId: string): ClassGrant[] {
  return grants.filter(grant => grant.memberId === memberId && grant.locationId === locationId);
}

export function coveringGrant(grants: ClassGrant[], memberId: string, session: GrantSession): ClassGrant | null {
  const school = text(session.location_id ?? session.locationId);
  return grantsFor(grants, memberId, school).find(grant => grantCoversClass(grant, session)) || null;
}

function sessionDay(session: GrantSession): string {
  const raw = session.starts_at ?? session.startsAt;
  const at = raw instanceof Date ? raw : new Date(String(raw || ''));
  if (Number.isNaN(at.getTime())) return chicagoToday();
  return chicagoToday(at);
}

/** Booked and waitlisted seats under this grant in the class's Chicago week. */
export async function grantBookingsThisWeek(db: Sql, grant: ClassGrant, session: GrantSession): Promise<number> {
  const day = sessionDay(session);
  const monday = mondayOf(day);
  const sunday = addDays(monday, 6);
  const rows = await db.query(
    `/* location-grant-week */
     select s.id, s.location_id, s.template_id, s.title, s.starts_at
       from bookings b
       join class_sessions s on s.id = b.session_id
      where b.member_id = $1
        and b.status in ('booked', 'waitlist')
        and s.location_id = $2
        and (s.starts_at at time zone 'America/Chicago')::date between $3::date and $4::date`,
    [grant.memberId, grant.locationId, monday, sunday],
  );
  return (rows.rows as GrantSession[]).filter(row => grantCoversClass(grant, row)).length;
}

/**
 * Family actors book at the member's own school, or at another school when a
 * grant on their membership covers this class and the weekly cap still has room.
 * Staff skip this. Home-school classes are unchanged.
 */
export async function assertFamilyMayBookClass(
  db: Sql,
  actor: Actor,
  memberId: string,
  memberLocationId: unknown,
  session: GrantSession,
): Promise<void> {
  if (platformRoleOf(actor) !== 'family') return;
  const school = text(session.location_id ?? session.locationId);
  if (memberAtHomeSchool(memberLocationId, school)) return;
  const grants = grantsFor(await loadMemberGrants(db, [memberId]), memberId, school);
  if (!grants.length) throw new CrmError(403, 'wrong_school', HOME_SCHOOL_CLASS_MESSAGE);
  const grant = grants.find(row => grantCoversClass(row, session));
  if (!grant) throw new CrmError(403, 'grant_scope', grantScopeMessage(grants[0]));
  if (grant.maxBookingsPerWeek != null) {
    const used = await grantBookingsThisWeek(db, grant, session);
    if (used >= grant.maxBookingsPerWeek) throw new CrmError(409, 'grant_week', grantWeekMessage(grant, session.title));
  }
}

/** Schools whose classes this household may see, home schools plus grant schools. */
export function grantSchools(grants: ClassGrant[]): string[] {
  return [...new Set(grants.map(grant => grant.locationId))];
}

export function memberMaySeeGrantedClass(
  member: { id: string; locationId: string },
  session: GrantSession,
  grants: ClassGrant[],
): boolean {
  const school = text(session.location_id ?? session.locationId);
  if (member.locationId && member.locationId === school) return true;
  return Boolean(coveringGrant(grants, member.id, session));
}
