/**
 * A family orders a custom uniform or belt on its own page and pays for it there.
 *
 *   GET  /v1/family/shop-custom                    the price list, the students who can order now, the family's orders, and its payments being checked
 *   GET  /v1/family/shop-custom/config?school=     public keys for the secure card form
 *   POST /v1/family/shop-custom/quote              { memberId, product, choices } → every line and the total
 *   POST /v1/family/shop-custom/pay                the same, with key, expectedTotalCents, agreed, and a way to pay
 *   GET  /v1/family/shop-custom/orders/:key        what happened to that payment
 *
 * It is a shop sale like one at the register: sales tax, no card fee, the same payment records,
 * the same receipt email, and a line on Orders. The price and the total are worked out here from
 * the price list. The total the family saw is sent back, and a different one is shown again
 * instead of charged. `key` is one press of Pay: the same key never charges twice, and an answer
 * nobody knows is "being checked", never paid and never tried again. While one is being checked,
 * the same thing for the same student is not sold again. Where two parents pay separately, each one
 * uses only their own cards and sees only what they ordered, as in the rest of the shop.
 */
import type { Actor } from './auth.ts';
import { hasOwnMerchantLogin, merchantCredentials } from './authorize.ts';
import { merchantAccountFor } from './billing.ts';
import { chargeStoredProfile, type CollectEnv, type CollectResult } from './billing-collect.ts';
import { DEFAULT_PROCESSING_FEE, type PayMethod } from './billing-rules.ts';
import { findCardPayload } from './card-guard.ts';
import { assertSchoolNotPaused } from './charge-ledger.ts';
import { isLvlupSchool, loadStudents } from './class-access.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { declineReason, type CheckoutDeps } from './event-checkout.ts';
import { loadHouseholdMembers, memberIsLinked, type FamilyMember } from './family-booking.ts';
import { sqlClaimStore, type ClaimStore } from './gateway-claim.ts';
import { assertFamilyRate, guardianFamilies } from './member-payment-methods.ts';
import { schoolName as townOf } from './payment-followup.ts';
import { boughtBy, mayShowBought, payerOf, payersOf, walletOf, type PayerScope } from './payer-scope.ts';
import { methodsFor } from './payment-method-service.ts';
import { recordGatewayPayment, type GatewayPayment } from './payments-ledger.ts';
import { savedMethodLabel } from './pos-method.ts';
import { FRESH, withTx, type Sql, type SqlPool } from './query.ts';
import { emailSaleReceipt, savedReceipt, type ReceiptStatus } from './sale-receipt.ts';
import { customMoney, customOff, customOn, customOptions, NO_RETURNS, priceCustom, readPrices, saveCustom, WAIT, type Detail, type Priced, type Product } from './shop-custom.ts';
import { finishPaidSale } from './shop-sales.ts';
import { loadAcceptPublicConfig, readOpaqueData, type VaultEnv } from './staff-payment-vault.ts';
import { shopTaxCents, shopTaxMilli } from './tax.ts';

export type CustomPayEnv = CollectEnv & VaultEnv;
type Answer = { status: number; body: Record<string, unknown> };

const PAYS_PER_HOUR = 10;
const NOTHING = 'Nothing was charged.';
const refuse = (status: number, code: string, message: string) => new CrmError(status, code, message);
/** Only LVLUP schools sell these. */
const schoolName = (school: string) => `LVLUP ${townOf(school)}`;
const money = (cents: number) => '$' + (cents / 100).toFixed(2);

export function isFamilyCustomPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'family' || parts[2] !== 'shop-custom') return false;
  if (method === 'GET') return parts.length === 3 || (parts.length === 4 && parts[3] === 'config') || (parts.length === 5 && parts[3] === 'orders');
  return method === 'POST' && parts.length === 4 && (parts[3] === 'quote' || parts[3] === 'pay');
}

/** The school takes cards on its own Authorize.net account. */
const takesCards = (env: CustomPayEnv, school: string) =>
  env.BILLING_CHARGES_ENABLED === '1' && hasOwnMerchantLogin(env, merchantAccountFor(school).merchantLocationId);

type Child = { id: string; familyId: string | null; firstName: string; lastName: string; locationId: string };

const mayOrder = (member: FamilyMember) => memberIsLinked(member.status) && isLvlupSchool(member.locationId);

/** The students something can be ordered for now. */
async function children(pool: SqlPool, actor: Actor): Promise<Child[]> {
  return (await loadHouseholdMembers(pool, actor)).filter(mayOrder);
}

/** Students on ADP or Tiger Leaders, whose membership comes with a custom uniform. */
export async function freeUniform(pool: Sql, ids: string[]): Promise<Set<string>> {
  const day = chicagoToday();
  const students = await loadStudents(pool, ids, day, day);
  return new Set([...students.values()].filter(student => student.memberships
    .some(row => !row.ended && (!row.endsOn || row.endsOn >= day) && row.plans.some(plan => plan.group === 'adp' || plan.group === 'tigers'))).map(student => student.id));
}

/** What a family reads about an order on its way. */
const ORDER_WORDS: Record<string, string> = {
  needs_ordering: 'We have your order', ordered: 'Ordered from the maker', received: 'It is here', ready_for_pickup: 'Ready to pick up', picked_up: 'Picked up', canceled: 'Canceled',
};

/** SQL: nobody knows yet if this card claim `c` was charged. */
const UNCLEAR = `(c.status = 'pending' or (c.status = 'declined' and c.staff_reason = 'unconfirmed'))`;
/** SQL: orders whose payment is still being checked. Staff who found no charge take the sale `s` off their list, and that ends it. */
const CHECKING = `shop_custom_orders o join billing_gateway_claims c on c.idempotency_key = o.sale_key and ${UNCLEAR}
       join pro_shop_sale_stock s on s.sale_key = o.sale_key and s.status = 'open'`;

/** SQL: the parent who paid the claim `c`, in a family with two payers. */
const PAYER = `c.detail->>'payerGuardianId'`;

/** Stops a second payment for the same thing for the same student while nobody knows if the first one went through. */
async function assertNotChecking(db: Sql, scope: PayerScope, child: Child, product: Product, saleKey = ''): Promise<void> {
  const found = (await db.query(`select ${PAYER} as payer from ${CHECKING} where o.member_id = $1 and o.product = $2 and o.sale_key <> $3 ${FRESH}`, [child.id, product, saleKey])).rows;
  if (found.length) {
    // The other parent's payment is not told to this one.
    if (!found.some(row => mayShowBought(scope, row.payer))) throw refuse(409, 'ask_front_desk', `A custom ${product} for ${child.firstName} cannot be ordered here right now. Please ask at the front desk. ${NOTHING}`);
    throw refuse(409, 'still_checking', `A payment for a custom ${product} for ${child.firstName} is still being checked. Do not pay again. Nothing new was charged. If you want another one, ask at the front desk.`);
  }
}

async function readPage(pool: SqlPool, actor: Actor): Promise<Answer> {
  if (!await customOn(pool)) return { status: 200, body: { on: false } };
  const household = await loadHouseholdMembers(pool, actor);
  const kids = household.filter(mayOrder);
  // What is paid for stays here, also when the student left, moved to Go Ninja, or is in another family now.
  // A student's own login sees only the orders for them.
  const theirs = [household.map(member => member.id), actor.role === 'guardian' ? actor.familyIds : []];
  const scopes = await payersOf(pool, actor, actor.familyIds);
  const own = (row: Record<string, any>) => {
    const scope = scopes.get(String(row.family_id));
    return !scope || mayShowBought(scope, row.payer == null ? null : String(row.payer));
  };
  const orders = (await pool.query(
    `select o.id::text as id, o.family_id::text as family_id, (select ${PAYER} from billing_gateway_claims c where c.idempotency_key = o.sale_key) as payer, o.member_id::text as member_id, m.first_name, o.item_name, o.variant, o.details, coalesce(l.status, 'needs_ordering') as status,
            to_char(coalesce(l.sold_on, (o.created_at at time zone 'America/Chicago')::date), 'YYYY-MM-DD') as sold_on
       from shop_custom_orders o left join pro_shop_desk_lines l on l.id = o.desk_line_id left join members m on m.id = o.member_id
      where (o.member_id = any($1::uuid[]) or o.family_id = any($2::uuid[]))
        -- One that is paid shows before the daily job puts it on Orders.
        and (l.id is not null or exists (select 1 from billing_gateway_claims c join pro_shop_sale_stock s on s.sale_key = c.idempotency_key
              where c.idempotency_key = o.sale_key and c.status = 'approved' and s.status = 'open'))
        ${FRESH} order by o.created_at desc limit 40`, theirs)).rows.filter(own).slice(0, 10);
  const checking = (await pool.query(
    `select o.id::text as id, o.family_id::text as family_id, ${PAYER} as payer, m.first_name, o.item_name, o.variant, c.amount_cents, to_char(o.created_at at time zone 'America/Chicago', 'YYYY-MM-DD') as made_on
       from ${CHECKING} left join members m on m.id = o.member_id
      where (o.member_id = any($1::uuid[]) or o.family_id = any($2::uuid[])) ${FRESH} order by o.created_at desc limit 40`, theirs)).rows.filter(own).slice(0, 10);
  if (!kids.length && !orders.length && !checking.length) return { status: 200, body: { on: false } };
  const free = await freeUniform(pool, kids.map(kid => kid.id));
  const money = await customMoney(pool, orders.map(row => String(row.id)));
  return {
    status: 200,
    body: {
      on: true, ...(await customOptions(pool)),
      children: kids.map(kid => ({ id: kid.id, firstName: kid.firstName, schoolId: kid.locationId, schoolName: schoolName(kid.locationId), freeUniform: free.has(kid.id) })),
      orders: orders.map(row => ({
        id: String(row.id), memberId: row.member_id == null ? null : String(row.member_id), firstName: String(row.first_name || ''), name: String(row.item_name), variant: String(row.variant),
        // Staff looking at this page as the family may not be allowed to see what they paid.
        details: (row.details as Detail[]).map(line => (actor.viewAs?.hideMoney ? { label: line.label, value: line.value } : line)),
        orderedOn: String(row.sold_on), status: String(row.status), statusText: money.get(String(row.id))?.all ? 'Refunded' : ORDER_WORDS[String(row.status)] || '',
      })),
      checking: checking.map(row => ({
        id: String(row.id), firstName: String(row.first_name || ''), name: String(row.item_name), variant: String(row.variant),
        totalCents: actor.viewAs?.hideMoney ? null : Number(row.amount_cents), orderedOn: String(row.made_on),
      })),
    },
  };
}

async function payConfig(pool: SqlPool, env: CustomPayEnv, actor: Actor, school: string, deps: CheckoutDeps): Promise<Answer> {
  if (!(await children(pool, actor)).some(kid => kid.locationId === school)) throw refuse(404, 'not_found', 'Not found.');
  const config = await customOn(pool) && takesCards(env, school) ? await loadAcceptPublicConfig(pool, env, school, { fetch: deps.fetch }) : null;
  // The card form has to belong to the account the charge goes to.
  const ready = !!config?.clientKeyConfigured && config.apiLoginId === merchantCredentials(env, merchantAccountFor(school).merchantLocationId).apiLoginId;
  return { status: 200, body: { ready, environment: config?.environment ?? null, apiLoginId: ready ? config!.apiLoginId : '', clientKey: ready ? config!.clientKey : '' } };
}

type Total = { details: Detail[]; subtotalCents: number; taxCents: number; taxRateMilli: number; totalCents: number };

async function totalOf(pool: SqlPool, priced: Priced, school: string): Promise<Total> {
  const taxRateMilli = await shopTaxMilli(pool, school, chicagoToday());
  const taxCents = shopTaxCents(priced.priceCents, taxRateMilli);
  return { details: priced.details, subtotalCents: priced.priceCents, taxCents, taxRateMilli, totalCents: priced.priceCents + taxCents };
}

function saleKeyFor(value: unknown): string {
  const key = String(value ?? '').trim();
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(key)) throw refuse(400, 'idempotency_required', `Refresh the page and try again. ${NOTHING}`);
  return `shop:${key}`;
}

type Saved = { familyId: string; payer: string | null; memberId: string | null; product: Product; name: string; variant: string; details: Detail[]; total: Total; methodLabel: string; invoiceNumber: string; on: string; paymentRef: string | null; status: 'paid' | 'checking' | 'declined' };

/** One payment from this page. The card claim says how it ended, so nothing here can call it paid before that does. */
async function readSaved(pool: SqlPool, saleKey: string): Promise<Saved | null> {
  const row = (await pool.query(
    `select o.family_id::text as family_id, ${PAYER} as payer, o.member_id::text as member_id, o.product, o.item_name, o.variant, o.details, o.price_cents, c.amount_cents, c.status, ${UNCLEAR} as unclear, c.invoice_number,
            c.detail->>'methodLabel' as planned, to_char(c.created_at at time zone 'America/Chicago', 'YYYY-MM-DD') as made_on, p.payment_ref::text as payment_ref, p.method_label, p.tax_cents
       from shop_custom_orders o
       join billing_gateway_claims c on c.idempotency_key = o.sale_key
       left join manual_payments p on p.claim_key = o.sale_key and p.entry_type = 'payment'
      where o.sale_key = $1 limit 1`, [saleKey])).rows[0];
  if (!row) return null;
  const subtotalCents = Number(row.price_cents);
  const taxCents = Number(row.amount_cents) - subtotalCents;
  return {
    familyId: String(row.family_id), payer: row.payer == null ? null : String(row.payer), memberId: row.member_id == null ? null : String(row.member_id), product: row.product, name: String(row.item_name), variant: String(row.variant), details: row.details as Detail[],
    total: { details: row.details as Detail[], subtotalCents, taxCents, taxRateMilli: 0, totalCents: Number(row.amount_cents) },
    methodLabel: String(row.method_label || row.planned || ''), invoiceNumber: String(row.invoice_number), on: String(row.made_on),
    paymentRef: row.payment_ref == null ? null : String(row.payment_ref), status: row.status === 'approved' ? 'paid' : row.unclear ? 'checking' : 'declined',
  };
}

/** This login's own payment. With two payers it is only for the parent who paid. */
const isTheirs = async (pool: SqlPool, actor: Actor, saved: Saved): Promise<boolean> =>
  actor.familyIds.includes(saved.familyId) && mayShowBought(await payerOf(pool, actor, saved.familyId), saved.payer);

async function answered(pool: SqlPool, saved: Saved, more: { declined?: string; receipt?: ReceiptStatus } = {}): Promise<Answer> {
  const body: Record<string, unknown> = {
    status: saved.status, charged: saved.status === 'paid', wait: WAIT[saved.product], noReturns: NO_RETURNS,
    order: {
      name: saved.name, variant: saved.variant, details: saved.details, subtotalCents: saved.total.subtotalCents, taxCents: saved.total.taxCents,
      totalCents: saved.total.totalCents, methodLabel: saved.methodLabel, invoiceNumber: saved.invoiceNumber, paidOn: saved.on,
    },
  };
  if (saved.status === 'paid') {
    return { status: 200, body: { ...body, receiptEmail: more.receipt ?? await savedReceipt(pool, saved.paymentRef).catch(() => null) } };
  }
  if (saved.status === 'checking') return { status: 202, body: { ...body, message: 'Your payment is being checked. Do not pay again. The school will find out if it went through.' } };
  return { status: 402, body: { ...body, error: { code: 'charge_declined', message: more.declined || `${saved.methodLabel || 'Your card'} was not charged. Nothing was ordered. Try another card.` } } };
}

type PayWith = { method: PayMethod; label: string | null; brand: string | null; last4: string | null; customerProfileId?: string; paymentProfileId?: string; opaqueData?: { dataDescriptor: string; dataValue: string } };

/** The order, its place on the list of sales to finish, and the card claim are saved together, before the card is charged. */
function orderClaimStore(pool: SqlPool, scope: PayerScope, child: Child, product: Product, save: (client: Sql) => Promise<void>): ClaimStore {
  return {
    ...sqlClaimStore(pool),
    insertPending: row => withTx(pool, async client => {
      await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [`shop-custom:${child.id}:${product}`]);
      const claimed = await sqlClaimStore(client).insertPending(row);
      if (claimed !== 'inserted') return claimed;
      // Asked again here, one at a time, for two phones that press Pay together.
      await assertNotChecking(client, scope, child, product, row.key);
      await save(client);
      return claimed;
    }),
  };
}

async function quoteOrPay(input: { pay: boolean; pool: SqlPool; env: CustomPayEnv; deps: CheckoutDeps; actor: Actor; body: Record<string, unknown> }): Promise<Answer> {
  const { pay, pool, env, deps, actor, body } = input;
  if (findCardPayload({ ...body, choices: null })) throw refuse(400, 'card_not_allowed', 'Card numbers are not accepted here.');
  const saleKey = pay ? saleKeyFor(body.key) : '';
  if (pay) {
    // Asked before anything else: the price may have changed since the first press.
    const earlier = await readSaved(pool, saleKey);
    if (earlier) {
      if (!await isTheirs(pool, actor, earlier) || earlier.memberId !== String(body.memberId ?? '')) throw refuse(409, 'key_in_use', `Refresh the page and start again. ${NOTHING}`);
      return answered(pool, earlier);
    }
  }
  if (!await customOn(pool)) throw customOff();
  const child = (await children(pool, actor)).find(kid => kid.id === String(body.memberId ?? ''));
  if (!child) throw refuse(404, 'not_found', 'Choose who this is for.');
  const school = child.locationId;
  const priced = priceCustom(await readPrices(pool), body.product, body.choices);
  // With two payers, one parent's card is never offered to the other. A card nobody was named for is offered to neither.
  const scope = await payerOf(pool, actor, child.familyId || '');
  const { payerId, closed } = walletOf(scope);
  const saved = async () => (closed ? [] : await methodsFor(pool, { familyId: child.familyId!, schoolId: school, payerId })).filter(method => /^\d+$/.test(method.paymentProfileId));
  await assertNotChecking(pool, scope, child, priced.product, saleKey);
  const total = await totalOf(pool, priced, school);
  const cards = takesCards(env, school) && total.totalCents > 0;

  if (!pay) {
    // A login that is not a parent or guardian still sees the price.
    const mine = await guardianFamilies(pool, actor).catch(err => { if ((err as CrmError).code !== 'guardian_only') throw err; return [] as string[]; });
    const mayPay = !!child.familyId && mine.includes(child.familyId);
    const methods = cards && mayPay ? await saved() : [];
    return {
      status: 200,
      body: {
        quote: total, name: priced.name, variant: priced.variant, wait: WAIT[priced.product], noReturns: NO_RETURNS, schoolId: school, schoolName: schoolName(school),
        payOnline: cards && mayPay,
        message: !mayPay ? 'A parent or guardian on the account can sign in and pay for this.' : cards ? null : `${schoolName(school)} does not take cards online right now. This is the exact price. Show it at the front desk to order.`,
        methods: methods.map(({ id, label, methodType, isDefault, expired }) => ({ id, label, methodType, isDefault, expired })),
        charged: false,
      },
    };
  }

  if (!cards) throw refuse(409, 'cards_off', `Cards are not taken online for ${schoolName(school)} right now. ${NOTHING}`);
  if (!child.familyId || !(await guardianFamilies(pool, actor)).includes(child.familyId)) throw refuse(404, 'not_found', 'Not found.');
  if (body.agreed !== true) throw refuse(400, 'agree_first', `Check the box that says it cannot be returned. ${NOTHING}`);
  if (Number(body.expectedTotalCents) !== total.totalCents || body.expectedTotalCents == null) {
    return { status: 409, body: { error: { code: 'total_changed', message: `The price changed. The total is now ${money(total.totalCents)}. ${NOTHING} Look it over and press Pay again.` }, quote: total } };
  }
  let way: PayWith;
  if (body.methodId) {
    const mine = (await saved()).find(method => method.id === String(body.methodId));
    if (!mine) throw refuse(404, 'method_not_found', `That way to pay is not saved for ${schoolName(school)}. ${NOTHING} Choose another one.`);
    if (mine.expired) throw refuse(409, 'card_expired', `${mine.label} has expired. ${NOTHING} Choose another card.`);
    way = { method: mine.methodType, label: mine.label, brand: mine.brand, last4: mine.last4, customerProfileId: mine.customerProfileId, paymentProfileId: mine.paymentProfileId };
  } else if (body.opaqueData) {
    way = { method: 'card', label: null, brand: null, last4: null, opaqueData: readOpaqueData(body) };
  } else {
    throw refuse(400, 'method_required', `Choose how to pay. ${NOTHING}`);
  }
  await assertFamilyRate(pool, child.familyId, 'pay', PAYS_PER_HOUR);
  const merchant = merchantAccountFor(school).merchantLocationId;
  await assertSchoolNotPaused(pool, merchant);
  return charge({ pool, env, deps, actor, scope, child: { ...child, familyId: child.familyId }, school, merchant, priced, total, way, saleKey });
}

async function charge(input: {
  pool: SqlPool; env: CustomPayEnv; deps: CheckoutDeps; actor: Actor; scope: PayerScope; child: Child & { familyId: string }; school: string; merchant: string; priced: Priced; total: Total; way: PayWith; saleKey: string;
}): Promise<Answer> {
  const { pool, env, deps, actor, scope, child, school, merchant, priced, total, way, saleKey } = input;
  const on = chicagoToday();
  const label = way.label || 'Your card';
  // The register's own names, so Sales, a refund, and the receipt read this like any other sale.
  const line = { category: 'retail', description: `${priced.name} · ${priced.variant}`, amountCents: total.subtotalCents, taxCents: total.taxCents, qty: 1, refId: '' };
  const payment: GatewayPayment = {
    claimKey: saleKey, locationId: school, merchantLocationId: merchant, memberId: child.id, familyId: child.familyId, payerGuardianId: boughtBy(scope), paidOn: on,
    method: way.method, methodLabel: way.label, invoiceNumber: `shop${saleKey.slice(5).replace(/[^A-Za-z0-9]/g, '').slice(-16)}`,
    customerProfileId: way.customerProfileId, paymentProfileId: way.paymentProfileId, brand: way.brand, last4: way.last4,
    source: 'pos', recordedBy: actor.email, note: 'Ordered online by the family', lines: [line],
  };
  const id = crypto.randomUUID();
  line.refId = id;
  const store = orderClaimStore(pool, scope, child, priced.product, async client => {
    await saveCustom(client, { id, priced, locationId: school, memberId: child.id, familyId: child.familyId, saleKey, createdBy: actor.email });
    await client.query(
      `insert into pro_shop_sale_stock (sale_key, location_id, buyer_name, method, lines, actor_email) values ($1, $2, $3, 'card', $4::jsonb, $5)`,
      [saleKey, school, `${child.firstName} ${child.lastName}`.trim().slice(0, 80) || 'Family', JSON.stringify([{ itemId: id, name: priced.name, variant: priced.variant, qty: 1 }]), actor.email]);
  });
  let result: CollectResult;
  try {
    // The family sees the answer, so a decline is final and is never retried later.
    result = await chargeStoredProfile({ ...env, PAYMENT_DUNNING_ENABLED: '0', BILLING_DECLINE_RETRY_DELAY: '' }, {
      idempotencyKey: saleKey, customerProfileId: way.customerProfileId, paymentProfileId: way.paymentProfileId, opaqueData: way.opaqueData,
      listCents: total.totalCents, invoiceNumber: payment.invoiceNumber!, locationId: school, merchantLocationId: merchant, method: way.method,
      // Shop sales have no card fee.
      fee: { ...DEFAULT_PROCESSING_FEE, passThrough: false }, runOn: on, detail: payment,
    }, { store, fetch: deps.fetch });
  } catch (err) {
    // A database problem after the card was sent. The claim says it is being checked.
    const saved = await readSaved(pool, saleKey).catch(() => null);
    if (saved) return answered(pool, saved);
    throw err;
  }
  let receipt: ReceiptStatus | undefined;
  if (result.charged) {
    // Two presses at once share one charge. The order is the one the first of them saved.
    line.refId = String((await pool.query(`select id::text as id from shop_custom_orders where sale_key = $1`, [saleKey])).rows[0]?.id || id);
    const last4 = result.last4 || way.last4;
    const brand = result.brand && way.opaqueData ? result.brand : way.brand;
    const { paymentRef } = await recordGatewayPayment(pool, { ...payment, brand, last4, methodLabel: way.opaqueData ? savedMethodLabel(brand, last4, 'card') : way.label, transactionId: result.transactionId });
    // Onto Orders. If this fails, the daily job does it and staff see it under sales to finish.
    await finishPaidSale(pool, saleKey, actor.email).catch(err => {
      console.error(JSON.stringify({ event: 'custom_order_not_queued', saleKey, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
    });
    receipt = await emailSaleReceipt(pool, deps.followUp, paymentRef, undefined, true);
  } else if (!(result.unconfirmed || result.inFlight || result.staffReason === 'unconfirmed')) {
    await pool.query(`update pro_shop_sale_stock set status = 'dropped', closed_at = now() where sale_key = $1 and status = 'open'`, [saleKey]);
  }
  const saved = await readSaved(pool, saleKey);
  if (!saved) throw refuse(500, 'not_saved', `The order was not saved. ${NOTHING}`);
  return answered(pool, saved, { receipt, declined: `${label} was not charged. ${declineReason(result)} Nothing was ordered. Try another card.` });
}

export async function handleFamilyCustom(input: {
  method: string; parts: string[]; search: URLSearchParams; body: Record<string, unknown>; actor: Actor | null; pool: SqlPool; env: CustomPayEnv; deps?: CheckoutDeps;
}): Promise<Answer> {
  const { method, parts, search, body, actor, pool, env, deps = {} } = input;
  if (!actor) throw refuse(401, 'unauthorized', 'Sign in required.');
  if (actor.role !== 'guardian' && actor.role !== 'member') throw refuse(403, 'forbidden', 'This page is for families. At the desk, use the register.');
  if (method === 'GET' && parts.length === 3) return readPage(pool, actor);
  if (method === 'GET' && parts[3] === 'config') return payConfig(pool, env, actor, search.get('school') || '', deps);
  if (method === 'GET') {
    const saved = await readSaved(pool, saleKeyFor(parts[4]));
    if (!saved || !await isTheirs(pool, actor, saved)) throw refuse(404, 'not_found', 'No such payment.');
    return answered(pool, saved);
  }
  return quoteOrPay({ pay: parts[3] === 'pay', pool, env, deps, actor, body });
}
