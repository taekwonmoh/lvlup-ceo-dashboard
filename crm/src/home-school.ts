/**
 * Home-school class access and event visibility.
 *
 * A member joins one school. Family actors may book classes only at that
 * member's own members.location_id. A sibling at another school does not open
 * that sibling's classes. Staff booking stays on the existing location-access
 * grant.
 *
 * Events keep location_id as the host venue. all_schools (or a legacy null
 * location_id) opens the event to every school of the host brand. A Go Ninja
 * event flagged show_in_lvlup_member_portal stays visible to LVLUP members.
 */
import type { Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import { brandForLocation } from './events.ts';
import { isFirstClassSchool } from './first-class-titles.ts';
import { platformRoleOf } from './scope.ts';

export const HOME_SCHOOL_CLASS_MESSAGE =
  'This class is at another school. Members can only book classes at their own school.';

export const HOME_SCHOOL_EVENT_MESSAGE =
  'This event is only for members at that school.';

export type EventVisibilityRow = {
  location_id?: unknown;
  locationId?: unknown;
  all_schools?: unknown;
  allSchools?: unknown;
  brand?: unknown;
  show_in_lvlup_member_portal?: unknown;
  showInLvlupMemberPortal?: unknown;
};

export function memberAtHomeSchool(
  memberLocationId: unknown,
  sessionLocationId: unknown,
): boolean {
  const home = String(memberLocationId || '');
  const school = String(sessionLocationId || '');
  return Boolean(home) && Boolean(school) && home === school;
}

/** Family and member actors book only at the member's own school. Staff skip this. */
export function assertFamilyHomeSchoolClass(
  actor: Actor,
  memberLocationId: unknown,
  sessionLocationId: unknown,
): void {
  if (platformRoleOf(actor) !== 'family') return;
  if (!memberAtHomeSchool(memberLocationId, sessionLocationId)) {
    throw new CrmError(403, 'wrong_school', HOME_SCHOOL_CLASS_MESSAGE);
  }
}

/**
 * At the LVLUP schools a free first class is for a new student. It has one or two spots, so a
 * member in one would close it to the website. Staff can still put a member in by hand.
 */
export function assertNotFirstClass(actor: Actor, session: { location_id?: unknown; trial_open?: unknown }): void {
  if (platformRoleOf(actor) !== 'family' || session.trial_open !== true || !isFirstClassSchool(session.location_id)) return;
  throw new CrmError(409, 'first_class_only', 'This class is for new students trying a free class. Pick another class.');
}

export function eventIsAllSchools(row: EventVisibilityRow): boolean {
  if (row.all_schools === true || row.allSchools === true) return true;
  const loc = row.location_id !== undefined ? row.location_id : row.locationId;
  return loc == null || loc === '';
}

export function eventBrandOf(row: EventVisibilityRow): 'lvlup' | 'goninja' {
  if (row.brand === 'goninja') return 'goninja';
  const loc = String((row.location_id !== undefined ? row.location_id : row.locationId) || '');
  if (loc) return brandForLocation(loc);
  return 'lvlup';
}

export function memberCanSeeEvent(
  member: { locationId: string },
  event: EventVisibilityRow,
): boolean {
  const memberLoc = String(member.locationId || '');
  if (!memberLoc) return false;
  const eventLocRaw = event.location_id !== undefined ? event.location_id : event.locationId;
  const eventLoc = eventLocRaw == null || eventLocRaw === '' ? '' : String(eventLocRaw);
  if (eventLoc && eventLoc === memberLoc) return true;
  const brand = brandForLocation(memberLoc);
  if (eventIsAllSchools(event) && eventBrandOf(event) === brand) return true;
  const portal = event.show_in_lvlup_member_portal === true || event.showInLvlupMemberPortal === true;
  if (portal && brand === 'lvlup') return true;
  return false;
}

export function assertMemberCanRegisterEvent(
  member: { locationId: string },
  event: EventVisibilityRow,
): void {
  if (!memberCanSeeEvent(member, event)) {
    throw new CrmError(403, 'wrong_school', HOME_SCHOOL_EVENT_MESSAGE);
  }
}
