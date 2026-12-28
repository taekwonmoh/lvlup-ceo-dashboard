/**
 * The email that says a Pro Shop order from the members app is ready to pick up.
 *
 * Runs after staff moved lines to Ready for pickup and that change is saved. One email for each
 * order in one request, to the parent who paid (the receipt's own rule), from the school's sender.
 * A line the family was already told about is written on the order (ready_told_lines) before
 * anything is sent, so a second press, an undo and redo, and two desks at once send one email.
 * A line that gets ready later gets its own.
 *
 * Nothing is sent, and nothing is written, while email delivery is off or nobody can be written to.
 * Never throws: the status change is already done. Never charges.
 */
import type { EmailSender } from './email-send.ts';
import { buyerEmail, loadPayer } from './family-payer.ts';
import { stopsOwnMessage } from './message-suppressions.ts';
import { dbOutboundLog } from './outbound-log.ts';
import { deliverOutbound, emailChannelEnabled, outboundIdempotencyKey, type OutboundEnv } from './outbound.ts';
import { FRESH, withTx, type SqlPool } from './query.ts';
import { schoolSender } from './school-senders.ts';

/** What the Worker hands over to send mail. The payment follow-up deps fit. */
export type ReadyMail = { env?: OutboundEnv; emailSender?: EmailSender };

export const READY_SUBJECT = 'Your Pro Shop order is ready';

type Piece = { name: string; variant: string; qty: number };

/** "Sparring Gloves · M", and "× 2" after it for more than one. */
export const pieceText = (piece: Piece): string => `${piece.name}${piece.variant ? ` · ${piece.variant}` : ''}${piece.qty > 1 ? ` × ${piece.qty}` : ''}`;

export function readyEmailText(order: { firstName: string; schoolName: string; ready: Piece[]; coming: Piece[] }): string {
  const whose = order.firstName ? `${order.firstName}'s order` : 'Your order';
  const parts = [
    `${whose} is ready at ${order.schoolName}. Ask for it at the front desk.`,
    order.ready.map(pieceText).join('\n'),
  ];
  if (order.coming.length) parts.push(`Still on its way: ${order.coming.map(pieceText).join(', ')}. We will write again.`);
  return parts.join('\n\n');
}

type OrderRow = { location_id: string; member_id: string | null; family_id: string | null; payer_guardian_id: string | null; first_name: string | null; payment_ref: string | null };

/** Where the receipt of this order went: the parent who paid. */
async function whoPaid(pool: SqlPool, order: OrderRow): Promise<string | null> {
  if (order.payment_ref) {
    return buyerEmail(pool, { paymentRef: order.payment_ref, familyId: order.family_id, memberId: order.member_id, payerGuardianId: order.payer_guardian_id });
  }
  return (await loadPayer(pool, order.family_id, { payerGuardianId: order.payer_guardian_id })).email;
}

/**
 * Write down which of these lines the family is told about now. Only lines that are Ready for pickup
 * this moment and were not told before. Empty when there is nothing new to say.
 */
async function takeLines(pool: SqlPool, saleKey: string, lineNos: number[]): Promise<number[]> {
  return withTx(pool, async client => {
    const order = (await client.query(`select ready_told_lines from shop_app_orders where sale_key = $1 for update`, [saleKey])).rows[0];
    if (!order) return [];
    const told = new Set((order.ready_told_lines as number[] || []).map(Number));
    const readyNow = new Set((await client.query(
      `select request_key from pro_shop_desk_lines where request_key = any($1::text[]) and status = 'ready_for_pickup' ${FRESH}`,
      [lineNos.map(lineNo => `sale:${saleKey}:${lineNo}`)],
    )).rows.map(row => Number(String(row.request_key).split(':').pop())));
    const fresh = [...new Set(lineNos)].filter(lineNo => readyNow.has(lineNo) && !told.has(lineNo)).sort((a, b) => a - b);
    if (!fresh.length) return [];
    await client.query(`update shop_app_orders set ready_told_lines = ready_told_lines || $2::int[] where sale_key = $1`, [saleKey, fresh]);
    return fresh;
  });
}

async function tellOne(pool: SqlPool, mail: ReadyMail, saleKey: string, lineNos: number[]): Promise<boolean> {
  const order = (await pool.query(
    `select o.location_id, o.member_id::text as member_id, o.family_id::text as family_id, o.payer_guardian_id::text as payer_guardian_id, m.first_name,
            (select p.payment_ref::text from manual_payments p where p.claim_key = o.sale_key and p.entry_type = 'payment' order by p.line_no limit 1) as payment_ref
       from shop_app_orders o left join members m on m.id = o.member_id
      where o.sale_key = $1 ${FRESH}`,
    [saleKey],
  )).rows[0] as OrderRow | undefined;
  const school = order ? schoolSender(order.location_id) : null;
  if (!order || !school) return false;
  const to = await whoPaid(pool, order);
  if (!to) return false;
  const fresh = await takeLines(pool, saleKey, lineNos);
  if (!fresh.length) return false;
  // Every line of the order with where it stands now, for what is ready and what is still coming.
  const pieces = (await pool.query(
    `select a.line_no, a.item_name, a.variant, a.qty, l.status
       from shop_app_order_lines a
       left join pro_shop_desk_lines l on l.request_key = 'sale:' || a.sale_key || ':' || a.line_no
      where a.sale_key = $1 ${FRESH} order by a.line_no`,
    [saleKey],
  )).rows.map(row => ({ lineNo: Number(row.line_no), status: row.status == null ? '' : String(row.status), name: String(row.item_name), variant: String(row.variant || ''), qty: Number(row.qty) }));
  const text = readyEmailText({
    firstName: String(order.first_name || '').trim(),
    schoolName: school.name,
    ready: pieces.filter(piece => fresh.includes(piece.lineNo)),
    coming: pieces.filter(piece => ['needs_ordering', 'ordered', 'received'].includes(piece.status)),
  });
  const out = await deliverOutbound(mail.env, {
    kind: 'automation',
    channel: 'email',
    locationId: order.location_id,
    to,
    idempotencyKey: outboundIdempotencyKey('shop-ready', saleKey, fresh.join('-')),
    memberId: order.member_id,
    fields: {},
    renderedOverride: { subject: READY_SUBJECT, text, textBody: text },
    sendOnce: true,
  }, {
    emailSender: mail.emailSender,
    log: dbOutboundLog(pool),
    // About the family's own order, so a newsletter unsubscribe does not stop it. A bounced address does.
    checkSuppressed: (channel, address) => stopsOwnMessage(pool, channel, address),
  });
  return out.sent;
}

/**
 * Tell the family of each app order whose lines just became Ready for pickup. `ready` holds the
 * order and the place in it of every such line of one request. `emailed` is how many emails went out.
 */
export async function tellReady(pool: SqlPool, mail: ReadyMail | undefined, ready: Array<{ saleKey: string; lineNo: number }>): Promise<{ emailed: number }> {
  let emailed = 0;
  if (!ready.length || !mail?.emailSender || !emailChannelEnabled(mail.env)) return { emailed };
  const orders = new Map<string, number[]>();
  for (const line of ready) orders.set(line.saleKey, [...(orders.get(line.saleKey) || []), line.lineNo]);
  for (const [saleKey, lineNos] of orders) {
    try {
      if (await tellOne(pool, mail, saleKey, lineNos)) emailed += 1;
    } catch (err) {
      console.error(JSON.stringify({ event: 'shop_ready_email_failed', message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
    }
  }
  return { emailed };
}
