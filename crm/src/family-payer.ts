/** Who a payment message goes to: the family's payer first, then any other parent. */
import type { Queryable } from './payment-link.ts';

export async function loadPayer(db: Queryable, familyId: string | null): Promise<{ email: string | null; phone: string | null }> {
  if (!familyId) return { email: null, phone: null };
  try {
    const res = await db.query(
      `select g.email, g.phone
         from guardian_families gf
         join guardians g on g.id = gf.guardian_id
        where gf.family_id = $1
        order by case when gf.role = 'payer' then 0 else 1 end, g.email
        limit 1`,
      [familyId],
    );
    const row = res.rows[0];
    return {
      email: row?.email == null ? null : String(row.email),
      phone: row?.phone == null ? null : String(row.phone),
    };
  } catch {
    return { email: null, phone: null };
  }
}

/**
 * Where the receipt of one payment goes: whoever paid online, the family's paying parent, or an
 * adult who has no parent on file. Null for a guest, and when the paying parent has no email.
 */
export async function buyerEmail(db: Queryable, paid: { paymentRef: string; familyId: string | null; memberId: string | null }): Promise<string | null> {
  const online = (await db.query(
    `select o.buyer_email from manual_payments p join event_orders o on o.claim_key = p.claim_key
      where p.payment_ref = $1 and p.entry_type = 'payment' limit 1`, [paid.paymentRef])).rows[0];
  if (online?.buyer_email) return String(online.buyer_email).trim() || null;
  const payer = (await loadPayer(db, paid.familyId)).email?.trim();
  if (payer || !paid.memberId) return payer || null;
  const adult = (await db.query(
    `select m.email from members m where m.id = $1 and not exists (select 1 from guardian_families gf where gf.family_id = m.family_id)`, [paid.memberId])).rows[0];
  return String(adult?.email || '').trim() || null;
}
