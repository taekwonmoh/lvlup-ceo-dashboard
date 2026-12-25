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
