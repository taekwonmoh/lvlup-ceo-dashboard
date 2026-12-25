/**
 * Whose tuition each line of a register sale is.
 *
 * One sale can pay for brothers and sisters. The total alone cannot say who is paid: two children
 * with $100 off a $200 price owe exactly one full price. So a tuition line can name a membership,
 * and the billing run and the profile count that line for it and for nobody else.
 */
import { CrmError } from './errors.ts';
import type { Queryable } from './payment-link.ts';
import { TUITION_KINDS } from './payments-ledger.ts';
import { isUuid } from './query.ts';

export type NamedLine = { category: string; kind: string; qty: number; membershipId: string | null };

/** The membership a line names, as it was sent. */
export function lineMembership(raw: unknown): string | null {
  const id = String(raw ?? '').trim();
  if (!id) return null;
  if (!isUuid(id)) throw new CrmError(400, 'bad_membership', 'That membership was not found. Open the profile and take the payment again.');
  return id.toLowerCase();
}

/** Every membership named on the sale is billed at this school and is the buyer's own family's. */
export async function assertTuitionLines(db: Queryable, input: { lines: NamedLine[]; familyId: string | null; locationId: string }, nothing: string): Promise<void> {
  const named = input.lines.filter(line => line.membershipId);
  if (!named.length) return;
  const ids = [...new Set(named.map(line => line.membershipId!))];
  const fits = named.every(line => TUITION_KINDS.includes(line.category) && line.kind === 'misc' && line.qty === 1);
  const found = fits && input.familyId ? (await db.query(
    `select ms.id from memberships ms where ms.id = any($1::uuid[]) and ms.family_id = $2 and ms.location_id = $3 and ms.status::text not in ('cancelled', 'superseded')`,
    [ids, input.familyId, input.locationId],
  )).rows.length : 0;
  if (found !== ids.length) throw new CrmError(409, 'membership_changed', `One of these memberships is not this family's at this school any more. ${nothing} Open the profile and take the payment again.`);
}
