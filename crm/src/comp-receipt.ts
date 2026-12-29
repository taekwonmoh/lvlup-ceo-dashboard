/**
 * The email for a free Pro Shop order: what the family is getting, what it would have cost, and
 * that nothing was charged.
 *
 * It is sent only when crm_feature_flags.shop_free_email is on, receipt emails are sending, and a
 * rule used on the sale says "email the family". The two free ADP rules never do, and their items
 * are left out of an email another rule sends: the welcome email covers them. It goes to the address a sale receipt for that
 * student would go to, from the school's own sender. One email per sale number, however often it is
 * asked for, unless staff press "email again", which carries its own key.
 *
 * Nothing here charges, prices, or changes a sale. It never throws.
 */
import { buyerEmail } from './family-payer.ts';
import { featureOn } from './feature-flags.ts';
import { stopsOwnMessage } from './message-suppressions.ts';
import { deliverOutbound } from './outbound.ts';
import { dbOutboundLog } from './outbound-log.ts';
import { brandForLocation, fullSchoolName, receiptEmailsSending, type FollowUpDeps } from './payment-followup.ts';
import type { SqlPool } from './query.ts';
import { discountsOn } from './shop-discount-store.ts';
import { dollars } from './shop-discounts.ts';

export type FreeOrderEmail = 'sent' | 'off' | 'no_address' | 'failed';

/** A payment that does not exist. buyerEmail then looks only at the family and the student. */
const NO_PAYMENT = '00000000-0000-0000-0000-000000000000';
const SEND_KEY = /^[A-Za-z0-9_-]{4,40}$/;

export type FreeOrderLine = { itemName: string; variant: string; qty: number; listCents: number; ruleName: string };

/** The words of the email. The school's own brand, so a Go Ninja family never reads LVLUP. */
export function freeOrderWords(locationId: string, lines: FreeOrderLine[]): { subject: string; text: string } {
  const brand = brandForLocation(locationId) === 'goninja' ? 'Go Ninja' : 'LVLUP Martial Arts';
  const school = fullSchoolName(locationId);
  const clean = (text: string) => String(text || '').replace(/\s+/g, ' ').trim();
  const items = lines.flatMap(line => [
    `${clean(line.itemName)}${line.variant ? ` · ${clean(line.variant)}` : ''}${line.qty > 1 ? ` x ${line.qty}` : ''}: $0.00`,
    `- Retail price ${dollars(line.listCents)}. ${clean(line.ruleName)}.`,
  ]);
  const text = [
    'Hi,', '',
    `Here is your order from ${school}. Nothing was charged.`, '',
    ...items, '',
    'Total: $0.00', '',
    `Pick it up at the front desk at ${school}.`,
    'If an item has to be ordered, we will tell you when it is in.', '',
    'Questions? Reply to this email. We are happy to help.',
  ].join('\n');
  return { subject: `Your order from ${brand}. Nothing was charged.`, text };
}

/**
 * Email the family about these free sales, as one email. The sale numbers are for one family at one
 * school: the first one says which.
 *
 *   sent         it went out now, or it already went out for this sale number
 *   off          the switch is off, emails are not sending, or no rule on the sale says to email
 *   no_address   the family has no address on file, or theirs bounced
 *   failed       the mail service did not take it. Staff can press "email again".
 *
 * `again` is the key of one more send that staff asked for.
 */
export async function sendFreeOrderEmail(pool: SqlPool, followUp: FollowUpDeps | undefined, saleKeys: string[], opts: { again?: string } = {}): Promise<FreeOrderEmail> {
  const keys = [...new Set(saleKeys.map(String))].filter(Boolean).sort();
  try {
    if (!keys.length || !followUp || !receiptEmailsSending(followUp)) return 'off';
    if (!await discountsOn(pool) || !await featureOn(pool, 'shop_free_email')) return 'off';
    const sales = (await pool.query(
      `select sale_key, location_id, member_id::text as member_id, family_id::text as family_id from shop_discount_sales
        where sale_key = any($1::text[]) and status = 'done' and total_cents = 0 order by sale_key`, [keys])).rows;
    if (!sales.length) return 'off';
    const first = sales[0];
    const mine = sales.filter(sale => sale.location_id === first.location_id && String(sale.family_id || '') === String(first.family_id || '')).map(sale => String(sale.sale_key));
    const free = (await pool.query(
      `select u.item_name, u.variant, u.qty, u.list_cents, u.rule_name, (coalesce(r.email_family, false) and r.system_key is null) as email_family,
              r.system_key is not null as welcome
         from shop_discount_uses u left join shop_discount_rules r on r.id = u.rule_id
        where u.sale_key = any($1::text[]) and u.status = 'applied' and u.paid_cents = 0 order by u.sale_key, u.stock_line`, [mine])).rows;
    if (!free.some(use => use.email_family === true)) return 'off';
    // The welcome email covers the two free ADP items, so they are never named here, also when another
    // free item of the same sale does email the family.
    const uses = free.filter(use => use.welcome !== true);
    const saved = async (status: FreeOrderEmail) => {
      await pool.query(`update shop_discount_sales set email_status = $2 where sale_key = any($1::text[])`, [mine, status]);
      return status;
    };
    const to = await buyerEmail(pool, { paymentRef: NO_PAYMENT, familyId: first.family_id || null, memberId: first.member_id || null });
    if (!to) return await saved('no_address');
    const locationId = String(first.location_id);
    const words = freeOrderWords(locationId, uses.map(use => ({
      itemName: String(use.item_name), variant: String(use.variant || ''), qty: Number(use.qty), listCents: Number(use.list_cents), ruleName: String(use.rule_name),
    })));
    const again = opts.again && SEND_KEY.test(opts.again) ? `:${opts.again}` : '';
    const out = await deliverOutbound(followUp.env, {
      kind: 'broadcast', channel: 'email', locationId, to, idempotencyKey: `free-order:${mine[0]}${again}`, memberId: first.member_id || null,
      fields: { schoolName: fullSchoolName(locationId) }, renderedOverride: { subject: words.subject, text: words.text, textBody: words.text }, sendOnce: true,
    }, {
      emailSender: followUp.emailSender, log: dbOutboundLog(pool),
      // About the family's own order, so an unsubscribe from marketing does not stop it. A bounced address does.
      checkSuppressed: (channel, address) => stopsOwnMessage(pool, channel, address),
    });
    if (out.status === 'sent' || (out.status === 'duplicate' && out.reason === 'sent')) return await saved('sent');
    if (out.status === 'disabled' || out.status === 'dropped') return 'off';
    if (out.status === 'suppressed') return await saved('no_address');
    return await saved('failed');
  } catch (err) {
    console.error(JSON.stringify({ event: 'free_order_email_failed', saleKey: keys[0] || null, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
    return 'failed';
  }
}
