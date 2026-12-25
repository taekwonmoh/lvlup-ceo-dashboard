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
 * The one who paid, when anybody knows: `payerGuardianId`, else whoever is on the payment with this
 * invoice number. That is also so after a split has ended, because each card stays its owner's.
 * While two payers share the family nobody else is written to. `bill` is a bill that is not
 * split, which goes to the payer staff chose for those.
 */
export async function loadPayer(db: Queryable, familyId: string | null, paid: { payerGuardianId?: string | null; invoiceNumber?: string | null; bill?: boolean } = {}): Promise<Contact> {
  if (!familyId) return nobody;
  try {
    const whoPaid = paid.payerGuardianId || (paid.invoiceNumber ? (await db.query(
      `select payer_guardian_id::text as id from manual_payments where family_id = $1 and invoice_number = $2 and payer_guardian_id is not null limit 1`, [familyId, paid.invoiceNumber])).rows[0]?.id : null);
    if (whoPaid || await isSeparate(db, familyId)) {
      return contactOf((await db.query(
        `select g.email, g.phone from guardians g where g.email not like '%@placeholder.invalid' and g.id = coalesce($2::uuid,
           case when $3 then (select s.other_bills_guardian_id from payment_splits s where s.family_id = $1 and (s.ends_on is null or s.after_end is null) order by s.start_on desc, s.created_at desc limit 1) end)`,
        [familyId, whoPaid || null, paid.bill === true],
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
