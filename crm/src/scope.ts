/** Dashboard tiers for the CRM API. Firebase `staff.role` stays admin or staff. */

export const PLATFORM_ROLES = ['owner', 'school_lead', 'front_desk', 'coach', 'ops', 'family'] as const;

export type PlatformRole = (typeof PLATFORM_ROLES)[number];

export function isPlatformRole(value: string): value is PlatformRole {
  return (PLATFORM_ROLES as readonly string[]).includes(value);
}

export function platformRoleOf(actor: { role: string; platformRole?: string | null }): PlatformRole {
  if (actor.platformRole && isPlatformRole(actor.platformRole)) return actor.platformRole;
  if (actor.role === 'admin') return 'owner';
  if (actor.role === 'guardian' || actor.role === 'member') return 'family';
  return 'school_lead';
}

/** Who may enroll a student, and see what is for sale. */
export function canEnroll(role: PlatformRole) {
  return role === 'owner' || role === 'school_lead' || role === 'front_desk' || role === 'ops';
}

/** Who may set a price below or above the list: a discount on enrollment, or an agreed price on a plan change. */
export function canDiscount(role: PlatformRole) {
  return role === 'owner' || role === 'school_lead' || role === 'ops';
}

export function canApproveHolds(role: PlatformRole) {
  return role === 'owner' || role === 'school_lead';
}

/** The holds families place, with their payment days and GymDesk steps. An instructor sees only who is on hold and until when. */
export function canSeeFamilyHolds(role: PlatformRole) {
  return isStaffRole(role) && role !== 'coach';
}

export function seesAllSchools(role: PlatformRole) {
  return role === 'owner';
}

export function isStaffRole(role: PlatformRole) {
  return role !== 'family';
}
