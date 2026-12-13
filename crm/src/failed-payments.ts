/**
 * Staff failed-payments list.
 *
 * Reads billing_dunning (real rows). Retry now moves the next retry to today
 * and does not call Authorize.net from this module. Mark resolved closes the
 * row. Charging stays on the billing run, behind BILLING_CHARGES_ENABLED.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { assertSwitch } from './staff-access.ts';
import { CrmError } from './errors.ts';
import { chicagoToday } from './dates.ts';
import type { Queryable } from './payment-link.ts';

export type FailedPayment = {
  id: string;
  memberId: string | null;
  memberName: string;
  locationId: string;
  invoiceNumber: string;
  amountCents: number | null;
  reason: string | null;
  attempt: number;
  nextRetryOn: string | null;
  lastNoticeAt: string | null;
  status: string;
  membershipStatus: string;
};

export type FailedPaymentStore = {
  list(): Promise<FailedPayment[]>;
  get(id: string): Promise<FailedPayment | null>;
  scheduleRetry(id: string, on: string): Promise<FailedPayment | null>;
  resolve(id: string, on: string): Promise<FailedPayment | null>;
};

function dateOf(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const text = String(value);
  return /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : null;
}

function stampOf(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  const text = String(value);
  return text || null;
}

export function rowToFailedPayment(row: Record<string, unknown>): FailedPayment {
  const first = String(row.first_name || '').trim();
  const last = String(row.last_name || '').trim();
  const name = `${first} ${last}`.trim();
  return {
    id: String(row.id),
    memberId: row.member_id == null ? null : String(row.member_id),
    memberName: name || 'Member',
    locationId: String(row.location_id),
    invoiceNumber: String(row.invoice_number),
    amountCents: row.amount_cents == null ? null : Number(row.amount_cents),
    reason: row.decline_reason == null ? (row.last_gateway_code == null ? null : String(row.last_gateway_code)) : String(row.decline_reason),
    attempt: Number(row.attempt || 0),
    nextRetryOn: dateOf(row.next_retry_on),
    lastNoticeAt: stampOf(row.last_notice_at),
    status: String(row.status || 'open'),
    membershipStatus: String(row.membership_status || 'active'),
  };
}

const LIST_SQL = `select d.id, d.member_id, d.location_id, d.invoice_number, d.amount_cents,
            d.decline_reason, d.last_gateway_code, d.attempt, d.next_retry_on,
            d.last_notice_at, d.status, d.membership_status,
            m.first_name, m.last_name
       from billing_dunning d
       left join members m on m.id = d.member_id
      where d.status = 'open'
      order by d.next_retry_on asc nulls last, d.updated_at desc`;

export function sqlFailedPaymentStore(client: Queryable): FailedPaymentStore {
  return {
    async list() {
      const res = await client.query(LIST_SQL);
      return res.rows.map(row => rowToFailedPayment(row as Record<string, unknown>));
    },
    async get(id) {
      const res = await client.query(
        `select d.id, d.member_id, d.location_id, d.invoice_number, d.amount_cents,
                d.decline_reason, d.last_gateway_code, d.attempt, d.next_retry_on,
                d.last_notice_at, d.status, d.membership_status,
                m.first_name, m.last_name
           from billing_dunning d
           left join members m on m.id = d.member_id
          where d.id = $1`,
        [id],
      );
      return res.rowCount ? rowToFailedPayment(res.rows[0] as Record<string, unknown>) : null;
    },
    async scheduleRetry(id, on) {
      const res = await client.query(
        `update billing_dunning
            set next_retry_on = $2::date, updated_at = now()
          where id = $1 and status = 'open'
          returning id`,
        [id, on],
      );
      if (!res.rowCount) return null;
      return this.get(id);
    },
    async resolve(id, on) {
      const res = await client.query(
        `update billing_dunning
            set status = 'resolved', resolved_at = $2::date, next_retry_on = null, updated_at = now()
          where id = $1 and status = 'open'
          returning id`,
        [id, on],
      );
      if (!res.rowCount) return null;
      return this.get(id);
    },
  };
}

function visible(actor: Actor, row: FailedPayment): boolean {
  return canSeeLocation(actor, row.locationId);
}

export function isFailedPaymentsPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'billing' || parts[2] !== 'failed-payments') return false;
  if (parts.length === 3) return method === 'GET';
  if (parts.length === 5 && (parts[4] === 'retry' || parts[4] === 'resolve')) return method === 'POST';
  return false;
}

export async function handleFailedPayments(input: {
  method: string;
  parts: string[];
  actor: Actor | null;
  store: FailedPaymentStore;
  today?: string;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertSwitch(input.actor, 'billing');
  const today = input.today || chicagoToday();
  if (input.method === 'GET' && input.parts.length === 3) {
    const rows = (await input.store.list()).filter(row => visible(input.actor!, row));
    return { status: 200, body: { payments: rows, charged: false } };
  }
  const id = input.parts[3] || '';
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new CrmError(400, 'bad_id', 'Unknown failed payment.');
  const current = await input.store.get(id);
  if (!current || !visible(input.actor, current)) throw new CrmError(404, 'not_found', 'Not found.');
  const action = input.parts[4];
  if (action === 'retry') {
    const updated = await input.store.scheduleRetry(id, today);
    return {
      status: 200,
      body: {
        payment: updated,
        charged: false,
        message: 'Retry is set for today. Nothing was charged from this screen.',
      },
    };
  }
  if (action === 'resolve') {
    const updated = await input.store.resolve(id, today);
    return { status: 200, body: { payment: updated, charged: false } };
  }
  throw new CrmError(404, 'not_found', 'Not found.');
}
