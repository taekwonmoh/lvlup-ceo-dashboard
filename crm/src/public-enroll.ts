/**
 * Public enrollment reads for the join pages.
 *
 * The join page (preview/join.html) lists a school's membership options so a post-trial
 * prospect can pick one and enroll. This exposes the SAME plan catalog the signed-in
 * conversion flow reads (conversion-enroll.listPlans), with no auth, scoped to one school.
 *
 *   GET /v1/public/enroll/plans?school=waunakee → { plans, terms, paymentMethods, ... }
 *
 * Read-only: it reflects whatever plans the admin has activated in the catalog — it does NOT
 * define or hardcode prices. Nothing here charges or writes. (The gated public enroll WRITE
 * — vaulting a card + creating a member — is a separate module.)
 */
import { CrmError } from './errors.ts';
import type { SqlPool } from './query.ts';
import { isLocationId } from './automations.ts';
import { listPlans } from './conversion-enroll.ts';

export function isPublicEnrollPlansPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts[0] === 'v1' && parts[1] === 'public' && parts[2] === 'enroll' && parts[3] === 'plans' && parts.length === 4;
}

export async function handlePublicEnrollPlans(input: {
  search: URLSearchParams;
  pool: SqlPool;
}): Promise<{ status: number; body: unknown }> {
  const school = String(input.search.get('school') || input.search.get('locationId') || input.search.get('location') || '').trim();
  if (!isLocationId(school)) throw new CrmError(400, 'bad_location', 'Please choose a school.');
  // Reuse the signed-in conversion catalog read, scoped to this one school. It already
  // returns only active plans + the term and payment-method options; charged:false below.
  const result = await listPlans(input.pool, { locationId: school });
  const body = (result.body && typeof result.body === 'object') ? result.body as Record<string, unknown> : {};
  return { status: result.status, body: { ...body, school, charged: false as const } };
}
