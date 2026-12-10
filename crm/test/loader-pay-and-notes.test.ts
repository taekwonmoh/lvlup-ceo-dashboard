/**
 * Loader fixes from the test-copy dry run.
 * Synthetic ids only. No names, phones, or contact addresses.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { noteStableRef, parseMemberNotesCsv, parsePaymentHistoryCsv, parseBookingsCsv, parseProShopCsv } from '../src/gymdesk-export.ts';
import { importBillingSchedules, parseStagingImport, payMethodFromExport, type Db } from '../src/import-job.ts';
import { importGymdeskArchive } from '../src/mig-capture.ts';

const root = dirname(fileURLToPath(import.meta.url));

test('a billing export sets manual pay and card or bank on the membership', async () => {
  const updates: unknown[][] = [];
  const db: Db = {
    async query(sql: string, params: unknown[] = []) {
      const q = sql.toLowerCase();
      if (q.includes('set_actor') || q.includes('insert into import_runs')) return { rows: [], rowCount: 0 };
      if (q.includes('from memberships')) {
        const id = String(params[0]);
        if (id === '90008301') return { rows: [{ id: '00000000-0000-4000-8000-000000000301', location_id: 'waunakee', billing_cadence: 'monthly', next_bill_on: '2027-01-01', discount_bps: 0, paid_through_on: null, plan_amount_cents: 10000, plan_name: 'Standard' }], rowCount: 1 };
        if (id === '90008302') return { rows: [{ id: '00000000-0000-4000-8000-000000000302', location_id: 'verona', billing_cadence: 'monthly', next_bill_on: '2027-01-01', discount_bps: 0, paid_through_on: null, plan_amount_cents: 10000, plan_name: 'Standard' }], rowCount: 1 };
        if (id === '90008303') return { rows: [{ id: '00000000-0000-4000-8000-000000000303', location_id: 'eastmad', billing_cadence: 'monthly', next_bill_on: '2027-01-01', discount_bps: 0, paid_through_on: null, plan_amount_cents: 10000, plan_name: 'Standard' }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      }
      if (q.includes('from imported_billing_schedules')) return { rows: [], rowCount: 0 };
      if (q.includes('update memberships') && q.includes('set manual_payment')) {
        updates.push(params);
        return { rows: [], rowCount: 1 };
      }
      if (q.includes('insert into imported_billing_schedules')) return { rows: [], rowCount: 1 };
      if (q.includes('update memberships') && q.includes('autopay_method')) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 0 };
    },
  };
  const csv = [
    'member_id,plan,amount,frequency,next_bill_on,payment_method_type,status,location',
    '90008301,Standard,100.00,monthly,2027-01-01,Manual,active,Waunakee',
    '90008302,Standard,100.00,monthly,2027-01-01,Payment Card,active,Verona',
    '90008303,Standard,100.00,monthly,2027-01-01,Bank Account,active,East Madison',
  ].join('\n');
  const loaded = await importBillingSchedules(db, { schedules: (await import('../src/gymdesk-export.ts')).parseBillingSchedulesCsv(csv).rows });
  assert.equal(loaded.inserted, 3);
  assert.deepEqual(updates.map(row => [row[1], row[2]]), [
    [true, null],
    [false, 'card'],
    [false, 'bank'],
  ]);
  assert.equal(payMethodFromExport('ACH-manual').manual, true);
  assert.equal(payMethodFromExport('').known, false);
});

test('the recurring export, not the roster, is what the full load would draft', () => {
  const csv = [
    'member_id,first_name,last_name,status,location,plan,amount,billing_frequency,next_payment_date,payment_method_type',
    '90008311,A,One,active,Waunakee,Standard,100.00,monthly,2027-01-01,Manual',
    '90008312,B,Two,active,Verona,Standard,100.00,monthly,2027-01-01,Payment Card',
  ].join('\n');
  const parsed = parseStagingImport(csv);
  assert.equal(parsed.members.find(row => row.memberId === '90008311')?.manualPayment, true);
  assert.equal(parsed.members.find(row => row.memberId === '90008311')?.autopayMethod, null);
  assert.equal(parsed.members.find(row => row.memberId === '90008312')?.autopayMethod, 'card');
  assert.equal(parsed.members.find(row => row.memberId === '90008312')?.manualPayment, false);
});

test('a note ref ignores the load date and a second load does not insert a copy', async () => {
  const body = 'Asked about the belt test.';
  assert.equal(noteStableRef('90008321', body), noteStableRef('90008321', body));
  const first = parseMemberNotesCsv([
    'member_id,date,body,author,location',
    '90008321,2026-12-09,' + body + ',Staff Sample,Waunakee',
  ].join('\n'));
  const later = parseMemberNotesCsv([
    'member_id,date,body,author,location',
    '90008321,2026-12-10,' + body + ',Staff Sample,Waunakee',
  ].join('\n'));
  assert.equal(first.rows[0].ref, later.rows[0].ref);
  assert.equal(first.rows[0].ref.includes('2026-12-09'), false);
  assert.equal(first.rows[0].ref.endsWith(':2'), false);

  const stored = new Map<string, { ref: string; body: string; notedOn: string }>();
  let inserts = 0;
  const db: Db = {
    async query(sql: string, params: unknown[] = []) {
      const q = sql.toLowerCase();
      if (q.includes('set_actor') || q.includes('from members') || q.includes('insert into message_suppressions') || q.includes('insert into import_runs')) {
        return { rows: [], rowCount: 0 };
      }
      if (q.includes('from imported_member_notes where gymdesk_ref')) {
        const hit = [...stored.values()].find(row => row.ref === params[0]);
        return hit ? { rows: [{ gymdesk_ref: hit.ref, location_id: 'waunakee', gymdesk_member_id: '90008321', member_id: '', noted_on: hit.notedOn, body: hit.body, author_label: 'Staff Sample' }], rowCount: 1 } : { rows: [], rowCount: 0 };
      }
      if (q.includes('from imported_member_notes') && q.includes('body =')) {
        const hit = [...stored.values()].find(row => row.body === params[2] && !/^note:[^:]+:[0-9a-f]{16}(:[0-9]+)?$/.test(row.ref));
        return hit ? { rows: [{ gymdesk_ref: hit.ref, location_id: 'waunakee', gymdesk_member_id: '90008321', member_id: '', noted_on: hit.notedOn, body: hit.body, author_label: 'Staff Sample' }], rowCount: 1 } : { rows: [], rowCount: 0 };
      }
      if (q.includes('insert into imported_member_notes')) {
        inserts += 1;
        stored.set(String(params[3]), { ref: String(params[3]), body: String(params[5]), notedOn: String(params[4]) });
        return { rows: [], rowCount: 1 };
      }
      if (q.includes('update imported_member_notes')) {
        const prev = stored.get(String(params[0]));
        if (prev) {
          stored.delete(String(params[0]));
          stored.set(String(params[1]), { ref: String(params[1]), body: String(params[6]), notedOn: String(params[5]) });
        }
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  const member = {
    memberId: '90008321',
    locationId: 'waunakee',
    status: 'active' as const,
    firstName: 'One',
    lastName: 'Sample',
    email: '',
    plan: '',
    joined: '2026-01-01',
  };
  const note = (date: string) => parseMemberNotesCsv([
    'member_id,date,body,author,location',
    `90008321,${date},${body},Staff Sample,Waunakee`,
  ].join('\n')).rows;
  const once = await importGymdeskArchive(db, { members: [member], notes: note('2026-12-09') });
  assert.equal(once.inserted, 1);
  const again = await importGymdeskArchive(db, { members: [member], notes: note('2026-12-10') });
  assert.equal(again.inserted, 0);
  assert.equal(inserts, 1);
  assert.equal(stored.size, 1);

  stored.clear();
  stored.set('note:90008321:2026-12-09:asked:2', { ref: 'note:90008321:2026-12-09:asked:2', body, notedOn: '2026-12-09' });
  const adopted = await importGymdeskArchive(db, { members: [member], notes: note('2026-12-10') });
  assert.equal(adopted.inserted, 0);
  assert.equal(inserts, 1);
  assert.equal([...stored.keys()].some(ref => ref.startsWith('note:90008321:') && !ref.includes('2026-12-09')), true);
});

test('other imported archive keys do not include the load date', () => {
  const pay = parsePaymentHistoryCsv([
    'member_id,date,amount,kind,method,reference,location',
    '90008331,2026-11-01,100.00,membership,Payment Card,inv-1,Waunakee',
  ].join('\n'));
  const booked = parseBookingsCsv([
    'member_id,date,class,kind,status,location',
    '90008331,2026-11-02,Beginner,member,booked,Waunakee',
  ].join('\n'));
  const shop = parseProShopCsv([
    'member_id,date,item,sku,qty,amount,status,location',
    '90008331,2026-11-03,Belt,belt,1,20.00,paid,Waunakee',
  ].join('\n'));
  assert.equal(pay.rows[0].ref.includes('2026-12'), false);
  assert.equal(booked.rows[0].ref.includes('2026-12'), false);
  assert.equal(shop.rows[0].ref.includes('2026-12'), false);
  const again = parseProShopCsv([
    'member_id,date,item,sku,qty,amount,status,location',
    '90008331,2026-11-03,Belt,belt,1,20.00,paid,Waunakee',
  ].join('\n'));
  assert.equal(shop.rows[0].ref, again.rows[0].ref);
});

test('migration 128 collapses duplicate notes and does not add a client policy', async () => {
  const sql = await readFile(join(root, '../migrations/128_loader_note_identity.sql'), 'utf8');
  assert.match(sql, /delete from imported_member_notes/);
  assert.match(sql, /keep.body = extra.body/);
  assert.equal(/create policy/i.test(sql), false);
  assert.equal(/create table/i.test(sql), false);
});
