/** Who a payment message goes to: the family's payer first, then any other parent. */
import { isMadeUpEmail } from './email-send.ts';
import { PARTY_EMAIL } from './party-words.ts';
import { isSeparate } from './payer-scope.ts';
import type { Queryable } from './payment-link.ts';
import { walkInFromNote } from './walk-in.ts';

/** An address somebody reads, or null. */
const real = (email: unknown): string | null => (isMadeUpEmail(email) ? null : String(email ?? '').trim() || null);

type Contact = { email: string | null; phone: string | null };
const nobody: Contact = { email: null, phone: null };

const contactOf = (row: Record<string, unknown> | undefined): Contact => ({
  email: real(row?.email),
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
        order by case when gf.role = 'payer' then 0 else 1 end, g.email ilike '%@placeholder.invalid', g.email
        limit 1`,
      [familyId],
    );
    return contactOf(res.rows[0]);
  } catch {
    return nobody;
  }
}

/**
 * The parent who placed an order in the members app, by the address they signed in with. Only an
 * address that is on a parent of this family counts, so mail never goes to somebody outside it.
 */
export async function orderedBy(db: Queryable, familyId: string | null, signedInAs: string | null | undefined): Promise<string | null> {
  const email = String(signedInAs ?? '').trim().toLowerCase();
  if (!familyId || !email.includes('@')) return null;
  const row = (await db.query(
    `select 1 from guardian_families gf join guardians g on g.id = gf.guardian_id
      where gf.family_id = $1 and $2 in (lower(g.email), lower(g.secondary_email)) limit 1`, [familyId, email])).rows[0];
  return row ? real(email) : null;
}

/** The address an app order with no payer on it was placed from. Null for every other payment, and before SQL 272. */
async function appOrderedBy(db: Queryable, paymentRef: string, familyId: string | null): Promise<string | null> {
  const claimKey = (await db.query(`select claim_key from manual_payments where payment_ref = $1 and entry_type = 'payment' and claim_key like 'app:%' limit 1`, [paymentRef])).rows[0]?.claim_key;
  if (!claimKey) return null;
  if ((await db.query(`select to_regclass('public.shop_app_orders') is not null as ready`)).rows[0]?.ready !== true) return null;
  const order = (await db.query(`select created_by, family_id::text as family_id from shop_app_orders where sale_key = $1 and payer_guardian_id is null`, [claimKey])).rows[0];
  return order ? orderedBy(db, familyId ?? (order.family_id == null ? null : String(order.family_id)), order.created_by == null ? null : String(order.created_by)) : null;
}

/**
 * Where the receipt of one payment goes: whoever paid online, the parent who ordered in the members app,
 * the family's paying parent, an adult who has no parent on file, or the email a walk-in gave at the
 * register. Null when there is none.
 */
export async function buyerEmail(db: Queryable, paid: { paymentRef: string; familyId: string | null; memberId: string | null; payerGuardianId?: string | null }): Promise<string | null> {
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
  // One purse and two parents: the one who pressed Pay in the app, not the first parent on file.
  const placed = paid.payerGuardianId ? null : await appOrderedBy(db, paid.paymentRef, paid.familyId).catch(() => null);
  if (placed) return placed;
  const payer = (await loadPayer(db, paid.familyId, { payerGuardianId: paid.payerGuardianId })).email;
  if (payer || !paid.memberId) return payer;
  const adult = (await db.query(
    `select m.email from members m where m.id = $1 and not exists (select 1 from guardian_families gf where gf.family_id = m.family_id)`, [paid.memberId])).rows[0];
  return real(adult?.email);
}
