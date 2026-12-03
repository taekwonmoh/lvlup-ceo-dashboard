/**
 * January 1 2027 amount preview. Sample cents only. No roster import and no price write.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  handleJan1Amounts,
  previewJan1Amounts,
  JAN1_EFFECTIVE_ON,
} from '../src/jan1-amounts.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

const MEMBER = '00000000-0000-4000-8000-0000000000a1';
const OTHER = '00000000-0000-4000-8000-0000000000a2';

type Row = {
  id: string;
  location_id: string;
  plan_amount_cents: number;
  gymdesk_draft_cents: number | null;
  approved_amount_cents: number | null;
  approved_by: string | null;
  note: string | null;
};

function finance(): Actor {
  return {
    role: 'admin',
    email: 'finance@example.test',
    locationIds: ['waunakee'],
    familyIds: [],
    memberId: null,
    canFinance: true,
    exp: 9999999999,
  };
}

function makeDb() {
  const rows = new Map<string, Row>();
  const seenSql: string[] = [];
  const empty = { rows: [] as Record<string, unknown>[], rowCount: 0 };
  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    if (/update\s+(memberships|plans)\b/i.test(sql)) {
      throw new Error('price write is not allowed: ' + sql);
    }
    const q = sql.toLowerCase().replace(/\s+/g, ' ').trim();
    if (q.startsWith('insert into membership_jan1_amounts')) {
      const [membershipId, locationId, amount, draft, note, approver] = params as [string, string, number, number | null, string | null, string];
      const row = rows.get(membershipId);
      if (!row || row.location_id !== locationId) return empty;
      row.approved_amount_cents = amount;
      row.gymdesk_draft_cents = draft;
      row.note = note;
      row.approved_by = approver;
      return { rows: [], rowCount: 1 };
    }
    if (q.includes('where m.location_id')) {
      const locationId = String(params[0]);
      const found = [...rows.values()].filter(row => row.location_id === locationId);
      return {
        rows: found.map(row => ({
          membership_id: row.id,
          location_id: row.location_id,
          plan_amount_cents: row.plan_amount_cents,
          approved_amount_cents: row.approved_amount_cents,
          gymdesk_draft_cents: row.gymdesk_draft_cents,
          approved_by: row.approved_by,
        })),
        rowCount: found.length,
      };
    }
    if (q.includes('where m.id')) {
      const row = rows.get(String(params[0]));
      if (!row) return empty;
      return {
        rows: [{
          id: row.id,
          location_id: row.location_id,
          plan_amount_cents: row.plan_amount_cents,
          gymdesk_draft_cents: row.gymdesk_draft_cents,
          approved_by: row.approved_by,
        }],
        rowCount: 1,
      };
    }
    throw new Error('unexpected sql: ' + sql);
  };
  return {
    pool: { query } as unknown as SqlPool,
    rows,
    seenSql,
    add(row: Row) { rows.set(row.id, row); },
  };
}

test('preview shows the GymDesk draft as before and the approved amount as after', () => {
  const preview = previewJan1Amounts([
    {
      membershipId: MEMBER,
      locationId: 'waunakee',
      currentAmountCents: 6000,
      gymdeskDraftCents: 5500,
      approvedAmountCents: 6200,
      approver: 'finance@example.test',
    },
    {
      membershipId: OTHER,
      locationId: 'verona',
      currentAmountCents: 5000,
      gymdeskDraftCents: null,
      approvedAmountCents: null,
    },
  ]);
  assert.equal(preview.effectiveOn, JAN1_EFFECTIVE_ON);
  assert.equal(preview.effectiveOn, '2027-01-01');
  assert.equal(preview.appliedToMembership, false);
  assert.equal(preview.differCount, 1);
  assert.equal(preview.missingApprovedCount, 1);
  const first = preview.lines[0];
  assert.equal(first.beforeSource, 'gymdesk_draft');
  assert.equal(first.beforeCents, 5500);
  assert.equal(first.afterCents, 6200);
  assert.equal(first.currentAmountCents, 6000);
  assert.equal(first.differs, true);
  assert.equal(first.appliedToMembership, false);
  const second = preview.lines[1];
  assert.equal(second.beforeSource, 'current_amount');
  assert.equal(second.beforeCents, 5000);
  assert.equal(second.afterCents, null);
  assert.equal(second.differs, false);
});

test('an approved amount that matches the draft is not flagged as a difference', () => {
  const preview = previewJan1Amounts([{
    membershipId: MEMBER,
    locationId: 'waunakee',
    currentAmountCents: 6000,
    gymdeskDraftCents: 6200,
    approvedAmountCents: 6200,
  }]);
  assert.equal(preview.lines[0].beforeCents, 6200);
  assert.equal(preview.lines[0].afterCents, 6200);
  assert.equal(preview.lines[0].differs, false);
  assert.equal(preview.differCount, 0);
});

test('a caller-supplied preview writes nothing', async () => {
  const res = await handleJan1Amounts({
    method: 'POST',
    parts: ['v1', 'billing', 'jan1-amounts', 'preview'],
    search: new URLSearchParams(),
    actor: finance(),
    body: {
      lines: [{
        membershipId: MEMBER,
        locationId: 'waunakee',
        currentAmountCents: 6000,
        gymdeskDraftCents: 5500,
        approvedAmountCents: 6200,
      }],
    },
    pool: { query: async () => { throw new Error('preview must not query'); } } as unknown as SqlPool,
  });
  const body = res.body as { lines: { beforeCents: number; afterCents: number }[]; appliedToMembership: boolean };
  assert.equal(body.lines[0].beforeCents, 5500);
  assert.equal(body.lines[0].afterCents, 6200);
  assert.equal(body.appliedToMembership, false);
});

test('saving an approved amount previews before and after and does not change the plan amount', async () => {
  const db = makeDb();
  db.add({
    id: MEMBER,
    location_id: 'waunakee',
    plan_amount_cents: 6000,
    gymdesk_draft_cents: null,
    approved_amount_cents: null,
    approved_by: null,
    note: null,
  });
  const before = await handleJan1Amounts({
    method: 'GET',
    parts: ['v1', 'billing', 'jan1-amounts'],
    search: new URLSearchParams({ locationId: 'waunakee' }),
    actor: finance(),
    body: {},
    pool: db.pool,
  });
  const beforeBody = before.body as { missingApprovedCount: number; lines: { afterCents: number | null; currentAmountCents: number }[] };
  assert.equal(beforeBody.missingApprovedCount, 1);
  assert.equal(beforeBody.lines[0].afterCents, null);
  assert.equal(beforeBody.lines[0].currentAmountCents, 6000);

  const saved = await handleJan1Amounts({
    method: 'POST',
    parts: ['v1', 'billing', 'jan1-amounts'],
    search: new URLSearchParams(),
    actor: finance(),
    body: { membershipId: MEMBER, locationId: 'waunakee', amountCents: 6200, gymdeskDraftCents: 5500, note: 'approved sample rate' },
    pool: db.pool,
  });
  const body = saved.body as {
    lines: { beforeCents: number; beforeSource: string; afterCents: number | null; currentAmountCents: number; differs: boolean; approver: string | null }[];
    pricesChanged: false;
    appliedToMembership: false;
  };
  assert.equal(body.lines[0].beforeSource, 'gymdesk_draft');
  assert.equal(body.lines[0].beforeCents, 5500);
  assert.equal(body.lines[0].afterCents, 6200);
  assert.equal(body.lines[0].currentAmountCents, 6000);
  assert.equal(body.lines[0].differs, true);
  assert.equal(body.lines[0].approver, 'finance@example.test');
  assert.equal(body.pricesChanged, false);
  assert.equal(body.appliedToMembership, false);
  assert.equal(db.rows.get(MEMBER)!.plan_amount_cents, 6000);
  assert.equal(db.seenSql.some(sql => /update\s+(memberships|plans)\b/i.test(sql)), false);
  assert.equal(db.seenSql.some(sql => sql.toLowerCase().includes('insert into membership_jan1_amounts')), true);

  const again = await handleJan1Amounts({
    method: 'POST',
    parts: ['v1', 'billing', 'jan1-amounts'],
    search: new URLSearchParams(),
    actor: finance(),
    body: { membershipId: MEMBER, locationId: 'waunakee', amountCents: 6300 },
    pool: db.pool,
  });
  const againBody = again.body as { lines: { beforeCents: number; afterCents: number; gymdeskDraftCents: number }[] };
  assert.equal(againBody.lines[0].gymdeskDraftCents, 5500);
  assert.equal(againBody.lines[0].beforeCents, 5500);
  assert.equal(againBody.lines[0].afterCents, 6300);
  assert.equal(db.rows.get(MEMBER)!.plan_amount_cents, 6000);

  const listed = await handleJan1Amounts({
    method: 'GET',
    parts: ['v1', 'billing', 'jan1-amounts'],
    search: new URLSearchParams({ locationId: 'waunakee' }),
    actor: finance(),
    body: {},
    pool: db.pool,
  });
  const listedBody = listed.body as { lines: { afterCents: number; currentAmountCents: number; beforeCents: number }[]; missingApprovedCount: number };
  assert.equal(listedBody.missingApprovedCount, 0);
  assert.equal(listedBody.lines[0].currentAmountCents, 6000);
  assert.equal(listedBody.lines[0].beforeCents, 5500);
  assert.equal(listedBody.lines[0].afterCents, 6300);
});

test('a save for the wrong school, a card number, and a tel link are refused', async () => {
  const db = makeDb();
  db.add({
    id: MEMBER,
    location_id: 'verona',
    plan_amount_cents: 5000,
    gymdesk_draft_cents: null,
    approved_amount_cents: null,
    approved_by: null,
    note: null,
  });
  await assert.rejects(
    handleJan1Amounts({
      method: 'POST',
      parts: ['v1', 'billing', 'jan1-amounts'],
      search: new URLSearchParams(),
      actor: finance(),
      body: { membershipId: MEMBER, locationId: 'waunakee', amountCents: 6200 },
      pool: db.pool,
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'unknown_membership',
  );
  await assert.rejects(
    handleJan1Amounts({
      method: 'POST',
      parts: ['v1', 'billing', 'jan1-amounts'],
      search: new URLSearchParams(),
      actor: finance(),
      body: { membershipId: MEMBER, locationId: 'verona', amountCents: 6200, cardNumber: 'nope' },
      pool: db.pool,
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'card_not_allowed',
  );
  await assert.rejects(
    handleJan1Amounts({
      method: 'POST',
      parts: ['v1', 'billing', 'jan1-amounts'],
      search: new URLSearchParams(),
      actor: finance(),
      body: { membershipId: MEMBER, locationId: 'verona', amountCents: 6200, note: 'see tel: link' },
      pool: db.pool,
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'bad_note',
  );
  assert.equal(db.rows.get(MEMBER)!.approved_amount_cents, null);
  assert.equal(db.rows.get(MEMBER)!.plan_amount_cents, 5000);
});

test('the jan 1 migration fixes the date and does not update a price', () => {
  const sql = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations', '055_jan1_amounts.sql'), 'utf8');
  assert.match(sql, /effective_on = date '2027-01-01'/);
  assert.match(sql, /unique \(membership_id, effective_on\)/);
  assert.equal(/update\s+(memberships|plans)\b/i.test(sql), false);
  assert.equal(/tel:/i.test(sql.replace(/note !~\* 'tel:'/g, '')), false);
});
