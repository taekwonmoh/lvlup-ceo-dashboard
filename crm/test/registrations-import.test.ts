import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CrmError } from '../src/errors.ts';
import type { PaymentHistoryRow } from '../src/gymdesk-export.ts';
import type { SqlPool } from '../src/query.ts';
import { assignPartyHost, adultOnKidsPlan, movementEnrollments, movementPlanPrice, movementRosterEnrollments, movementStatusIncluded, parseMovementAcademyFee, parseTermWindow } from '../src/goninja-cutover.ts';
import {
  MONEY_TABLES,
  applyRegistrationsImport,
  assertImportProject,
  assertStatementsSafe,
  assignSessionPayments,
  classifySessionName,
  commitDiff,
  diffAgainstExisting,
  emptySnapshot,
  formatReport,
  loadContext,
  loadSnapshot,
  matchPartyPackage,
  parseBookingPaymentDescription,
  parseImportArgs,
  parseMovementRosterCsv,
  parsePricingSettings,
  parseRosterCsv,
  parseScheduleCsv,
  planRegistrations,
  privatePlan,
  publicReport,
  readBookingsCsv,
  readExportDir,
  runImport,
  statementsFor,
  type ImportContext,
  type RegistrationPlan,
  type SchoolExport,
} from '../src/registrations-import.ts';

const root = dirname(fileURLToPath(import.meta.url));
const fixture = join(root, 'fixtures/registrations-cutover');
const realShape = join(root, 'fixtures/registrations-real-shape');
const MEMBER = '00000000-0000-4000-8000-0000000000a1';
const SIB_A = '00000000-0000-4000-8000-0000000000a2';
const SIB_B = '00000000-0000-4000-8000-0000000000a3';
const REFUND = '00000000-0000-4000-8000-0000000000a4';
const PASS = '00000000-0000-4000-8000-0000000000a5';
const NOFAM = '00000000-0000-4000-8000-0000000000a6';
const FAM_M = '00000000-0000-4000-8000-0000000000c1';
const FAM_S = '00000000-0000-4000-8000-0000000000c2';
const FAM_R = '00000000-0000-4000-8000-0000000000c3';
const FAM_P = '00000000-0000-4000-8000-0000000000c4';
const PAY_CUP = '00000000-0000-4000-8000-0000000000b1';
const PAY_SIBS = '00000000-0000-4000-8000-0000000000b2';
const PAY_REFUND = '00000000-0000-4000-8000-0000000000b3';
const PAY_NONE = '00000000-0000-4000-8000-0000000000b4';

const SECRET = [
  'person-member', 'person-sib-a', 'person-sib-b', 'person-lead', 'person-visitor',
  'person-missing', 'person-nofamily', 'person-refund', 'person-pass',
  'Casey Sample', 'Riley Sample', 'Kid Sample',
  'casey.sample@example.test', 'riley.sample@example.test',
  MEMBER, SIB_A, FAM_M, PAY_CUP,
];

function paymentId(row: PaymentHistoryRow): string {
  if (row.amountCents === 4000) return PAY_CUP;
  if (row.amountCents === 8001) return PAY_SIBS;
  if (row.amountCents === 4500) return PAY_REFUND;
  return PAY_NONE;
}

async function fixturePlan(): Promise<{ plan: RegistrationPlan; context: ImportContext }> {
  const bundle = await readExportDir(fixture, '');
  const school = bundle.schools[0];
  const context: ImportContext = {
    members: [
      { personId: 'person-member', crmId: MEMBER, familyId: FAM_M, locationId: 'waunakee' },
      { personId: 'person-sib-a', crmId: SIB_A, familyId: FAM_S, locationId: 'waunakee' },
      { personId: 'person-sib-b', crmId: SIB_B, familyId: FAM_S, locationId: 'waunakee' },
      { personId: 'person-refund', crmId: REFUND, familyId: FAM_R, locationId: 'waunakee' },
      { personId: 'person-pass', crmId: PASS, familyId: FAM_P, locationId: 'waunakee' },
      { personId: 'person-nofamily', crmId: NOFAM, familyId: null, locationId: 'waunakee' },
    ],
    leads: [],
    payments: school.payments.map(row => ({ id: paymentId(row), gymdeskRef: row.ref, amountCents: row.amountCents })),
  };
  const plan = planRegistrations({
    batch: 'regs_2026-12-22',
    schools: bundle.schools,
    overrides: bundle.overrides,
    testPasses: bundle.testPasses,
    context,
  });
  return { plan, context };
}

test('session names follow the cutover rules and an override wins', () => {
  assert.equal(classifySessionName('Birthday Party').kind, 'party');
  assert.equal(classifySessionName('Birthday Party Available for Booking').kind, 'party');
  assert.equal(classifySessionName('Sample Host Party').kind, 'class');
  assert.equal(classifySessionName('GoNinja Parent\u2019s Night Out: PJ Movie Party!').eventType, 'parents_night_out');
  assert.equal(classifySessionName('Drop and Shop: Holiday Party!').kind, 'event');
  assert.equal(classifySessionName('Drop and Shop: Holiday Party!').eventType, 'other');
  assert.equal(classifySessionName('Holiday Camp').eventType, 'camp');
  assert.equal(classifySessionName('No School Camp').eventType, 'camp');
  assert.equal(classifySessionName('Summer Camp Week').eventType, 'summer_camp');
  assert.equal(classifySessionName('Belt Testing').kind, 'belt_test');
  assert.equal(classifySessionName('Winter Cup Tournament').eventType, 'tournament');
  assert.equal(classifySessionName('Forms Clinic').eventType, 'clinic');
  assert.equal(classifySessionName('Parents Night Out').eventType, 'parents_night_out');
  assert.equal(classifySessionName('Sparring Hour').kind, 'class');
  assert.equal(classifySessionName('Family RSVP', 'party').eventType, 'party');
  assert.equal(classifySessionName('Mystery Meetup', 'unknown').kind, 'unknown');
});

test('a booking payment description keeps the session, the date, and the time', () => {
  const parsed = parseBookingPaymentDescription('Booking: Winter Cup Tournament - 12/28/2026 6:00pm');
  assert.equal(parsed?.name, 'Winter Cup Tournament');
  assert.equal(parsed?.date, '2026-12-28');
  assert.equal(parsed?.time, '18:00');
  assert.equal(parseBookingPaymentDescription('Tuition draft'), null);
});

test('the fixture plan preserves paid, free, refunded, and unmatched rows', async () => {
  const { plan } = await fixturePlan();
  assert.equal(plan.loaded + plan.rowExceptions.length, plan.upcomingRows);
  assert.equal(plan.skippedPast, 1);
  assert.equal(plan.bookings.length, 6);
  assert.equal(plan.registrations.length, 10);
  assert.equal(plan.leads.length, 2);
  assert.deepEqual(plan.leads.map(row => row.source).sort(), ['gymdesk_lead', 'gymdesk_visitor']);
  assert.equal(plan.leads.some(row => row.key.includes('person-member')), false);
  assert.equal(plan.recurrenceGroups, 1);
  assert.equal(plan.bookings.filter(row => row.recurrenceGroup).length, 4);
  assert.equal(plan.templates.length, 2);
  assert.equal(plan.sessions.length, 5);
  assert.equal(plan.sessions.filter(row => row.status === 'cancelled').length, 1);
  assert.equal(plan.events.length, 6);
  assert.equal(plan.offers.length, 6);
  assert.equal(plan.events.find(row => row.name === 'Family RSVP')?.eventType, 'party');
  assert.equal(plan.events.find(row => row.name === 'Forms Clinic')?.waitlistCount, 1);
  assert.equal(plan.events.find(row => row.name === 'Winter Cup Tournament')?.registered, 3);
  assert.equal(plan.notes.some(row => row.reason === 'over_capacity' && row.registered === 3 && row.capacity === 2), true);
  assert.equal(plan.testingEvents.length, 1);
  assert.equal(plan.testingRegs.length, 2);
  assert.equal(plan.testingRegs.some(row => row.memberId === NOFAM), false);
  assert.equal(plan.testingRegs.find(row => row.memberId === PASS)?.paid, true);
  assert.equal(plan.testingRegs.find(row => row.memberId === REFUND)?.status, 'withdrawn');
  assert.equal(plan.paymentWithoutBooking, 1);
  assert.equal(plan.unevenSplits, 1);

  const cup = plan.registrations.filter(row => row.sessionRef === 's-cup');
  assert.equal(cup.length, 3);
  const memberCup = cup.find(row => row.memberId === MEMBER);
  assert.equal(memberCup?.amountPaidCents, 4000);
  assert.equal(memberCup?.importedPaymentId, PAY_CUP);
  assert.equal(memberCup?.paymentStatus, 'paid');
  const sibs = cup.filter(row => row.memberId === SIB_A || row.memberId === SIB_B).sort((a, b) => a.ref.localeCompare(b.ref));
  assert.deepEqual(sibs.map(row => row.amountPaidCents), [4001, 4000]);
  assert.equal(sibs.reduce((sum, row) => sum + (row.amountPaidCents || 0), 0), 8001);
  assert.equal(sibs[0].importedPaymentId, PAY_SIBS);
  assert.equal(sibs[1].importedPaymentId, PAY_SIBS);

  const refund = plan.registrations.find(row => row.memberId === REFUND);
  assert.equal(refund?.status, 'cancelled');
  assert.equal(refund?.paymentStatus, 'refunded');
  assert.equal(refund?.amountPaidCents, 4500);
  assert.equal(refund?.importedPaymentId, PAY_REFUND);
  const pass = plan.registrations.find(row => row.memberId === PASS);
  assert.equal(pass?.paymentStatus, 'paid');
  assert.equal(pass?.amountPaidCents, 4500);
  assert.equal(pass?.importedPaymentId, null);
  const camp = plan.registrations.find(row => row.sessionRef === 's-camp');
  assert.equal(camp?.paymentStatus, 'unknown');
  assert.equal(camp?.amountPaidCents, null);
  assert.equal(plan.registrations.filter(row => row.paymentStatus === 'free').length, 3);
  const clinic = plan.registrations.find(row => row.sessionRef === 's-clinic');
  assert.equal(clinic?.status, 'waitlisted');
  assert.equal(clinic?.waitlistPosition, 1);

  const reasons = plan.rowExceptions.map(row => row.reason).sort();
  assert.deepEqual(reasons, [
    'duplicate',
    'member_without_family',
    'person_not_found',
    'school_mismatch',
    'session_not_in_schedule',
    'unknown_session_kind',
  ]);
  assert.equal(plan.sessionKindTable.some(row => row.name === 'Mystery Meetup' && row.kind === 'unknown'), true);
  assert.equal(plan.sessionKindTable.some(row => row.kind === 'class'), false);
});

test('event and offer SQL casts start time through text before time', async () => {
  const { plan } = await fixturePlan();
  const first = diffAgainstExisting(plan, emptySnapshot());
  const inserted = statementsFor(plan, first);
  const eventInsert = inserted.find(row => /\binsert into events\b/.test(row.sql));
  const offerInsert = inserted.find(row => /\binsert into event_offers\b/.test(row.sql));
  assert.ok(eventInsert);
  assert.ok(offerInsert);
  assert.match(eventInsert.sql, /\$5::text::time/);
  assert.equal(/\$5::time\b/.test(eventInsert.sql), false);
  assert.match(eventInsert.sql, /start_time, end_time/);
  assert.match(offerInsert.sql, /\$5::text::time/);
  assert.equal(/\$5::time\b/.test(offerInsert.sql), false);
  assert.match(offerInsert.sql, /e\.start_time = \$5/);

  const snap = commitDiff(emptySnapshot(), first);
  for (const [key, row] of snap.offers) snap.offers.set(key, { id: row.id, signature: 'stale' });
  const offerUpdate = statementsFor(plan, diffAgainstExisting(plan, snap)).find(row => /\bupdate event_offers\b/.test(row.sql));
  assert.ok(offerUpdate);
  assert.match(offerUpdate.sql, /\$5::text::time/);
  assert.equal(/\$5::time\b/.test(offerUpdate.sql), false);
  assert.match(offerUpdate.sql, /e\.start_time = \$5/);
});

test('a sibling payment splits, and an uneven or ambiguous payment is not guessed away', () => {
  const parent = assignSessionPayments(
    [
      { ref: 'b', personId: 'child-b', familyKey: 'crm:fam', expectsPayment: true },
      { ref: 'a', personId: 'child-a', familyKey: 'crm:fam', expectsPayment: true },
    ],
    [{
      ref: 'pay', personId: 'parent', familyKey: 'crm:fam', amountCents: 5000, status: 'paid',
      paidOn: '2026-12-20', importedPaymentId: PAY_CUP, amountDiffers: false,
    }],
  );
  const split = [...parent.byRef.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  assert.deepEqual(split.map(row => row[1].amountPaidCents), [2500, 2500]);
  assert.equal(parent.unused, 0);

  const ambiguous = assignSessionPayments(
    [{ ref: 'one', personId: 'child-a', familyKey: 'solo:child-a', expectsPayment: true }],
    [
      { ref: 'p1', personId: 'child-a', familyKey: 'solo:child-a', amountCents: 1000, status: 'paid', paidOn: '2026-12-20', importedPaymentId: null, amountDiffers: false },
      { ref: 'p2', personId: 'child-a', familyKey: 'solo:child-a', amountCents: 2000, status: 'paid', paidOn: '2026-12-20', importedPaymentId: null, amountDiffers: false },
    ],
  );
  assert.equal(ambiguous.byRef.get('one')?.paymentStatus, 'unknown');
  assert.equal(ambiguous.byRef.get('one')?.amountPaidCents, null);
  assert.equal(ambiguous.ambiguous, 2);
  assert.equal(ambiguous.unused, 0);
});

test('a priced booking with no archive row keeps the amount and leaves the link empty', () => {
  const school: SchoolExport = {
    locationId: 'waunakee',
    schedule: [{
      sessionRef: 's-one', scheduleId: '', name: 'Forms Clinic', instructor: '', date: '2026-12-28',
      start: '18:00', end: '19:00', capacity: 10, waitlistCapacity: 0, feeMode: 'charge_everyone',
      priceCents: 1500, memberPriceCents: 1500, nonMemberPriceCents: 1500, cancelled: false,
      program: 'taekwondo', capacityDefaulted: false,
    }],
    bookings: [{
      personId: 'person-member', session: 'Forms Clinic', date: '2026-12-28', time: '18:00',
      status: 'booked', bookedAt: '', csvSchool: 'waunakee', mismatch: false,
    }],
    bookingRejected: 0,
    payments: [{
      memberId: 'person-member', paidOn: '2026-12-20', amountCents: 1500, status: 'paid', kind: 'booking',
      methodLabel: '', reference: '', locationId: 'waunakee', locationName: 'Waunakee', ref: 'pay-missing',
      description: 'Booking: Forms Clinic - 12/28/2026 6:00pm',
    }],
    roster: [],
  };
  const plan = planRegistrations({
    batch: 'regs_test',
    schools: [school],
    overrides: new Map(),
    testPasses: [],
    context: {
      members: [{ personId: 'person-member', crmId: MEMBER, familyId: FAM_M, locationId: 'waunakee' }],
      leads: [],
      payments: [],
    },
  });
  assert.equal(plan.registrations[0].paymentStatus, 'paid');
  assert.equal(plan.registrations[0].amountPaidCents, 1500);
  assert.equal(plan.registrations[0].importedPaymentId, null);
  assert.equal(plan.notes.some(row => row.reason === 'payment_not_in_archive'), true);
});

test('a second commit changes zero rows and writes no money or message rows', async () => {
  const { plan } = await fixturePlan();
  const first = diffAgainstExisting(plan, emptySnapshot());
  const snap = commitDiff(emptySnapshot(), first);
  const second = diffAgainstExisting(plan, snap);
  assert.equal(second.counts.inserted, 0);
  assert.equal(second.counts.updated, 0);
  const again = commitDiff(snap, second);
  assert.equal(again.bookings.size, snap.bookings.size);
  assert.equal(again.registrations.size, snap.registrations.size);
  assert.equal(again.leads.size, snap.leads.size);
  assert.equal(again.events.size, snap.events.size);
  for (const table of MONEY_TABLES) assert.equal(again.money[table].length, 0);

  const statements = statementsFor(plan, first);
  assertStatementsSafe(statements);
  const sql = statements.map(row => row.sql).join('\n');
  for (const table of MONEY_TABLES) assert.equal(new RegExp(`\\b${table}\\b`, 'i').test(sql), false);
  assert.equal(sql.includes('casey.sample@example.test'), false);
  assert.equal(statementsFor(plan, second).length, 0);

  const seen: string[] = [];
  const pool = {
    async connect() { return pool; },
    release() {},
    async query(text: string) {
      seen.push(text);
      if (/^(begin|commit|rollback)/i.test(text.trim())) return { rows: [], rowCount: 0 };
      for (const table of MONEY_TABLES) {
        if (new RegExp(`\\b${table}\\b`, 'i').test(text)) {
          again.money[table].push({ leaked: true });
        }
      }
      return { rows: [{ id: '00000000-0000-4000-8000-00000000d001' }], rowCount: 1 };
    },
  };
  const wrote = await applyRegistrationsImport(pool as unknown as SqlPool, plan, emptySnapshot());
  assert.ok(wrote.inserted > 0);
  const afterFirst = seen.length;
  const secondWrite = await applyRegistrationsImport(pool as unknown as SqlPool, plan, snap);
  assert.equal(secondWrite.inserted, 0);
  assert.equal(secondWrite.updated, 0);
  assert.equal(seen.length, afterFirst);
  for (const table of MONEY_TABLES) assert.equal(again.money[table].length, 0);
});

test('a snapshot read back from the written shape is unchanged on the next commit', async () => {
  const { plan } = await fixturePlan();
  const pool = {
    async query(sql: string) {
      if (sql.includes('join class_templates')) {
        return { rows: plan.templates.map(row => ({
          key: row.key, id: `id:${row.key}`, location_id: row.locationId, program: row.program, title: row.title,
          weekday: row.weekday, start_local: row.startLocal, duration_min: row.durationMin, capacity: row.capacity,
          instructor: row.instructor, waitlist_capacity: row.waitlistCapacity, fee_mode: row.feeMode,
          price_cents: row.priceCents, starts_on: row.startsOn, ends_on: row.endsOn, active: row.active,
        })), rowCount: plan.templates.length };
      }
      if (sql.includes('from class_sessions')) {
        return { rows: plan.sessions.map(row => ({
          location_id: row.locationId, gymdesk_session_ref: row.sessionRef, id: `id:${row.key}`, title: row.title,
          occurrence_on: row.occurrenceOn, start_local: row.startLocal, end_local: row.endLocal, capacity: row.capacity,
          waitlist_capacity: row.waitlistCapacity, status: row.status, program: row.program, fee_mode: row.feeMode,
          price_cents: row.priceCents,
        })), rowCount: plan.sessions.length };
      }
      if (sql.includes('from event_offers')) {
        return { rows: plan.offers.map(row => ({
          location_id: row.locationId, gymdesk_session_ref: row.sessionRef, id: `id:${row.key}`, title: row.title,
          starts_on: row.startsOn, start_time: row.startTime, end_time: row.endTime, price_cents: row.priceCents,
          capacity: row.capacity, waitlist_capacity: row.waitlistCapacity,
        })), rowCount: plan.offers.length };
      }
      if (sql.includes('from events')) {
        return { rows: plan.events.map(row => ({
          id: `id:${row.key}`, location_id: row.locationId, gymdesk_session_ref: row.sessionRef, name: row.name,
          event_type: row.eventType, starts_on: row.startsOn, start_time: row.startTime, end_time: row.endTime,
          capacity: row.capacity, price_cents: row.priceCents, member_price_cents: row.memberPriceCents,
          non_member_price_cents: row.nonMemberPriceCents, brand: row.brand, registered: row.registered,
          waitlist_count: row.waitlistCount, rank_advancement: row.rankAdvancement, tournament: row.tournament,
          show_in_lvlup_member_portal: row.showInLvlup, visible_to_brands: row.brands,
          cancelled_at: row.cancelled ? '2026-12-28T16:00:00Z' : null,
        })), rowCount: plan.events.length };
      }
      if (sql.includes("entity_type = 'lead'")) {
        return { rows: plan.leads.map(row => ({ key: row.key, id: `id:${row.key}` })), rowCount: plan.leads.length };
      }
      if (sql.includes('from bookings')) {
        return { rows: plan.bookings.map(row => ({
          key: row.ref, id: `id:${row.ref}`, status: row.status, kind: row.kind,
          recurrence_group: row.recurrenceGroup || '', booked_at: row.bookedAt, session_ref: row.sessionRef,
          occurrence_on: row.occurrenceOn, start_local: row.startLocal,
        })), rowCount: plan.bookings.length };
      }
      if (sql.includes('from event_registrations')) {
        return { rows: plan.registrations.map(row => ({
          key: row.ref, id: `id:${row.ref}`, status: row.status, payment_status: row.paymentStatus,
          amount_paid_cents: row.amountPaidCents, paid_on: row.paidOn, imported_payment_id: row.importedPaymentId || '',
          waitlist_position: row.waitlistPosition, session_ref: row.sessionRef,
          starts_on: row.startsOn, start_time: row.startTime,
        })), rowCount: plan.registrations.length };
      }
      if (sql.includes('join testing_events')) {
        return { rows: plan.testingEvents.map(row => ({
          key: row.key, id: `id:${row.key}`, held_on: row.heldOn, name: row.name, price_cents: row.priceCents,
        })), rowCount: plan.testingEvents.length };
      }
      if (sql.includes('from testing_registrations')) {
        return { rows: plan.testingRegs.map(row => ({
          testing_key: row.testingKey, member_id: row.memberId, id: `id:${row.key}`, status: row.status, paid: row.paid,
        })), rowCount: plan.testingRegs.length };
      }
      throw new Error(sql.slice(0, 120));
    },
  };
  const snap = await loadSnapshot(pool, plan);
  const diff = diffAgainstExisting(plan, snap);
  assert.equal(diff.counts.inserted, 0, JSON.stringify(diff.counts));
  assert.equal(diff.counts.updated, 0);
});

test('dry run writes nothing, and the report and private plan omit names and ids', async () => {
  const { plan, context } = await fixturePlan();
  let queries = 0;
  const pool = {
    async query() { queries += 1; throw new Error('dry run queried'); },
    async connect() { queries += 1; throw new Error('dry run connected'); },
  };
  const dir = await mkdtemp(join(tmpdir(), 'regs-'));
  const planOut = join(dir, 'plan.json');
  const result = await runImport({
    argv: ['--project-ref', 'fzsnmkcayqhwsvicwppb', '--dir', fixture, '--batch', 'regs_2026-12-22', '--plan-out', planOut],
    context,
    pool: pool as unknown as SqlPool,
  });
  assert.equal(queries, 0);
  assert.equal(result.report?.dryRun, true);
  assert.equal(result.report?.written, false);
  assert.equal(result.report?.moneyWrites, 0);
  assert.equal(result.report?.messages, 0);
  assert.equal(result.report?.parityOk, true);
  const printed = formatReport(result.report!);
  const stored = await readFile(planOut, 'utf8');
  const mode = (await stat(planOut)).mode & 0o777;
  assert.equal(mode, 0o600);
  for (const secret of SECRET) {
    assert.equal(printed.includes(secret), false, secret);
    assert.equal(stored.includes(secret), false, secret);
  }
  assert.equal(printed.includes('Winter Cup Tournament'), true);
  assert.equal(JSON.parse(stored).rows.length > 0, true);
  assert.deepEqual(publicReport(plan, null).paidCents, result.report?.paidCents);
  await chmod(planOut, 0o600);
});

test('production is refused without the flag, and a card-like file stops the import', async () => {
  assert.throws(
    () => assertImportProject('ywyvprxxtbosdfsydhrg', 'ywyvprxxtbosdfsydhrg', false),
    (err: unknown) => err instanceof CrmError && err.code === 'production_refused',
  );
  assert.throws(
    () => assertImportProject('xxyndswrierztzdbjvrd', 'xxyndswrierztzdbjvrd', false),
    (err: unknown) => err instanceof CrmError && err.code === 'production_refused',
  );
  assert.doesNotThrow(() => assertImportProject('fzsnmkcayqhwsvicwppb', 'fzsnmkcayqhwsvicwppb', false));
  let queries = 0;
  await assert.rejects(() => runImport({
    argv: ['--project-ref', 'ywyvprxxtbosdfsydhrg', '--dir', fixture, '--batch', 'regs_2026-12-22', '--commit'],
    env: { DATABASE_URL: 'postgresql://postgres:secret@db.ywyvprxxtbosdfsydhrg.supabase.co:5432/postgres' },
    pool: { async query() { queries += 1; return { rows: [], rowCount: 0 }; }, async connect() { queries += 1; return this; } } as unknown as SqlPool,
  }), (err: unknown) => {
    assert.equal(err instanceof Error && err.message.includes('secret'), false);
    return err instanceof CrmError && err.code === 'production_refused';
  });
  assert.equal(queries, 0);
  const card = ['4111', '1111', '1111', '1111'].join('');
  assert.throws(
    () => parseScheduleCsv(`session_id,name,date,start_time\ns-1,Class,2026-12-28,16:30\n${card},Class,2026-12-28,16:30\n`, 'waunakee'),
    (err: unknown) => err instanceof CrmError && err.code === 'card_not_allowed',
  );
  const missing = parseImportArgs(['--dir', fixture]);
  assert.equal('error' in missing && missing.error.includes('--project-ref'), true);
});

test('migration 144 is additive and names the columns the importer writes', async () => {
  const sql = await readFile(join(root, '../migrations/144_registrations_import.sql'), 'utf8');
  assert.match(sql, /ywyvprxxtbosdfsydhrg/);
  assert.match(sql, /xxyndswrierztzdbjvrd/);
  for (const column of ['source', 'gymdesk_ref', 'registered_at', 'amount_paid_cents', 'payment_status', 'paid_on', 'imported_payment_id', 'waitlist_position', 'import_batch', 'booked_at', 'recurrence_group', 'gymdesk_session_ref']) {
    assert.match(sql, new RegExp(`\\b${column}\\b`));
  }
  assert.match(sql, /on delete set null/i);
  assert.equal(/\bdelete\s+from\b/i.test(sql), false);
  assert.equal(/\bdrop\s+table\b/i.test(sql), false);
  assert.equal(privatePlan((await fixturePlan()).plan) != null, true);
});

test('a renamed party matches the host payment by date and time and does not charge', () => {
  const host = assignPartyHost({
    expectsPayment: true,
    bookings: [
      { ref: 'host', personId: 'person-host' },
      { ref: 'guest', personId: 'person-guest' },
    ],
    payments: [{
      ref: 'pay-slot', personId: 'person-host', amountCents: 27900, status: 'paid',
      paidOn: '2026-12-01', importedPaymentId: PAY_CUP,
    }],
  });
  assert.equal(host.hostPersonId, 'person-host');
  assert.equal(host.byRef.get('host')?.amountPaidCents, 27900);
  assert.equal(host.byRef.get('guest')?.paymentStatus, 'free');
  const school: SchoolExport = {
    locationId: 'goninjaW',
    schedule: [{
      sessionRef: 's-party', scheduleId: '', name: 'Sample Host Party', instructor: '', date: '2026-12-28',
      start: '15:00', end: '17:00', capacity: 12, waitlistCapacity: 0, feeMode: 'charge_everyone',
      priceCents: 27900, memberPriceCents: 27900, nonMemberPriceCents: 27900, cancelled: false,
      program: 'goninja', capacityDefaulted: false,
    }],
    bookings: [
      { personId: 'person-host', session: 'Sample Host Party', date: '2026-12-28', time: '15:00', status: 'booked', bookedAt: '', csvSchool: '', mismatch: false },
      { personId: 'person-guest', session: 'Sample Host Party', date: '2026-12-28', time: '15:00', status: 'booked', bookedAt: '', csvSchool: '', mismatch: false },
    ],
    bookingRejected: 0,
    payments: [{
      memberId: 'person-host', paidOn: '2026-12-01', amountCents: 27900, status: 'paid', kind: 'booking',
      methodLabel: '', reference: '', locationId: 'goninjaW', locationName: '', ref: 'pay-slot',
      description: 'Booking: Birthday Party Available for Booking - 12/28/2026 3:00pm',
    }],
    roster: [
      { personId: 'person-host', locationId: 'goninjaW', familyKey: 'fam', role: 'visitor', guardianName: 'Host Sample', childName: 'Kid Sample', email: 'host@example.test' },
      { personId: 'person-guest', locationId: 'goninjaW', familyKey: 'famg', role: 'visitor', guardianName: 'Guest Sample', childName: 'Pal Sample', email: '' },
    ],
  };
  const plan = planRegistrations({
    batch: 'regs_test',
    schools: [school],
    overrides: new Map([['sample host party', 'party']]),
    testPasses: [],
    context: {
      members: [],
      leads: [],
      payments: [{ id: PAY_CUP, gymdeskRef: 'pay-slot', amountCents: 27900 }],
      packages: [{ id: '00000000-0000-4000-8000-0000000000d1', locationId: 'goninjaW', priceCents: 27900 }],
    },
  });
  assert.equal(plan.registrations.find(row => row.amountPaidCents === 27900)?.paymentStatus, 'paid');
  assert.equal(plan.partyBookings.length, 1);
  assert.equal(plan.partyBookings[0].totalCents, 27900);
  assert.equal(plan.partyRsvps.length, 1);
  const diff = diffAgainstExisting(plan, emptySnapshot());
  const statements = statementsFor(plan, diff);
  const sql = statements.map(row => row.sql).join('\n');
  const params = JSON.stringify(statements.map(row => row.params));
  assert.equal(params.includes('"paid"') || params.includes('paid'), true);
  assert.match(sql, /charged = false/);
  assert.match(sql, /payment_status = excluded.payment_status/);
  assert.equal(/\binsert into charges\b/i.test(sql), false);
  assert.equal(/\bbilling_schedules\b/i.test(sql), false);
  assert.equal(params.includes('host@example.test'), true);
  assert.equal(formatReport(publicReport(plan, null)).includes('host@example.test'), false);
});

test('a camp placeholder is reused and a Movement Academy term has no billing schedule', () => {
  assert.equal(parseMovementAcademyFee('Movement Academy (ages 6-7) Tuesday 5:00pm Fees')?.label.includes('Tuesday'), true);
  const enrolled = movementEnrollments({
    termStart: '2026-11-01',
    termEnd: '2027-01-31',
    rows: [{
      personId: 'person-member', locationId: 'goninjaW', paidOn: '2026-12-02', amountCents: 12900,
      description: 'Movement Academy (ages 6-7) Tuesday 5:00pm Fees',
    }],
    members: [{ personId: 'person-member', familyId: FAM_M }],
  });
  assert.equal(enrolled.memberships.length, 1);
  assert.equal(enrolled.memberships[0].endsOn, '2027-01-31');
  assert.equal(enrolled.plans[0].amountCents, 12900);
  const school: SchoolExport = {
    locationId: 'goninjaW',
    schedule: [{
      sessionRef: 's-week', scheduleId: '', name: 'Summer Camp Week', instructor: '', date: '2027-06-14',
      start: '09:00', end: '15:00', capacity: 20, waitlistCapacity: 0, feeMode: 'charge_everyone',
      priceCents: 0, memberPriceCents: 0, nonMemberPriceCents: 0, cancelled: false,
      program: 'goninja', capacityDefaulted: false,
    }],
    bookings: [],
    bookingRejected: 0,
    payments: [],
    roster: [],
  };
  const plan = planRegistrations({
    batch: 'regs_test',
    schools: [school],
    overrides: new Map(),
    testPasses: [],
    context: {
      members: [{ personId: 'person-member', crmId: MEMBER, familyId: FAM_M, locationId: 'goninjaW' }],
      leads: [],
      payments: [],
      placeholders: [{
        id: '00000000-0000-4000-8000-0000000000e1',
        locationId: 'goninjaW',
        eventType: 'summer_camp',
        startsOn: '2027-06-01',
        published: false,
        gymdeskSessionRef: null,
      }],
    },
    movementAcademy: {
      termStart: '2026-11-01',
      termEnd: '2027-01-31',
      rows: enrolled.memberships.length ? [{
        personId: 'person-member', locationId: 'goninjaW', paidOn: '2026-12-02', amountCents: 12900,
        description: 'Movement Academy (ages 6-7) Tuesday 5:00pm Fees',
      }] : [],
    },
  });
  assert.equal(plan.events[0].adoptedId, '00000000-0000-4000-8000-0000000000e1');
  assert.equal(plan.notes.some(row => row.reason === 'adopted_placeholder'), true);
  assert.equal(plan.maMemberships.length, 1);
  assert.equal(plan.maMemberships[0].memberId, MEMBER);
  const sql = statementsFor(plan, diffAgainstExisting(plan, emptySnapshot())).map(row => row.sql).join('\n');
  assert.match(sql, /published = false and gymdesk_session_ref is null/);
  assert.match(sql, /pricing_type, active/);
  assert.equal(/\binsert into billing_schedules\b/i.test(sql), false);
  assert.equal(/\binsert into charges\b/i.test(sql), false);
  assert.equal(/\binsert into invoices\b/i.test(sql), false);
  assert.equal(/\binsert into outbound_message_log\b/i.test(sql), false);
  const billing = readFile(join(root, '../src/due-billing.ts'), 'utf8');
  return billing.then(text => {
    assert.match(text, /other_link\.member_id = self_link\.member_id/);
    assert.match(text, /other_ms\.status::text in \('active', 'hold'\)/);
    assert.equal(/other_ms\.family_id = ms\.family_id/.test(text), false);
  });
});

test('pricing tabs, real export names, and a zero-row dry run', async () => {
  const schoolA = '[{"id":1,"event_id":9,"create_lead":0,"allow_free_for_others":1,"tab_id":2}]';
  const schoolB = '[{"book_limit":10,"book_cost":"0","book_cost_apply":"members","waitlist":1,"visibility":"members","tab_name":"Members","extra":true},{"book_limit":10,"book_cost":"25.00","book_cost_apply":"all","waitlist":0,"visibility":"public","tab_name":"Non-members"}]';
  assert.equal(parsePricingSettings(schoolA).priced, false);
  const priced = parsePricingSettings(schoolB);
  assert.equal(priced.memberPriceCents, 0);
  assert.equal(priced.nonMemberPriceCents, 2500);
  assert.equal(priced.feeMode, 'members_free');
  assert.equal(parsePricingSettings('not json').priced, false);
  assert.equal(parseTermWindow('11/1/2026 - 1/31/2027')?.start, '2026-11-01');
  assert.equal(parseTermWindow('Fall 2026'), null);
  assert.equal(movementStatusIncluded('Website Signup'), true);
  assert.equal(movementStatusIncluded('Canceled'), false);
  assert.equal(movementPlanPrice('Movement Academy (ages 5-7)'), 13900);
  assert.equal(movementPlanPrice('Movement Academy (ages 8-12)'), 15900);
  assert.equal(movementPlanPrice('Movement Academy $150'), 15000);
  assert.equal(adultOnKidsPlan('Movement Academy (ages 5-7)', 'Adult Sample'), true);
  assert.equal(adultOnKidsPlan('Movement Academy (ages 5-7)', 'Kid Sample'), false);

  const bundle = await readExportDir(realShape, '');
  const school = bundle.schools[0];
  assert.equal(school.locationId, 'goninjaW');
  const movement = school.schedule.find(row => row.sessionRef === 'nm-1');
  assert.equal(movement?.end, '17:15');
  assert.equal(movement?.scheduleId, 'sch-move');
  assert.equal(movement?.feeMode, 'members_free');
  assert.equal(movement?.program, 'goninja');
  assert.equal(movement?.waitlistCapacity, 0);
  assert.equal(movement?.cancelled, false);
  const party = school.schedule.find(row => row.sessionRef === 'pty-1');
  assert.equal(party?.memberPriceCents, 0);
  assert.equal(party?.nonMemberPriceCents, 2500);
  assert.equal(party?.scheduleId, '');
  assert.equal(party?.end, '15:00');
  const activeLead = school.roster.find(row => row.personId === 'person-lead-active');
  assert.equal(activeLead?.status, 'Active');
  assert.equal(activeLead?.guardianName.includes('Jordan'), true);
  assert.equal(school.roster.find(row => row.personId === 'person-both')?.role, 'visitor');

  const plan = planRegistrations({
    batch: 'regs_real_shape',
    schools: bundle.schools,
    overrides: bundle.overrides,
    testPasses: bundle.testPasses,
    context: {
      members: ['person-ma-kid', 'person-ma-adult', 'person-ma-web', 'person-ma-cancel', 'person-ma-mystery', 'person-camper'].map(personId => ({
        personId, crmId: MEMBER, familyId: FAM_M, locationId: 'goninjaW',
      })),
      leads: [],
      payments: school.payments.map(row => ({ id: PAY_CUP, gymdeskRef: row.ref, amountCents: row.amountCents })),
      packages: [{ id: '00000000-0000-4000-8000-0000000000d1', locationId: 'goninjaW', priceCents: 2500 }],
    },
    movementAcademy: {
      termStart: '2026-11-01',
      termEnd: '2027-01-31',
      rows: bundle.movementAcademy,
      roster: bundle.movementRoster,
    },
  });
  assert.equal(plan.paymentWithoutBooking, 2);
  assert.equal(plan.leads.find(row => row.key.includes('person-visitor'))?.source, 'gymdesk_visitor');
  assert.equal(plan.leads.find(row => row.key.includes('person-lead-active'))?.source, 'gymdesk_lead');
  assert.equal(plan.leads.find(row => row.key.includes('person-lead-active'))?.guardianName.includes('Jordan'), true);
  assert.equal(plan.leads.find(row => row.key.includes('person-web'))?.guardianName, 'Website signup');
  assert.equal(plan.leads.filter(row => row.key.includes('person-lead-active')).length, 1);
  assert.equal(plan.rowExceptions.some(row => row.reason === 'person_not_found'), false);
  assert.equal(plan.partyBookings.length, 1);
  assert.equal(plan.partyBookings[0].paymentStatus, 'paid');
  assert.equal(plan.partyBookings[0].totalCents, 2500);
  assert.equal(plan.partyBookings[0].importedPaymentId, PAY_CUP);
  const campRegs = plan.registrations.filter(row => row.sessionRef === 'camp-1' || row.sessionRef === 'camp-2');
  assert.equal(campRegs.length, 1);
  assert.equal(campRegs[0].sessionRef, 'camp-1');
  assert.equal(campRegs[0].amountPaidCents, 0);
  assert.equal(campRegs[0].paymentStatus, 'paid');
  assert.equal(plan.maMemberships.length, 2);
  assert.equal(plan.maMemberships.find(row => row.label.includes('5-7'))?.startedOn, '2026-11-01');
  assert.equal(plan.maMemberships.find(row => row.label.includes('5-7'))?.endsOn, '2027-01-31');
  assert.equal(plan.notes.filter(row => row.reason === 'adult_on_kids_plan').length, 1);
  assert.equal(plan.notes.filter(row => row.reason === 'ma_status_excluded').length, 1);
  assert.equal(plan.notes.filter(row => row.reason === 'unpriced_plan').length, 1);
  assert.equal(plan.notes.some(row => row.reason === 'ma_payment_matched'), true);
  const sql = statementsFor(plan, diffAgainstExisting(plan, emptySnapshot())).map(row => row.sql).join('\n');
  assert.match(sql, /charged = false/);
  assert.equal(/\binsert into charges\b/i.test(sql), false);
  assert.equal(/\binsert into billing_schedules\b/i.test(sql), false);

  const dir = await mkdtemp(join(tmpdir(), 'regs-real-'));
  const planOut = join(dir, 'plan.json');
  const result = await runImport({
    argv: ['--project-ref', 'fzsnmkcayqhwsvicwppb', '--dir', realShape, '--batch', 'regs_real_shape', '--plan-out', planOut, '--ma-term-start', '2026-11-01', '--ma-term-end', '2027-01-31'],
    context: {
      members: ['person-ma-kid', 'person-ma-adult', 'person-ma-web', 'person-ma-cancel', 'person-ma-mystery', 'person-camper'].map(personId => ({
        personId, crmId: MEMBER, familyId: FAM_M, locationId: 'goninjaW',
      })),
      leads: [],
      payments: school.payments.map(row => ({ id: PAY_CUP, gymdeskRef: row.ref, amountCents: row.amountCents })),
      packages: [{ id: '00000000-0000-4000-8000-0000000000d1', locationId: 'goninjaW', priceCents: 2500 }],
    },
  });
  assert.equal(result.code, 0);
  assert.equal(result.report?.parityOk, true);
  const printed = formatReport(result.report!);
  const stored = await readFile(planOut, 'utf8');
  for (const secret of ['Kid Sample', 'kid.sample@example.test', '(608) 555-0101', 'Adult Sample', 'person-ma-kid']) {
    assert.equal(printed.includes(secret), false, secret);
    assert.equal(stored.includes(secret), false, secret);
  }
  assert.equal(printed.includes('Party (Wed 1:00)'), true);
  assert.equal(stored.includes('Party (Wed 1:00)'), true);
  assert.equal(printed.includes('Kid Sample Birthday'), false);
  await rm(dir, { recursive: true, force: true });
});

test('school folders follow a symlink, a dated subfolder, or files sitting in --school', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'regs-layout-'));
  const linked = join(dir, 'linked');
  const real = join(dir, 'real-school');
  await cp(join(realShape, 'goninjaW'), real, { recursive: true });
  await mkdir(linked);
  await symlink(real, join(linked, 'goninjaW'), 'dir');
  const viaLink = await readExportDir(linked, 'goninjaW');
  assert.equal(viaLink.schools[0].schedule.length > 0, true);

  const dated = join(dir, 'dated');
  await mkdir(join(dated, '2026-12-16'), { recursive: true });
  await cp(real, join(dated, '2026-12-16', 'goninjaW'), { recursive: true });
  const viaDate = await readExportDir(dated, '');
  assert.equal(viaDate.schools[0].locationId, 'goninjaW');
  assert.equal(viaDate.schools[0].schedule.some(row => row.sessionRef === 'nm-1'), true);

  const nested = join(dir, 'nested', 'waunakee', '2026-12-22');
  await mkdir(nested, { recursive: true });
  await cp(real, nested, { recursive: true });
  const viaNested = await readExportDir(join(dir, 'nested'), 'waunakee');
  assert.equal(viaNested.schools.length, 1);

  const flat = join(dir, 'flat');
  await cp(real, flat, { recursive: true });
  const viaFlat = await readExportDir(flat, 'goninjaW');
  assert.equal(viaFlat.schools[0].schedule.length > 0, true);

  await assert.rejects(() => readExportDir(join(dir, 'missing'), 'waunakee'), (err: unknown) => {
    return err instanceof CrmError && err.code === 'missing_export' && err.message.includes('schedule-sessions.csv') && err.message.includes('bookings-upcoming.csv');
  });
  const emptySchool = join(dir, 'empty-root', 'waunakee');
  await mkdir(emptySchool, { recursive: true });
  await assert.rejects(() => readExportDir(join(dir, 'empty-root'), 'waunakee'), (err: unknown) => {
    return err instanceof CrmError && err.code === 'missing_export';
  });

  const blank = join(dir, 'blank');
  await mkdir(blank);
  await writeFile(join(blank, 'schedule.csv'), 'session_id,name,date,start_time\n');
  await writeFile(join(blank, 'bookings-upcoming.csv'), 'School,Session,Date,Time,Instructor,Member ID,Lead ID,Booked On,Checked In,Source,Status,Type\n');
  const emptyRun = await runImport({
    argv: ['--project-ref', 'fzsnmkcayqhwsvicwppb', '--dir', blank, '--school', 'waunakee', '--batch', 'regs_empty'],
    context: { members: [], leads: [], payments: [] },
  });
  assert.equal(emptyRun.code, 1);
  assert.equal(emptyRun.report?.parityOk, false);
  await rm(dir, { recursive: true, force: true });
});

function luhnDigits(parts: string[]): string {
  const payload = parts.join('');
  let sum = 0;
  let alt = true;
  for (let i = payload.length - 1; i >= 0; i -= 1) {
    let n = payload.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return payload + String((10 - (sum % 10)) % 10);
}

test('phone and id columns are not treated as card numbers', () => {
  const phone = luhnDigits(['1608555', '010111']);
  assert.equal(phone.length, 14);
  const leads = ['ID,First Name,Last Name,Phone,Email,Status', `person-phone,Ada,Sample,${phone},ada.sample@example.test,Website Signup`].join('\n');
  const parsed = parseRosterCsv(leads, 'goninjaW', 'lead');
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].phone, phone);
  const zip = ['Member ID,Zip,First Name', `person-zip,${phone},Ada`].join('\n');
  assert.equal(parseRosterCsv(zip, 'goninjaW', 'lead').length, 1);
  const notes = ['ID,First Name,Notes', `person-phone,Ada,${phone}`].join('\n');
  assert.throws(
    () => parseRosterCsv(notes, 'goninjaW', 'lead'),
    (err: unknown) => {
      assert.equal(err instanceof Error && err.message.includes(phone), false);
      return err instanceof CrmError && err.code === 'card_not_allowed';
    },
  );
});

test('a party with a different paid price uses the school default package', () => {
  const waunakee = { id: 'pkg-w', locationId: 'goninjaW', priceCents: 29900, name: 'Ninja Party' };
  const plus = { id: 'pkg-plus', locationId: 'goninjaW', priceCents: 39900, name: 'Ninja Party Plus' };
  const verona = { id: 'pkg-v', locationId: 'goninjaV', priceCents: 27900, name: 'Ninja Party' };
  assert.equal(matchPartyPackage([waunakee, plus], 'goninjaW', 29900).packageId, 'pkg-w');
  assert.equal(matchPartyPackage([waunakee, plus], 'goninjaW', 29900).note, '');
  const fallback = matchPartyPackage([waunakee, plus], 'goninjaW', 25000);
  assert.equal(fallback.packageId, 'pkg-w');
  assert.equal(fallback.note, 'package_defaulted');
  assert.equal(matchPartyPackage([verona], 'goninjaV', 27900).packageId, 'pkg-v');
  assert.equal(matchPartyPackage([plus, verona], 'goninjaV', 15000).packageId, 'pkg-v');
  const named = matchPartyPackage([waunakee, plus], 'goninjaW', 100, 'Ninja Party Plus');
  assert.equal(named.packageId, 'pkg-plus');
  assert.equal(named.note, 'package_defaulted');
  assert.equal(matchPartyPackage([], 'goninjaW', 29900).note, 'package_unmatched');

  const school: SchoolExport = {
    locationId: 'goninjaW',
    schedule: [{
      sessionRef: 's-party', scheduleId: '', name: 'Birthday Party Available for Booking', instructor: '',
      date: '2026-12-28', start: '15:00', end: '17:00', capacity: 12, waitlistCapacity: 0,
      feeMode: 'charge_everyone', priceCents: 29900, memberPriceCents: 29900, nonMemberPriceCents: 29900,
      cancelled: false, program: 'goninja', capacityDefaulted: false, packageName: '',
    }],
    bookings: [{
      personId: 'person-host', session: 'Birthday Party Available for Booking', date: '2026-12-28', time: '15:00',
      status: 'booked', bookedAt: '', csvSchool: '', mismatch: false,
    }],
    bookingRejected: 0,
    payments: [{
      memberId: 'person-host', paidOn: '2026-12-01', amountCents: 25000, status: 'paid', kind: 'booking',
      methodLabel: '', reference: '', locationId: 'goninjaW', locationName: '', ref: 'pay-party',
      description: 'Booking: Birthday Party Available for Booking - 12/28/2026 3:00pm',
    }],
    roster: [{
      personId: 'person-host', locationId: 'goninjaW', familyKey: '', role: 'member',
      guardianName: 'Host Sample', childName: 'Kid Sample', email: 'host.sample@example.test',
    }],
  };
  const plan = planRegistrations({
    batch: 'regs_party',
    schools: [school],
    overrides: new Map(),
    testPasses: [],
    context: {
      members: [{ personId: 'person-host', crmId: MEMBER, familyId: FAM_M, locationId: 'goninjaW' }],
      leads: [],
      payments: [{ id: PAY_CUP, gymdeskRef: 'pay-party', amountCents: 25000 }],
      packages: [waunakee, plus],
    },
  });
  assert.equal(plan.partyBookings.length, 1);
  assert.equal(plan.partyBookings[0].packageId, 'pkg-w');
  assert.equal(plan.partyBookings[0].paymentStatus, 'paid');
  assert.equal(plan.partyBookings[0].totalCents, 25000);
  assert.equal(plan.notes.some(row => row.reason === 'package_defaulted'), true);
  const sql = statementsFor(plan, diffAgainstExisting(plan, emptySnapshot())).map(row => row.sql).join('\n');
  assert.match(sql, /charged = false/);
  assert.match(sql, /payment_status = excluded.payment_status/);
  assert.equal(/\binsert into charges\b/i.test(sql), false);
  assert.equal(/\binsert into billing_schedules\b/i.test(sql), false);
});

test('loadContext reads active party packages for the school', async () => {
  const sqls: string[] = [];
  const pool = {
    async query(sql: string) {
      sqls.push(sql);
      if (/from party_packages/i.test(sql)) {
        return { rows: [{ id: 'pkg-v', location_id: 'goninjaV', name: 'Ninja Party', price_cents: 27900 }] };
      }
      return { rows: [] };
    },
  };
  const ctx = await loadContext(pool as never, [{
    locationId: 'goninjaV', schedule: [], bookings: [], bookingRejected: 0, payments: [], roster: [],
  }]);
  assert.equal(ctx.packages?.[0]?.priceCents, 27900);
  assert.equal(ctx.packages?.[0]?.name, 'Ninja Party');
  assert.match(sqls.join('\n'), /from party_packages/i);
  assert.match(sqls.join('\n'), /active = true/);
});

test('website signups become members and adults on a kids plan stay out', () => {
  assert.equal(movementPlanPrice('MOVEMENT ACADEMY (Ages: 5-7) Winter 11/1/2026 - 1/31/2027'), 13900);
  assert.equal(movementPlanPrice('movement academy ages 8 to 12'), 15900);
  assert.equal(movementPlanPrice('Movement Academy (8-12yrs) Winter'), 15900);
  assert.equal(movementPlanPrice('Winter Movement Academy', 'goninjaW'), 13900);
  assert.equal(movementPlanPrice('Winter Movement Academy', 'goninjaV'), 11900);
  assert.equal(movementPlanPrice('Movement Academy (ages 5-7)', 'goninjaV'), 11900);
  assert.equal(movementPlanPrice('Movement Academy (ages 8-12)', 'goninjaV'), 13900);
  assert.equal(movementPlanPrice('Movement Academy Mystery Plan'), null);
  assert.equal(adultOnKidsPlan('Movement Academy (ages 5-7)', 'Jordan Sample', { age: '41', asOf: '2026-11-01' }), true);
  assert.equal(adultOnKidsPlan('Movement Academy (ages 5-7)', 'Ada Sample', { dob: '2018-04-02', asOf: '2026-11-01' }), false);
  const loose = parseMovementRosterCsv([
    'plan,term,member_id,name,status,price',
    'WINTER MOVEMENT ACADEMY AGES: 8 TO 12 (11/1/2026 - 1/31/2027),11/1/2026 - 1/31/2027,person-priced,Priced Sample,Active,',
    'Movement Academy Mystery Plan,Fall 2026,person-priced,Priced Sample,Active,149',
  ].join('\n'), 'goninjaW');
  assert.equal(loose[1].priceCents, 14900);
  const priced = movementRosterEnrollments({
    rows: loose,
    defaultStart: '2026-11-01',
    defaultEnd: '2027-01-31',
    members: [{ personId: 'person-priced', familyId: FAM_M }],
  });
  assert.equal(priced.memberships.find(row => row.label.includes('8 TO 12') || row.label.includes('8 to 12') || /8/.test(row.label) && /12/.test(row.label))?.amountCents, 15900);
  assert.equal(priced.memberships.find(row => row.label.includes('Mystery'))?.amountCents, 14900);
  assert.equal(priced.skipped.some(row => row.reason === 'unpriced_plan'), false);
  const school: SchoolExport = {
    locationId: 'goninjaW',
    schedule: [{
      sessionRef: 'nm-1', scheduleId: 'sch', name: 'Ninja Movement', instructor: '', date: '2026-12-28',
      start: '16:30', end: '17:15', capacity: 12, waitlistCapacity: 0, feeMode: 'members_free',
      priceCents: 0, memberPriceCents: 0, nonMemberPriceCents: 0, cancelled: false, program: 'goninja',
      capacityDefaulted: false,
    }],
    bookings: [{
      personId: 'person-signup', session: 'Ninja Movement', date: '2026-12-28', time: '16:30',
      status: 'booked', bookedAt: '', csvSchool: '', mismatch: false,
    }],
    bookingRejected: 0,
    payments: [],
    roster: [
      {
        personId: 'person-signup', locationId: 'goninjaW', familyKey: 'fam-s', role: 'visitor',
        guardianName: 'Casey Sample', childName: 'Ada Sample', email: 'ada.sample@example.test',
        status: 'Website Signup', phone: '(608) 555-0199', dob: '2018-04-02', age: '7',
      },
      {
        personId: 'person-adult', locationId: 'goninjaW', familyKey: 'fam-a', role: 'visitor',
        guardianName: 'Casey Sample', childName: 'Jordan Sample', email: 'jordan.sample@example.test',
        status: 'Website Signup', age: '41',
      },
    ],
    movementRoster: [],
  };
  const roster = parseMovementRosterCsv([
    'plan,term,member_id,name,status',
    'Movement Academy (ages 5-7),11/1/2026 - 1/31/2027,person-signup,Ada Sample,Website Signup',
    'Movement Academy (ages 5-7),11/1/2026 - 1/31/2027,person-adult,Jordan Sample,Website Signup',
    'Movement Academy Mystery Plan,Fall 2026,person-signup,Ada Sample,Website Signup',
  ].join('\n'), 'goninjaW');
  const plan = planRegistrations({
    batch: 'regs_signup',
    schools: [school],
    overrides: new Map(),
    testPasses: [],
    context: { members: [], leads: [], payments: [], packages: [] },
    movementAcademy: { termStart: '2026-11-01', termEnd: '2027-01-31', rows: [], roster },
  });
  assert.equal(plan.members.length, 1);
  assert.deepEqual(plan.members.map(row => row.personId), ['person-signup']);
  const created = plan.members.find(row => row.personId === 'person-signup');
  assert.equal(created?.source, 'gymdesk_website_signup');
  assert.equal(created?.firstName, 'Ada');
  assert.equal(created?.birthDate, '2018-04-02');
  assert.equal(created?.phone, '(608) 555-0199');
  assert.equal(created?.guardianFirst, 'Casey');
  assert.equal(plan.members.some(row => row.personId === 'person-adult'), false);
  assert.equal(plan.leads.some(row => row.key.includes('person-signup')), false);
  assert.equal(plan.bookings[0]?.kind, 'member');
  assert.equal(plan.bookings[0]?.memberKey, 'person-signup');
  assert.equal(plan.maMemberships.filter(row => row.memberKey === 'person-signup').length, 1);
  assert.equal(plan.maMemberships.some(row => row.memberKey === 'person-adult'), false);
  assert.equal(plan.notes.some(row => row.reason === 'adult_on_kids_plan'), true);
  const report = publicReport(plan, null);
  assert.equal(report.membersCreated, 1);
  assert.deepEqual(report.unpricedPlans, ['Movement Academy Mystery Plan']);
  const printed = formatReport(report);
  assert.equal(printed.includes('ada.sample@example.test'), false);
  assert.equal(printed.includes('(608) 555-0199'), false);
  assert.equal(printed.includes('Ada Sample'), false);
  const diff = diffAgainstExisting(plan, emptySnapshot());
  const statements = statementsFor(plan, diff);
  const sql = statements.map(row => row.sql).join('\n');
  const params = JSON.stringify(statements.map(row => row.params));
  assert.match(sql, /gymdesk_website_signup/);
  assert.match(sql, /insert into external_ids/);
  assert.match(sql, /insert into member_contacts/);
  assert.match(sql, /insert into families/);
  assert.equal(/\binsert into billing_schedules\b/i.test(sql), false);
  assert.equal(/\binsert into outbound_message_log\b/i.test(sql), false);
  assert.equal(/\binsert into charges\b/i.test(sql), false);
  assert.equal(params.includes('(608) 555-0199'), true);
  assert.equal(printed.includes('person-signup'), false);

  const again = planRegistrations({
    batch: 'regs_signup',
    schools: [school],
    overrides: new Map(),
    testPasses: [],
    context: {
      members: [
        { personId: 'person-signup', crmId: MEMBER, familyId: FAM_M, locationId: 'goninjaW' },
      ],
      leads: [],
      payments: [],
      packages: [],
    },
    movementAcademy: { termStart: '2026-11-01', termEnd: '2027-01-31', rows: [], roster },
  });
  assert.equal(again.members.length, 0);
  assert.equal(publicReport(again, null).membersCreated, 0);
  assert.equal(again.maMemberships.find(row => row.memberKey === 'person-signup')?.memberId, MEMBER);
});

test('a missing party session keeps the session id on the exception', () => {
  const read = readBookingsCsv([
    'School,Session,Date,Time,Session ID,Member ID,Status,Type',
    'Go Ninja Waunakee,Birthday Party,12/30/2026,1:00 PM,sess-party-9,person-host,Booked,Visitor',
  ].join('\n'), 'goninjaW');
  assert.equal(read.rows[0]?.sessionId, 'sess-party-9');
  const plan = planRegistrations({
    batch: 'regs_missing',
    schools: [{
      locationId: 'goninjaW',
      schedule: [],
      bookings: read.rows,
      bookingRejected: 0,
      payments: [],
      roster: [],
    }],
    overrides: new Map(),
    testPasses: [],
    context: { members: [{ personId: 'person-host', crmId: MEMBER, familyId: FAM_M, locationId: 'goninjaW' }], leads: [], payments: [] },
  });
  const missing = plan.rowExceptions.find(row => row.reason === 'session_not_in_schedule');
  assert.equal(missing?.sessionId, 'sess-party-9');
  assert.deepEqual(publicReport(plan, null).sessionExceptions, [{ reason: 'session_not_in_schedule', sessionId: 'sess-party-9' }]);
  const stored = JSON.stringify(privatePlan(plan));
  assert.equal(stored.includes('sess-party-9'), true);
  assert.equal(stored.includes('person-host'), false);
});

test('recurring open party slots keep every date and match bookings to that occurrence', () => {
  const open = (date: string) => ({
    sessionRef: 'party-open', scheduleId: '', name: 'Birthday Party Available for Booking', instructor: '',
    date, start: '13:00', end: '15:00', capacity: 12, waitlistCapacity: 0, feeMode: 'charge_everyone' as const,
    priceCents: 29900, memberPriceCents: 29900, nonMemberPriceCents: 29900, cancelled: false,
    program: 'goninja', capacityDefaulted: false,
  });
  const klass = (date: string) => ({
    sessionRef: 'class-recur', scheduleId: '', name: 'Ninja Movement', instructor: '',
    date, start: '16:30', end: '17:15', capacity: 12, waitlistCapacity: 0, feeMode: 'members_free' as const,
    priceCents: 0, memberPriceCents: 0, nonMemberPriceCents: 0, cancelled: false,
    program: 'goninja', capacityDefaulted: false,
  });
  const school: SchoolExport = {
    locationId: 'goninjaW',
    schedule: [
      open('2026-12-26'), open('2026-12-27'), open('2026-12-28'),
      klass('2026-12-26'), klass('2026-12-27'), klass('2026-12-28'), klass('2026-12-29'),
    ],
    bookings: [
      {
        personId: 'person-host', session: 'Birthday Party Available for Booking', date: '2026-12-27', time: '13:00',
        status: 'booked', bookedAt: '', csvSchool: '', mismatch: false, sessionId: 'party-open',
      },
      {
        personId: 'person-member', session: 'Renamed Saturday Party', date: '2026-12-28', time: '13:00',
        status: 'booked', bookedAt: '', csvSchool: '', mismatch: false, sessionId: 'party-open',
      },
      {
        personId: 'person-member', session: 'Ninja Movement', date: '2026-12-28', time: '16:30',
        status: 'booked', bookedAt: '', csvSchool: '', mismatch: false, sessionId: 'class-recur',
      },
      {
        personId: 'person-host', session: 'Ninja Movement', date: '2026-12-30', time: '16:30',
        status: 'booked', bookedAt: '', csvSchool: '', mismatch: false, sessionId: 'class-recur',
      },
    ],
    bookingRejected: 0,
    payments: [],
    roster: [],
  };
  const plan = planRegistrations({
    batch: 'regs_recur',
    schools: [school],
    overrides: new Map(),
    testPasses: [],
    context: {
      members: [
        { personId: 'person-host', crmId: MEMBER, familyId: FAM_M, locationId: 'goninjaW' },
        { personId: 'person-member', crmId: SIB_A, familyId: FAM_S, locationId: 'goninjaW' },
      ],
      leads: [],
      payments: [],
      packages: [{ id: '00000000-0000-4000-8000-0000000000d1', locationId: 'goninjaW', priceCents: 29900 }],
    },
  });
  assert.equal(plan.events.length, 3);
  assert.deepEqual(plan.events.map(row => row.startsOn).sort(), ['2026-12-26', '2026-12-27', '2026-12-28']);
  assert.equal(new Set(plan.events.map(row => row.key)).size, 3);
  assert.equal(plan.offers.length, 3);
  assert.equal(plan.sessions.length, 4);
  assert.equal(plan.templates.length, 1);
  assert.equal(plan.registrations.length, 2);
  assert.deepEqual(plan.registrations.map(row => row.startsOn).sort(), ['2026-12-27', '2026-12-28']);
  assert.equal(plan.registrations.every(row => row.sessionRef === 'party-open'), true);
  assert.equal(plan.bookings.length, 1);
  assert.equal(plan.bookings[0].occurrenceOn, '2026-12-28');
  assert.equal(plan.bookings[0].sessionRef, 'class-recur');
  assert.equal(plan.rowExceptions.some(row => row.reason === 'session_not_in_schedule'), true);
  assert.equal(plan.events.find(row => row.startsOn === '2026-12-27')?.registered, 1);
  assert.equal(plan.events.find(row => row.startsOn === '2026-12-28')?.registered, 1);
  assert.equal(plan.events.find(row => row.startsOn === '2026-12-26')?.registered, 0);

  const first = diffAgainstExisting(plan, emptySnapshot());
  const snap = commitDiff(emptySnapshot(), first);
  const second = diffAgainstExisting(plan, snap);
  assert.equal(second.counts.inserted, 0);
  assert.equal(second.counts.updated, 0);
  assert.equal(statementsFor(plan, second).length, 0);
  const sql = statementsFor(plan, first).map(row => row.sql).join('\n');
  assert.match(sql, /on conflict \(location_id, gymdesk_session_ref, starts_on, start_time\)/);
  assert.match(sql, /on conflict \(location_id, gymdesk_session_ref, occurrence_on, starts_at\)/);
  assert.match(sql, /e\.starts_on = \$17::date and e\.start_time = \$18/);
  assert.match(sql, /s\.occurrence_on = \$13::date/);
  assert.equal(/\binsert into charges\b/i.test(sql), false);
  assert.equal(/\binsert into outbound_message_log\b/i.test(sql), false);
});

test('a recurring session id does not fall back to another date', () => {
  const plan = planRegistrations({
    batch: 'regs_recur_miss',
    schools: [{
      locationId: 'goninjaW',
      schedule: [
        {
          sessionRef: 'party-open', scheduleId: '', name: 'Birthday Party Available for Booking', instructor: '',
          date: '2026-12-26', start: '13:00', end: '15:00', capacity: 12, waitlistCapacity: 0,
          feeMode: 'charge_everyone', priceCents: 0, memberPriceCents: 0, nonMemberPriceCents: 0,
          cancelled: false, program: 'goninja', capacityDefaulted: false,
        },
        {
          sessionRef: 'party-open', scheduleId: '', name: 'Birthday Party Available for Booking', instructor: '',
          date: '2026-12-27', start: '13:00', end: '15:00', capacity: 12, waitlistCapacity: 0,
          feeMode: 'charge_everyone', priceCents: 0, memberPriceCents: 0, nonMemberPriceCents: 0,
          cancelled: false, program: 'goninja', capacityDefaulted: false,
        },
      ],
      bookings: [{
        personId: 'person-host', session: 'Missing Party Name', date: '2026-12-29', time: '13:00',
        status: 'booked', bookedAt: '', csvSchool: '', mismatch: false, sessionId: 'party-open',
      }],
      bookingRejected: 0,
      payments: [],
      roster: [],
    }],
    overrides: new Map(),
    testPasses: [],
    context: {
      members: [{ personId: 'person-host', crmId: MEMBER, familyId: FAM_M, locationId: 'goninjaW' }],
      leads: [],
      payments: [],
    },
  });
  assert.equal(plan.events.length, 2);
  assert.equal(plan.registrations.length, 0);
  assert.equal(plan.rowExceptions[0]?.reason, 'session_not_in_schedule');
  assert.equal(plan.rowExceptions[0]?.sessionId, 'party-open');
});

test('migration 153 keys imported sessions by occurrence', async () => {
  const sql = await readFile(join(root, '../migrations/153_registrations_occurrence_unique.sql'), 'utf8');
  assert.match(sql, /ywyvprxxtbosdfsydhrg/);
  assert.match(sql, /xxyndswrierztzdbjvrd/);
  assert.match(sql, /drop index if exists events_gymdesk_session_ref_uidx/);
  assert.match(sql, /drop index if exists class_sessions_gymdesk_session_ref_uidx/);
  assert.match(sql, /location_id, gymdesk_session_ref, starts_on, start_time/);
  assert.match(sql, /location_id, gymdesk_session_ref, occurrence_on, starts_at/);
  assert.equal(/\bdelete\s+from\b/i.test(sql), false);
  assert.equal(/\bdrop\s+table\b/i.test(sql), false);
});

test('migration 146 only adds the website-signup member tags', async () => {
  const sql = await readFile(join(root, '../migrations/146_website_signup_members.sql'), 'utf8');
  assert.match(sql, /gymdesk_website_signup/);
  assert.match(sql, /import_batch/);
  assert.equal(/\bdelete\s+from\b/i.test(sql), false);
  assert.equal(/\bdrop\s+table\b/i.test(sql), false);
});

const MEMBER_SCHEDULE = 'session_id,name,date,start_time\ns-1,Sparring Hour,2026-12-28,16:30\n';
const MEMBER_BOOKING_HEADER = 'School,Session,Date,Time,Instructor,Member ID,Lead ID,Booked On,Checked In,Source,Status,Type\n';

async function writeMemberSchool(rootDir: string, locationId: string, files: Record<string, string>): Promise<void> {
  const dir = join(rootDir, locationId);
  await mkdir(dir, { recursive: true });
  const all: Record<string, string> = {
    'schedule.csv': MEMBER_SCHEDULE,
    'bookings-upcoming.csv': MEMBER_BOOKING_HEADER,
    ...files,
  };
  for (const [name, text] of Object.entries(all)) {
    await writeFile(join(dir, name), text.endsWith('\n') ? text : `${text}\n`);
  }
}

test('split member exports load without members.csv', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'regs-split-members-'));
  try {
    await writeMemberSchool(dir, 'verona', {
      'members-active.csv': [
        'Member ID,First Name,Last Name,Email,Status,Type',
        'person-active,Casey,Sample,casey.sample@example.test,Active,Member',
        'person-dup,Pat,Sample,,Active,Member',
      ].join('\n'),
      'members-website-signups.csv': [
        'Member ID,First Name,Last Name,Email,Status,Type,Guardian First Name,Guardian Last Name,DOB,Age',
        'person-web,Quinn,Sample,quinn.sample@example.test,Website Signup,Member,Riley,Sample,2018-04-02,7',
        'person-dup,Pat,Sample,pat.sample@example.test,Website Signup,Member,Jordan,Sample,2016-03-01,9',
      ].join('\n'),
      'members-frozen.csv': [
        'Member ID,First Name,Last Name,Status,Type',
        'person-frozen,Avery,Sample,Frozen,Member',
      ].join('\n'),
      'members-canceled-former.csv': [
        'Member ID,First Name,Last Name,Status,Type',
        'person-former,Rowan,Sample,Canceled,Member',
      ].join('\n'),
      'memberships.csv': 'Member ID,First Name\nperson-ignore,Nope\n',
      'bookings-upcoming.csv': [
        MEMBER_BOOKING_HEADER.trimEnd(),
        ',Sparring Hour,12/28/2026,4:30 PM,,person-web,,12/20/2026,No,Member,Booked,Member',
      ].join('\n'),
    });
    const bundle = await readExportDir(dir, 'verona');
    const roster = bundle.schools[0].roster;
    assert.deepEqual(roster.map(row => row.personId).sort(), [
      'person-active', 'person-dup', 'person-former', 'person-frozen', 'person-web',
    ]);
    assert.equal(roster.find(row => row.personId === 'person-active')?.role, 'member');
    assert.equal(roster.find(row => row.personId === 'person-active')?.email, 'casey.sample@example.test');
    const dup = roster.find(row => row.personId === 'person-dup');
    assert.equal(dup?.role, 'member');
    assert.equal(dup?.status, 'Active');
    assert.equal(dup?.email, 'pat.sample@example.test');
    assert.equal(dup?.guardianName.includes('Jordan'), false);
    const web = roster.find(row => row.personId === 'person-web');
    assert.equal(web?.role, 'visitor');
    assert.equal(web?.status, 'Website Signup');
    assert.equal(web?.dob, '2018-04-02');
    assert.equal(web?.guardianName.includes('Riley'), true);
    const plan = planRegistrations({
      batch: 'regs_split_members',
      schools: bundle.schools,
      overrides: bundle.overrides,
      testPasses: bundle.testPasses,
      context: { members: [], leads: [], payments: [] },
    });
    assert.equal(plan.rowExceptions.some(row => row.reason === 'person_not_found'), false);
    assert.equal(plan.members.length, 1);
    assert.equal(plan.members[0].personId, 'person-web');
    assert.equal(plan.members[0].firstName, 'Quinn');
    assert.equal(plan.members[0].birthDate, '2018-04-02');
    assert.equal(plan.members[0].source, 'gymdesk_website_signup');
    assert.equal(publicReport(plan, null).membersCreated, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a member id in members.csv and a split file keeps the richest active row', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'regs-both-members-'));
  try {
    await writeMemberSchool(dir, 'waunakee', {
      'members.csv': [
        'person_id,family_key,first_name,last_name,email,status',
        'person-thin,fam-thin,Casey,Sample,casey.sample@example.test,Active',
        'person-full,fam-full,Sam,Sample,,Active',
        'person-closed,,Rowan,Sample,,Active',
        'person-web,fam-web,Quinn,Sample,,Website Signup',
      ].join('\n'),
      'members-active.csv': [
        'Member ID,First Name,Last Name,Email,Status,Type,Guardian First Name,Guardian Last Name,DOB',
        'person-thin,Casey,Sample,,Active,Member,,,',
        'person-full,Sam,Sample,sam.sample@example.test,Active,Member,Alex,Sample,2017-05-01',
      ].join('\n'),
      'members-website-signups.csv': [
        'Member ID,First Name,Last Name,Email,Status,Type,Guardian First Name,Guardian Last Name,DOB,Age',
        'person-web,Quinn,Sample,quinn.sample@example.test,Website Signup,Member,Riley,Sample,2018-04-02,7',
        'person-thin,Casey,Sample,thin.web@example.test,Website Signup,Member,Jordan,Sample,2016-01-01,9',
      ].join('\n'),
      'members-canceled.csv': [
        'Member ID,First Name,Last Name,Email,Status,Type,Guardian First Name',
        'person-closed,Rowan,Sample,rowan.sample@example.test,Canceled,Member,Jordan',
      ].join('\n'),
      'bookings-upcoming.csv': [
        MEMBER_BOOKING_HEADER.trimEnd(),
        ',Sparring Hour,12/28/2026,4:30 PM,,person-web,,12/20/2026,No,Member,Booked,Member',
      ].join('\n'),
    });
    const bundle = await readExportDir(dir, 'waunakee');
    const roster = bundle.schools[0].roster;
    assert.equal(new Set(roster.map(row => row.personId)).size, roster.length);
    assert.deepEqual(roster.map(row => row.personId).sort(), ['person-closed', 'person-full', 'person-thin', 'person-web']);
    const thin = roster.find(row => row.personId === 'person-thin');
    assert.equal(thin?.role, 'member');
    assert.equal(thin?.status, 'Active');
    assert.equal(thin?.email, 'casey.sample@example.test');
    assert.equal(thin?.familyKey, 'fam-thin');
    assert.equal(thin?.dob, '2016-01-01');
    const full = roster.find(row => row.personId === 'person-full');
    assert.equal(full?.role, 'member');
    assert.equal(full?.status, 'Active');
    assert.equal(full?.email, 'sam.sample@example.test');
    assert.equal(full?.familyKey, 'fam-full');
    assert.equal(full?.guardianName.includes('Alex'), true);
    assert.equal(full?.dob, '2017-05-01');
    const closed = roster.find(row => row.personId === 'person-closed');
    assert.equal(closed?.role, 'member');
    assert.equal(closed?.status, 'Active');
    assert.equal(closed?.email, 'rowan.sample@example.test');
    assert.equal(closed?.guardianName.includes('Jordan'), false);
    const web = roster.find(row => row.personId === 'person-web');
    assert.equal(web?.role, 'visitor');
    assert.equal(web?.status, 'Website Signup');
    assert.equal(web?.email, 'quinn.sample@example.test');
    assert.equal(web?.familyKey, 'fam-web');
    assert.equal(web?.dob, '2018-04-02');
    const plan = planRegistrations({
      batch: 'regs_both_members',
      schools: bundle.schools,
      overrides: bundle.overrides,
      testPasses: bundle.testPasses,
      context: { members: [], leads: [], payments: [] },
    });
    assert.equal(plan.rowExceptions.some(row => row.reason === 'person_not_found'), false);
    assert.equal(publicReport(plan, null).membersCreated, 1);
    assert.equal(plan.members[0].birthDate, '2018-04-02');
    assert.equal(plan.members[0].guardianFirst, 'Riley');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a card-like cell in a split member file stops the import', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'regs-member-card-'));
  try {
    const card = ['4111', '1111', '1111', '1111'].join('');
    await writeMemberSchool(dir, 'verona', {
      'members.csv': 'person_id,first_name,last_name,status\nperson-active,Casey,Sample,Active\n',
      'members-active.csv': 'Member ID,First Name,Last Name,Status,Type\nperson-live,Casey,Sample,Active,Member\n',
      'members-frozen.csv': `Member ID,First Name,Notes\nperson-frozen,Casey,${card}\n`,
    });
    await assert.rejects(
      () => readExportDir(dir, 'verona'),
      (err: unknown) => err instanceof CrmError && err.code === 'card_not_allowed',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
