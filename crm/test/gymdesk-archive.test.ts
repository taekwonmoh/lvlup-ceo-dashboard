/**
 * GymDesk archive capture: parsers and the record-only loader for the exports
 * the earlier mig-* importers do not write. Former and inactive members are
 * included. The loader does not create memberships, charge, delete, or cancel.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseStagingImport } from '../src/import-job.ts';
import {
  parseBookingsCsv,
  parseCheckinsCsv,
  parseLeadsCsv,
  parseMemberNotesCsv,
  parseOptOutsCsv,
  parsePaymentHistoryCsv,
  parseProShopCsv,
  parseWaiverDocumentsCsv,
} from '../src/gymdesk-export.ts';
import { importGymdeskArchive, planGymdeskArchive, type Db } from '../src/mig-capture.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = (name: string) => readFileSync(join(root, 'fixtures', name), 'utf8');

const ARCHIVE_FILES = [
  'gymdesk-payments.csv',
  'gymdesk-bookings.csv',
  'gymdesk-leads-export.csv',
  'gymdesk-notes.csv',
  'gymdesk-pro-shop.csv',
  'gymdesk-waiver-documents.csv',
  'gymdesk-opt-outs.csv',
];

function bundle() {
  const members = parseStagingImport(fixture('gymdesk-members.csv')).members;
  const payments = parsePaymentHistoryCsv(fixture('gymdesk-payments.csv'));
  const bookings = parseBookingsCsv(fixture('gymdesk-bookings.csv'));
  const leads = parseLeadsCsv(fixture('gymdesk-leads-export.csv'));
  const notes = parseMemberNotesCsv(fixture('gymdesk-notes.csv'));
  const proShop = parseProShopCsv(fixture('gymdesk-pro-shop.csv'));
  const waivers = parseWaiverDocumentsCsv(fixture('gymdesk-waiver-documents.csv'));
  const optOuts = parseOptOutsCsv(fixture('gymdesk-opt-outs.csv'));
  const checkins = parseCheckinsCsv(fixture('gymdesk-checkins.csv'));
  return { members, payments, bookings, leads, notes, proShop, waivers, optOuts, checkins };
}

test('sample archive fixtures use example.test names and no links or card numbers', () => {
  const names = readdirSync(join(root, 'fixtures')).filter(name => ARCHIVE_FILES.includes(name));
  assert.deepEqual(names.sort(), [...ARCHIVE_FILES].sort());
  for (const name of ARCHIVE_FILES) {
    const text = fixture(name);
    assert.equal(/tel:/i.test(text), false, name);
    assert.equal(/sms:/i.test(text), false, name);
    assert.equal(/leadership/i.test(text), false, name);
    assert.equal(/\b\d{13,19}\b/.test(text), false, name);
    const emails = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || [];
    for (const email of emails) assert.match(email, /@example\.test$/i, name);
  }
});

test('parsers keep former members and reject unsafe rows', () => {
  const payments = parsePaymentHistoryCsv(fixture('gymdesk-payments.csv'));
  assert.equal(payments.rejected.length, 0);
  assert.equal(payments.rows.length, 3);
  const drew = payments.rows.find(row => row.memberId === '10000004');
  assert.ok(drew);
  assert.equal(drew?.locationId, 'eastmad');
  assert.equal(drew?.amountCents, 19900);
  assert.equal(drew?.methodLabel, 'Payment Card');

  const card = parsePaymentHistoryCsv(
    'member_id,date,amount,method,location\n10000001,2026-11-02,10.00,4111111111111111,Waunakee\n',
  );
  assert.equal(card.rows.length, 0);
  assert.equal(card.rejected[0].reason, 'card_like');

  const leads = parseLeadsCsv(fixture('gymdesk-leads-export.csv'));
  assert.equal(leads.rejected.length, 0);
  assert.equal(leads.rows.find(row => row.leadId === 'LD-501')?.status, 'trial');
  assert.equal(leads.rows.find(row => row.leadId === 'LD-501')?.trialOn, '2026-11-20');
  assert.equal(leads.rows.find(row => row.leadId === 'LD-503')?.locationId, 'goninjaV');

  const bookings = parseBookingsCsv(fixture('gymdesk-bookings.csv'));
  assert.equal(bookings.rows.filter(row => row.memberId === '10000004').length, 1);
  assert.equal(bookings.rows.find(row => row.leadId === 'LD-501')?.kind, 'trial');

  const notes = parseMemberNotesCsv('member_id,date,body,location\n10000001,2026-11-03,Call tel:555,Waunakee\n');
  assert.equal(notes.rejected[0].reason, 'unsafe_text');

  const shop = parseProShopCsv(
    'date,item,qty,amount,location\n2026-11-01,Leadership tier program,1,10.00,Waunakee\n',
  );
  assert.equal(shop.rows.length, 0);

  const waiver = parseWaiverDocumentsCsv(
    'member_id,signed_on,template,minor,location\n10000001,2024-03-02,membership_waiver,yes,Waunakee\n',
  );
  assert.equal(waiver.rejected[0].reason, 'missing_document');
  const stored = parseWaiverDocumentsCsv(fixture('gymdesk-waiver-documents.csv'));
  assert.equal(stored.rejected.length, 0);
  assert.equal(stored.rows[0].retentionClass, 'minor_21_year');
  assert.equal(/pdf/i.test(stored.rows[0].documentRef), false);

  const optOuts = parseOptOutsCsv(fixture('gymdesk-opt-outs.csv'));
  assert.equal(optOuts.rejected.length, 0);
  assert.equal(optOuts.rows.filter(row => row.memberId === '10000004').length, 1);
  const link = parseOptOutsCsv('channel,address,location\nemail,tel:555@example.test,Waunakee\n');
  assert.equal(link.rejected[0].reason, 'unsafe_text');
});

test('the plan records inactive members and does not copy active members into the former table', () => {
  const data = bundle();
  const plan = planGymdeskArchive({
    members: data.members,
    payments: data.payments.rows,
    bookings: data.bookings.rows,
    leads: data.leads.rows,
    notes: data.notes.rows,
    proShop: data.proShop.rows,
    waivers: data.waivers.rows,
    optOuts: data.optOuts.rows,
    checkins: data.checkins.rows,
  });
  assert.deepEqual(plan.formerMembers.map(row => row.memberId), ['10000004']);
  assert.equal(plan.formerMembers[0].status, 'inactive');
  assert.equal(plan.formerMembers[0].locationId, 'eastmad');
  assert.equal(plan.payments.some(row => row.memberId === '10000004'), true);
  assert.equal(plan.notes.some(row => row.memberId === '10000004'), true);
  assert.equal(plan.waiverDocuments.some(row => row.memberId === '10000004'), true);
  assert.equal(plan.emailOptOuts.some(row => row.memberId === '10000004' && row.address === 'drew.sample@example.test'), true);
  assert.equal(plan.smsOptOuts[0].reason, 'sms_stop');
  assert.equal(plan.leads.length, 3);
  assert.equal(plan.bookings.length, 3);
  assert.equal(plan.proShop.length, 3);
  assert.equal(plan.formerCheckins.length, 0);
});

type Store = Map<string, Record<string, unknown>>;

function makeDb(): { db: Db; sql: string[]; suppressions: string[] } {
  const tables = new Map<string, Store>();
  const sql: string[] = [];
  const suppressions: string[] = [];
  const bucket = (name: string) => {
    let store = tables.get(name);
    if (!store) {
      store = new Map();
      tables.set(name, store);
    }
    return store;
  };
  const db: Db = {
    async query(text: string, params: unknown[] = []) {
      const q = text.replace(/\s+/g, ' ').trim();
      sql.push(q);
      if (q.startsWith('select crm_private.set_actor')) return { rows: [], rowCount: 0 };
      if (q.includes('insert into import_runs')) return { rows: [], rowCount: 0 };
      if (q.includes('from members where')) return { rows: [], rowCount: 0 };
      if (q.includes('insert into message_suppressions')) {
        suppressions.push(String(params[1]));
        return { rows: [], rowCount: 1 };
      }
      const table = q.match(/(?:from|into|update) ([a-z_]+)/i)?.[1] || '';
      const store = bucket(table);
      if (q.startsWith('select')) {
        const key = params.map(value => String(value ?? '')).join('|');
        const row = store.get(key);
        return row ? { rows: [row], rowCount: 1 } : { rows: [], rowCount: 0 };
      }
      if (q.startsWith('insert into imported_former_members')) {
        store.set(`${params[0]}|${params[1]}`, {
          status: params[2], first_name: params[3], last_name: params[4], email: params[5],
          plan_name: params[6], joined_on: params[7] ?? '',
        });
        return { rows: [], rowCount: 1 };
      }
      if (q.startsWith('update imported_former_members')) {
        store.set(`${params[0]}|${params[1]}`, {
          status: params[2], first_name: params[3], last_name: params[4], email: params[5],
          plan_name: params[6], joined_on: params[7] ?? '',
        });
        return { rows: [], rowCount: 1 };
      }
      if (q.startsWith('insert into imported_leads')) {
        store.set(`${params[0]}|${params[1]}`, {
          guardian_name: params[2], email: params[3], child_name: params[4], child_age: params[5],
          source: params[6], status: params[7], trial_on: params[8] ?? '',
        });
        return { rows: [], rowCount: 1 };
      }
      if (q.startsWith('update imported_leads')) {
        store.set(`${params[0]}|${params[1]}`, {
          guardian_name: params[2], email: params[3], child_name: params[4], child_age: params[5],
          source: params[6], status: params[7], trial_on: params[8] ?? '',
        });
        return { rows: [], rowCount: 1 };
      }
      const refIndex = table === 'imported_bookings' ? 4 : table === 'imported_message_suppressions' ? 0 : 3;
      if (q.startsWith('insert into imported_')) {
        store.set(String(params[refIndex]), rowFromInsert(table, params));
        return { rows: [], rowCount: 1 };
      }
      if (q.startsWith('update imported_')) {
        store.set(String(params[0]), rowFromUpdate(table, params));
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  return { db, sql, suppressions };
}

function rowFromInsert(table: string, params: unknown[]): Record<string, unknown> {
  if (table === 'imported_payments') {
    return {
      location_id: params[0], gymdesk_member_id: params[1], member_id: params[2] ?? '',
      paid_on: params[4], amount_cents: String(params[5]), status: params[6], kind: params[7], method_label: params[8],
    };
  }
  if (table === 'imported_bookings') {
    return {
      location_id: params[0], gymdesk_member_id: params[1] ?? '', gymdesk_lead_id: params[2] ?? '',
      member_id: params[3] ?? '', booked_on: params[5], class_name: params[6], kind: params[7], status: params[8],
    };
  }
  if (table === 'imported_member_notes') {
    return {
      location_id: params[0], gymdesk_member_id: params[1], member_id: params[2] ?? '',
      noted_on: params[4], body: params[5], author_label: params[6],
    };
  }
  if (table === 'imported_pro_shop_sales') {
    return {
      location_id: params[0], gymdesk_member_id: params[1] ?? '', member_id: params[2] ?? '',
      sold_on: params[4], sku: params[5], item_name: params[6], qty: String(params[7]),
      amount_cents: String(params[8]), status: params[9],
    };
  }
  if (table === 'imported_waiver_documents') {
    return {
      location_id: params[0], gymdesk_member_id: params[1], member_id: params[2] ?? '',
      signed_on: params[4], template_code: params[5], document_ref: params[6],
      minor: params[7] ? 'true' : 'false', signer_role: params[8], retention_class: params[9],
    };
  }
  if (table === 'imported_message_suppressions') {
    return {
      channel: params[1], address: params[2], reason: params[3],
      location_id: params[4] ?? '', gymdesk_member_id: params[5] ?? '',
    };
  }
  if (table === 'imported_former_checkins') {
    return {
      location_id: params[0], gymdesk_member_id: params[1], member_id: params[2] ?? '',
      checkin_on: params[4], class_name: params[5], program: params[6], instructor: params[7],
    };
  }
  if (table === 'imported_former_rank_history') {
    return {
      location_id: params[0], gymdesk_member_id: params[1], member_id: params[2] ?? '',
      raw_rank: params[4], program: params[5], awarded_on: params[6] ?? '', event_type: params[7], instructor: params[8],
    };
  }
  return {};
}

function rowFromUpdate(table: string, params: unknown[]): Record<string, unknown> {
  if (table === 'imported_payments') {
    return {
      location_id: params[1], gymdesk_member_id: params[2], member_id: params[3] ?? '',
      paid_on: params[4], amount_cents: String(params[5]), status: params[6], kind: params[7], method_label: params[8],
    };
  }
  if (table === 'imported_bookings') {
    return {
      location_id: params[1], gymdesk_member_id: params[2] ?? '', gymdesk_lead_id: params[3] ?? '',
      member_id: params[4] ?? '', booked_on: params[5], class_name: params[6], kind: params[7], status: params[8],
    };
  }
  if (table === 'imported_member_notes') {
    return {
      location_id: params[1], gymdesk_member_id: params[2], member_id: params[3] ?? '',
      noted_on: params[4], body: params[5], author_label: params[6],
    };
  }
  if (table === 'imported_pro_shop_sales') {
    return {
      location_id: params[1], gymdesk_member_id: params[2] ?? '', member_id: params[3] ?? '',
      sold_on: params[4], sku: params[5], item_name: params[6], qty: String(params[7]),
      amount_cents: String(params[8]), status: params[9],
    };
  }
  if (table === 'imported_waiver_documents') {
    return {
      location_id: params[1], gymdesk_member_id: params[2], member_id: params[3] ?? '',
      signed_on: params[4], template_code: params[5], document_ref: params[6],
      minor: params[7] ? 'true' : 'false', signer_role: params[8], retention_class: params[9],
    };
  }
  if (table === 'imported_message_suppressions') {
    return {
      channel: params[1], address: params[2], reason: params[3],
      location_id: params[4] ?? '', gymdesk_member_id: params[5] ?? '',
    };
  }
  if (table === 'imported_former_checkins') {
    return {
      location_id: params[1], gymdesk_member_id: params[2], member_id: params[3] ?? '',
      checkin_on: params[4], class_name: params[5], program: params[6], instructor: params[7],
    };
  }
  if (table === 'imported_former_rank_history') {
    return {
      location_id: params[1], gymdesk_member_id: params[2], member_id: params[3] ?? '',
      raw_rank: params[4], program: params[5], awarded_on: params[6] ?? '', event_type: params[7], instructor: params[8],
    };
  }
  return {};
}

test('the loader writes archive rows for inactive members and does not charge, delete, or cancel', async () => {
  const data = bundle();
  const { parseCheckinsCsv, parseRankHistoryCsv } = await import('../src/gymdesk-export.ts');
  const extraCheckin = parseCheckinsCsv(
    'member_id,date,class,location\n10000004,2026-08-02,Beginner 6pm,East Madison\n',
  );
  const extraRank = parseRankHistoryCsv(
    'member_id,rank,awarded_on,program,type\n10000004,Green,2023-11-01,songahm,promotion\n',
  );
  const input = {
    members: data.members,
    payments: data.payments.rows,
    bookings: data.bookings.rows,
    leads: data.leads.rows,
    notes: data.notes.rows,
    proShop: data.proShop.rows,
    waivers: data.waivers.rows,
    optOuts: data.optOuts.rows,
    checkins: [...data.checkins.rows, ...extraCheckin.rows],
    ranks: extraRank.rows,
  };
  const { db, sql, suppressions } = makeDb();
  const first = await importGymdeskArchive(db, input);
  assert.equal(first.charges, false);
  assert.equal(first.deletes, false);
  assert.equal(first.cancels, false);
  assert.equal(first.formerMembers, 1);
  assert.equal(first.payments, 3);
  assert.equal(first.emailOptOuts, 2);
  assert.equal(first.smsOptOuts, 1);
  assert.equal(first.formerCheckins, 1);
  assert.equal(first.formerRanks, 1);
  assert.ok(first.inserted > 0);
  assert.deepEqual(suppressions.sort(), ['+15555550100', 'avery.sample@example.test', 'drew.sample@example.test']);

  const joined = sql.join('\n').toLowerCase();
  assert.equal(/\bdelete\b/.test(joined), false);
  assert.equal(joined.includes('insert into memberships'), false);
  assert.equal(joined.includes('insert into charges'), false);
  assert.equal(joined.includes('insert into invoices'), false);
  assert.ok(joined.includes('insert into imported_payments'));
  assert.ok(joined.includes('insert into imported_former_members'));
  assert.ok(joined.includes('insert into message_suppressions'));

  const second = await importGymdeskArchive(db, input);
  assert.equal(second.inserted, 0);
  assert.equal(second.updated, 0);
  assert.ok(second.unchanged >= first.inserted);
});
