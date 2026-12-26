/**
 * Maps a verified Firebase ID token into a CRM {@link Actor}.
 *
 * The role, schools, and finance flag come ONLY from Google-signed custom claims
 * on the token (set by the owner via the Firebase Admin SDK — see docs/auth.md),
 * never from any request body or query field. The Worker does not read the
 * Firebase Realtime DB and holds no admin credential; the signed token IS the
 * identity record.
 *
 * Custom-claim contract (nested object claim `crm`):
 *   crm: {
 *     role: "admin" | "staff",                 // required for any staff access
 *     platformRole?: "owner" | "school_lead" | "front_desk" | "coach" | "ops",
 *     schools?: string[],                      // canonical loc ids; omit/empty = all (admin/owner)
 *     finance?: boolean                        // unlocks GymDesk/finance; admins always pass
 *   }
 *
 * A verified user with NO valid `crm` claim is authenticated but unprivileged
 * (role "member", no schools, no finance, no family, no member id). Staff and
 * finance gates reject that actor. A parent is not given a custom claim: after
 * this mapping, `lookupParentByEmail` (`parent-identity.ts`) fills `familyIds`
 * and `memberId` from the CRM guardian and member rows for the verified email.
 * A verified email that matches neither stays on this empty actor.
 *
 * The one exception is `parkedAllowlistAdmin`, and only when the verifier was
 * given an allowlist because `CRM_PARKED` is exactly `"1"`. That path is not
 * used for any other value of the flag.
 */
import type { Actor } from './auth.ts';
import { isPlatformRole, platformRoleOf, type PlatformRole } from './scope.ts';
import { isSchoolId } from './school-scope.ts';
import type { FirebaseClaims } from './firebase-auth.ts';

function crmClaim(claims: Record<string, unknown>): Record<string, unknown> | null {
  const raw = claims.crm;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

function schoolsFrom(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    const id = String(entry);
    if (isSchoolId(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * Build an {@link Actor} from a verified Firebase token. `verified` MUST be the
 * return value of `verifyFirebaseIdToken` (signature + aud/iss/exp/email already
 * checked) — this function trusts its claims and performs no crypto of its own.
 */
export function firebaseActor(verified: FirebaseClaims): Actor {
  const email = verified.email.toLowerCase();
  const exp = verified.exp;
  const crm = crmClaim(verified.claims);
  const role = crm && (crm.role === 'admin' || crm.role === 'staff') ? crm.role : null;

  if (!role) {
    // Authenticated, but not a provisioned CRM staff identity. Most-restrictive
    // actor: every staff/finance assertion fails, every school scope is empty.
    return {
      role: 'member',
      email,
      locationIds: [],
      familyIds: [],
      memberId: null,
      canFinance: false,
      platformRole: 'family',
      exp,
    };
  }

  let platformRole: PlatformRole;
  let roleAssumed = false;
  if (typeof crm!.platformRole === 'string' && isPlatformRole(crm!.platformRole) && crm!.platformRole !== 'family') {
    platformRole = crm!.platformRole;
  } else {
    platformRole = platformRoleOf({ role });
    roleAssumed = role === 'staff';
  }

  // Admins see every school by role, so an explicit school list is optional for
  // them; a `staff` login is confined to the schools named in its claim.
  const locationIds = schoolsFrom(crm!.schools);
  const canFinance = role === 'admin' || crm!.finance === true;

  return {
    role,
    email,
    locationIds,
    familyIds: [],
    memberId: null,
    canFinance,
    platformRole,
    ...(roleAssumed ? { roleAssumed } : {}),
    exp,
  };
}

/**
 * Parked test copy only. `verified` must already be the return value of
 * `verifyFirebaseIdToken` (signature, audience, issuer, and expiry checked).
 * The caller passes `allow` only when `CRM_PARKED` is exactly `"1"`.
 *
 * A boolean `email_verified: true` whose email is on that list becomes an
 * admin, with or without a `crm` claim. Anything else returns null so the
 * normal claim mapping still runs. This function does no crypto of its own.
 */
export function parkedAllowlistAdmin(verified: FirebaseClaims, allow: ReadonlySet<string>): Actor | null {
  if (verified.claims.email_verified !== true) return null;
  const email = String(verified.email || '').trim().toLowerCase();
  if (!email || !allow.has(email)) return null;
  return {
    role: 'admin',
    email,
    locationIds: [],
    familyIds: [],
    memberId: null,
    canFinance: true,
    platformRole: 'owner',
    exp: verified.exp,
  };
}
