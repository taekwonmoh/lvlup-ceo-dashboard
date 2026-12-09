import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePaymentHistoryCsv, parseRankHistoryCsv } from '../src/gymdesk-export.ts';
import { planRankHistory, resolveImportedRank, unmappedRankLabels } from '../src/import-job.ts';
import { parseRankLabelMap } from '../src/gymdesk-rank-map.ts';
import { planGymdeskArchive } from '../src/mig-capture.ts';
import { summaryLines } from '../src/gymdesk-load-summary.ts';

const PAYMENTS = [
  'Scheduled,Charge Date,Member ID,Name,Description,Invoice #,Status,Type,Amount,Tax,Processing Fee,Total,Refunded,Billed to,Transaction ID,Payment Class,Sign-up Channel',
  '2/1/2026,2/1/2026,9000001,Test Student,Alpha plan,1001,Paid,Payment Card,"$1,200.00",0,34.80,1234.80,0,Test Payer,txn-sample-1,Recurring,Front desk',
  '2/1/2026,2/2/2026,9000001,Test Student,Alpha plan,1001,Refunded,Payment Card,1200.00,0,0,1200.00,1200.00,Test Payer,txn-sample-1,Recurring,Front desk',
  '3/1/2026,3/1/2026,9000001,Test Student,Alpha plan,1002,Declined,Bank Account,80.00,0,0,80.00,0,Test Payer,txn-sample-2,Recurring,Website',
  '4/1/2026,,9000001,Test Student,Future,1003,Scheduled,Payment Card,80.00,0,0,80.00,0,Test Payer,,Recurring,Website',
].join('\n') + '\n';

test('a payments export keeps declines and refunds and keys on transaction id', () => {
  const parsed = parsePaymentHistoryCsv(PAYMENTS);
  assert.equal(parsed.rejected.length, 0);
  assert.equal(parsed.rows.length, 4);
  const paid = parsed.rows[0];
  const refund = parsed.rows[1];
  assert.equal(paid.ref, refund.ref);
  assert.equal(paid.ref, 'pay:txn:school:txn-sample-1');
  assert.equal(paid.status, 'paid');
  assert.equal(refund.status, 'refunded');
  assert.equal(refund.refundedCents, 120000);
  assert.equal(paid.taxCents, 0);
  assert.equal(paid.feeCents, 3480);
  assert.equal(paid.totalCents, 123480);
  assert.equal(paid.invoiceRef, '1001');
  assert.equal(paid.description, 'Alpha plan');
  assert.equal(paid.billedTo, 'Test Payer');
  assert.equal(paid.signupChannel, 'Front desk');
  assert.equal(paid.paymentClass, 'Recurring');
  assert.equal(paid.scheduledOn, '2026-02-01');
  assert.equal(paid.paidOn, '2026-02-01');
  const declined = parsed.rows[2];
  assert.equal(declined.status, 'declined');
  assert.equal(declined.countsAsHistory, true);
  assert.equal(declined.methodLabel, 'Bank Account');
  assert.equal(parsed.rows[3].status, 'scheduled');
  assert.equal(parsed.rows[3].countsAsHistory, false);
  assert.match(parsed.rows[3].ref, /^pay:school:/);

  const plan = planGymdeskArchive({
    members: [{
      memberId: '9000001',
      locationId: 'waunakee',
      status: 'active',
      firstName: 'Test',
      lastName: 'Student',
      email: 'test.student@example.test',
      plan: 'Alpha',
      joined: '2024-01-02',
    }],
    payments: parsed.rows.map(row => ({ ...row, locationId: 'waunakee' })),
  });
  assert.equal(plan.payments.length, 3);
  const kept = plan.payments.find(row => row.gatewayTxnRef === 'txn-sample-1');
  assert.equal(kept?.status, 'refunded');
  assert.equal(plan.payments.some(row => row.status === 'declined'), true);
  assert.equal(plan.payments.some(row => row.status === 'scheduled'), true);
  assert.equal(plan.skipped.filter(row => row.reason === 'dedup_duplicate_invoice').length, 1);
});

test('a rank map resolves a non-canonical label and reports the rest', () => {
  const parsedMap = parseRankLabelMap([
    'raw_label,program,canonical_rank_id',
    'Sample Camo Stripe,songahm,songahm.camo_decided',
    'Sample Mystery Belt,,not-a-rank',
  ].join('\n') + '\n');
  assert.equal(parsedMap.failures[0].reason, 'unknown_canonical');
  const map = parseRankLabelMap([
    'raw_label,program,canonical_rank_id',
    'Sample Camo Stripe,songahm,songahm.camo_decided',
  ].join('\n') + '\n').map;
  const rows = parseRankHistoryCsv([
    'Member ID,Rank,Awarded On,Program,Location',
    '9000001,Sample Camo Stripe,3/1/2025,Songahm,Waunakee',
    '9000001,Sample Unmapped Belt,6/1/2025,Songahm,Waunakee',
    '9000001,Yellow,1/1/2024,Songahm,Waunakee',
  ].join('\n') + '\n').rows;
  assert.equal(resolveImportedRank('Songahm', 'Sample Camo Stripe', map).rank?.canonicalId, 'songahm.camo_decided');
  assert.equal(resolveImportedRank('songahm', 'Yellow').rank?.canonicalId, 'songahm.yellow');
  const planned = planRankHistory(rows, map);
  assert.equal(planned.find(row => row.rawRank === 'Sample Camo Stripe')?.resolved, true);
  assert.equal(planned.find(row => row.rawRank === 'Sample Unmapped Belt')?.resolved, false);
  assert.equal(planned.find(row => row.rawRank === 'Yellow')?.resolved, true);
  const gaps = unmappedRankLabels(rows, map);
  assert.deepEqual(gaps.map(row => row.label), ['Sample Unmapped Belt']);
  assert.equal(gaps[0].count, 1);
  assert.equal(gaps[0].school, 'waunakee');
  const lines = summaryLines([{
    school: 'waunakee',
    entity: 'ranks',
    read: 3,
    import: 3,
    skip: 0,
    reasons: {},
  }]);
  assert.deepEqual(lines, ['summary waunakee ranks read=3 import=3 skip=0']);
  assert.equal(JSON.stringify(gaps).includes('9000001'), false);
});
