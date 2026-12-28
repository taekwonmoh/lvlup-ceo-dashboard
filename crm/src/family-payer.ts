/** Who a payment message goes to: the family's payer first, then any other parent. */
import { isMadeUpEmail } from './email-send.ts';
import { PARTY_EMAIL } from './party-words.ts';
import type { Queryable } from './payment-link.ts';
import { walkInFromNote } from './walk-in.ts';

/** An address somebody reads, or null. */
const real = (email: unknown): string | null => (isMadeUpEmail(email) ? null : String(email ?? '').trim() || null);

export async function loadPayer(db: Queryable, familyId: string | null): Promise<{ email: string | null; phone: string | null }> {
  if (!familyId) return { email: null, phone: null };
  try {
    const res = await db.query(
      `select g.email, g.phone
         from guardian_families gf
         join guardians g on g.id = gf.guardian_id
        where gf.family_id = $1
        order by case when gf.role = 'payer' then 0 else 1 end, g.email ilike '%@placeholder.invalid', g.email
        limit 1`,
      [familyId],
    );
    const row = res.rows[0];
    return {
      email: real(row?.email),
      phone: row?.phone == null ? null : String(row.phone),
    };
  } catch {
    return { email: null, phone: null };
  }
}

/**
 * Where the receipt of one payment goes: whoever paid online, the family's paying parent, an adult who
 * has no parent on file, or the email a walk-in gave at the register. Null when there is none.
 */
export async function buyerEmail(db: Queryable, paid: { paymentRef: string; familyId: string | null; memberId: string | null }): Promise<string | null> {
  const online = (await db.query(
    `select coalesce(o.buyer_email, party.buyer_email, camp.buyer_email) as buyer_email, camp.id is not null as camp from manual_payments p
       left join event_orders o on o.claim_key = p.claim_key left join party_orders party on party.claim_key = p.claim_key left join gn_orders camp on camp.claim_key = p.claim_key
      where p.payment_ref = $1 and p.entry_type = 'payment' limit 1`, [paid.paymentRef])).rows[0];
  // The desk types our own address for a caller who has none. A receipt there reaches nobody of the family.
  if (online?.camp && String(online.buyer_email).trim().toLowerCase() === PARTY_EMAIL) return null;
  if (online?.buyer_email) return real(online.buyer_email);
  if (!paid.familyId && !paid.memberId) {
    const note = (await db.query(`select note from manual_payments where payment_ref = $1 and entry_type = 'payment' order by line_no limit 1`, [paid.paymentRef])).rows[0]?.note;
    return real(walkInFromNote(note)?.email);
  }
  const payer = (await loadPayer(db, paid.familyId)).email;
  if (payer || !paid.memberId) return payer;
  const adult = (await db.query(
    `select m.email from members m where m.id = $1 and not exists (select 1 from guardian_families gf where gf.family_id = m.family_id)`, [paid.memberId])).rows[0];
  return real(adult?.email);
}
