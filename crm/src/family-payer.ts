/** Who a payment message goes to: the family's payer first, then any other parent. */
import { isSeparate } from './payer-scope.ts';
import type { Queryable } from './payment-link.ts';

type Contact = { email: string | null; phone: string | null };
const nobody: Contact = { email: null, phone: null };

const contactOf = (row: Record<string, unknown> | undefined): Contact => ({
  email: row?.email == null ? null : String(row.email),
  phone: row?.phone == null ? null : String(row.phone),
});

/**
 * Where two payers share the family, only the one who paid: `payerGuardianId`, else whoever is on
 * the payment with this invoice number. `bill` is a bill that is not split, which goes to the
 * payer staff chose for those. When nobody is named, nobody is written to.
 */
export async function loadPayer(db: Queryable, familyId: string | null, paid: { payerGuardianId?: string | null; invoiceNumber?: string | null; bill?: boolean } = {}): Promise<Contact> {
  if (!familyId) return nobody;
  try {
    if (paid.payerGuardianId || await isSeparate(db, familyId)) {
      return contactOf((await db.query(
        `select g.email, g.phone from guardians g where g.email not like '%@placeholder.invalid' and g.id = coalesce($2::uuid,
           (select p.payer_guardian_id from manual_payments p where p.family_id = $1 and p.invoice_number = $3 and p.payer_guardian_id is not null limit 1),
           case when $4 then (select s.other_bills_guardian_id from payment_splits s where s.family_id = $1 and (s.ends_on is null or s.after_end is null) order by s.start_on desc, s.created_at desc limit 1) end)`,
        [familyId, paid.payerGuardianId ?? null, paid.invoiceNumber ?? null, paid.bill === true],
      )).rows[0]);
    }
    const res = await db.query(
      `select g.email, g.phone
         from guardian_families gf
         join guardians g on g.id = gf.guardian_id
        where gf.family_id = $1
        order by case when gf.role = 'payer' then 0 else 1 end, g.email
        limit 1`,
      [familyId],
    );
    return contactOf(res.rows[0]);
  } catch {
    return nobody;
  }
}
