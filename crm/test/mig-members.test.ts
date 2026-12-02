/**
 * mig-members: load active members, households/guardians, and emergency
 * contacts from the GymDesk export into the staging import path.
 *
 * DB-free and network-free. The GymDesk parsers are pure. The loader
 * (`importHouseholdsAndContacts`) writes through an injected client, so these
 * tests drive it with a small in-memory Postgres mock that interprets the exact
 * statements importStaging and the household loader issue. That lets a clean
 * export, an idempotent re-run, a de-duped shared guardian, and a skipped
 * inactive member all be asserted without a real database.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseGuardiansCsv, parseEmergencyContactsCsv } from '../src/gymdesk-export.ts';
import {
  parseStagingImport,
  importStaging,
  importHouseholdsAndContacts,
  type Db,
} from '../src/import-job.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = (name: string) => readFileSync(join(root, 'fixtures', name), 'utf8');

// ---------------------------------------------------------------------------
// In-memory Postgres mock. It keeps just enough state to make importStaging and
// importHouseholdsAndContacts behave: members by firebase_student_key, guardians
// by email, guardian_families links, and member_contacts by gymdesk_ref. The
// `(xmax = 0) as inserted` flag is modeled by "have we seen this key before".
// ---------------------------------------------------------------------------

type MockState = {
  families: Set<string>;
  membersByKey: Map<string, { id: string; familyId: string }>;
  guardiansByEmail: Map<string, string>;
  guardianFamilyLinks: Set<string>;
  contactsByRef: Map<string, string>;
  importRuns: { source: string; summary: unknown }[];
};

function makeDb(): { db: Db; state: MockState } {
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const state: MockState = {
    families: new Set(),
    membersByKey: new Map(),
    guardiansByEmail: new Map(),
    guardianFamilyLinks: new Set(),
    contactsByRef: new Map(),
    importRuns: [],
  };
  const empty = { rows: [] as Record<string, unknown>[], rowCount: 0 };

  const db: Db = {
    async query(sql: string, params: unknown[] = []) {
      const q = sql.toLowerCase();

      // --- household loader -------------------------------------------------
      if (q.includes('from members where firebase_student_key')) {
        const member = state.membersByKey.get(String(params[0]));
        return member
          ? { rows: [{ id: member.id, family_id: member.familyId }], rowCount: 1 }
          : empty;
      }
      if (q.includes('insert into guardians') && q.includes('xmax = 0')) {
        const email = String(params[0]).toLowerCase();
        const existing = state.guardiansByEmail.get(email);
        if (existing) return { rows: [{ id: existing, inserted: false }], rowCount: 1 };
        const id = uuid();
        state.guardiansByEmail.set(email, id);
        return { rows: [{ id, inserted: true }], rowCount: 1 };
      }
      if (q.includes('insert into guardian_families')) {
        const link = `${params[0]}|${params[1]}|${params[2]}`;
        if (state.guardianFamilyLinks.has(link)) return empty;
        state.guardianFamilyLinks.add(link);
        return { rows: [{ family_id: params[0] }], rowCount: 1 };
      }
      if (q.includes('insert into member_contacts')) {
        const ref = String(params[params.length - 1]);
        const existing = state.contactsByRef.get(ref);
        if (existing) return { rows: [{ id: existing, inserted: false }], rowCount: 1 };
        const id = uuid();
        state.contactsByRef.set(ref, id);
        return { rows: [{ id, inserted: true }], rowCount: 1 };
      }

      // --- importStaging ----------------------------------------------------
      if (q.includes('from guardians g') && q.includes('guardian_families')) {
        // "existing payer family for this email" lookup — none pre-exist.
        return empty;
      }
      if (q.includes('insert into families')) {
        const id = uuid();
        state.families.add(id);
        return { rows: [{ id }], rowCount: 1 };
      }
      if (q.includes('insert into members') && q.includes('firebase_student_key')) {
        const id = uuid();
        state.membersByKey.set(String(params[5]), { id, familyId: String(params[0]) });
        return { rows: [{ id }], rowCount: 1 };
      }
      if (q.includes('insert into import_runs')) {
        // source is a SQL literal in the statement, not a bound parameter.
        const source = (sql.match(/values\s*\(\s*'([^']+)'/i) || [])[1] || '';
        state.importRuns.push({ source, summary: params[params.length - 1] });
        return empty;
      }
      // Anything that still asks for an id (plans, memberships) gets a fresh one.
      if (/returning id/.test(q)) return { rows: [{ id: uuid() }], rowCount: 1 };
      return empty;
    },
  };
  return { db, state };
}

async function loadMembers(db: Db) {
  const parsed = parseStagingImport(fixture('gymdesk-members.csv'));
  return importStaging(db, {
    members: parsed.members,
    profiles: [],
    holds: [],
    waivers: [],
    rejected: parsed.rejected,
  });
}

// ---------------------------------------------------------------------------

test('a clean export loads members, households, guardians and emergency contacts', async () => {
  const { db, state } = makeDb();
  const members = await loadMembers(db);
  // Three active members import; the inactive student is out of scope.
  assert.equal(members.members, 3);
  assert.equal(state.membersByKey.has('gymdesk_10000001'), true);
  assert.equal(state.membersByKey.has('gymdesk_10000004'), false);

  const guardians = parseGuardiansCsv(fixture('gymdesk-guardians.csv')).rows;
  const contacts = parseEmergencyContactsCsv(fixture('gymdesk-emergency-contacts.csv')).rows;
  const result = await importHouseholdsAndContacts(db, { guardians, emergencyContacts: contacts });

  // Jordan (primary, two students in two families), Morgan (primary) and
  // Taylor (secondary) all attach; Quinn's only student is inactive -> skipped.
  assert.equal(result.guardiansInserted, 3);
  assert.equal(result.guardiansSkipped, 1);
  assert.equal(result.guardiansDeduped, 0);
  // Jordan -> 2 family links, Morgan -> 1, Taylor -> 1.
  assert.equal(result.guardianFamilyLinks, 4);

  const jordan = result.guardianOutcomes.find(g => g.name === 'Jordan Sample');
  assert.equal(jordan?.outcome, 'inserted');
  assert.equal(jordan?.familyCount, 2); // one guardian row spanning two families
  assert.equal(result.guardianOutcomes.find(g => g.householdId === 'H-70003')?.outcome, 'skipped');

  // Three emergency contacts for active students; the one on the inactive
  // student is skipped, not an error.
  assert.equal(result.contactsInserted, 3);
  assert.equal(result.contactsSkipped, 1);
  assert.equal(result.contactOutcomes.find(c => c.memberId === '10000004')?.reason, 'member_not_imported');

  // Exactly one guardian row per distinct guardian (Jordan not duplicated).
  const guardianRows = [...state.guardiansByEmail.keys()];
  assert.equal(guardianRows.filter(e => e === 'jordan.sample@example.test').length, 1);
  assert.equal(state.contactsByRef.size, 3);
  // A durable per-entity record was written for mig-validate.
  assert.ok(state.importRuns.some(r => r.source === 'gymdesk-members-contacts'));
});

test('a second run of the same export is idempotent', async () => {
  const { db, state } = makeDb();
  await loadMembers(db);
  const guardians = parseGuardiansCsv(fixture('gymdesk-guardians.csv')).rows;
  const contacts = parseEmergencyContactsCsv(fixture('gymdesk-emergency-contacts.csv')).rows;

  const first = await importHouseholdsAndContacts(db, { guardians, emergencyContacts: contacts });
  const guardianRowsAfterFirst = state.guardiansByEmail.size;
  const contactRowsAfterFirst = state.contactsByRef.size;
  const linksAfterFirst = state.guardianFamilyLinks.size;

  const second = await importHouseholdsAndContacts(db, { guardians, emergencyContacts: contacts });

  // Nothing new on the re-run: updates, not inserts, and no extra links/rows.
  assert.equal(second.guardiansInserted, 0);
  assert.equal(second.guardiansUpdated, 3);
  assert.equal(second.guardianFamilyLinks, 0);
  assert.equal(second.contactsInserted, 0);
  assert.equal(second.contactsUpdated, 3);
  assert.equal(second.contactsSkipped, 1);
  assert.equal(state.guardiansByEmail.size, guardianRowsAfterFirst);
  assert.equal(state.contactsByRef.size, contactRowsAfterFirst);
  assert.equal(state.guardianFamilyLinks.size, linksAfterFirst);
  // The first run did the inserting.
  assert.equal(first.guardiansInserted, 3);
});

test('a guardian shared across students de-dupes to one row', async () => {
  const { db, state } = makeDb();
  await loadMembers(db);

  // A family inbox: two guardian export rows carrying the same email, each on a
  // different (active) student in a different family.
  const sharedCsv = [
    'household_id,first_name,last_name,email,phone,relationship,is_primary,location,member_ids',
    'H-80001,Pat,Shared,family.inbox@example.test,6085550190,parent,yes,Waunakee,10000001',
    'H-80002,Sam,Shared,family.inbox@example.test,6085550190,parent,yes,Waunakee,10000003',
  ].join('\n');
  const guardians = parseGuardiansCsv(sharedCsv).rows;
  assert.equal(guardians.length, 2);

  const result = await importHouseholdsAndContacts(db, { guardians, emergencyContacts: [] });

  // One guardian row, the second occurrence is reported deduped, but both
  // families are still linked to that single guardian.
  assert.equal(result.guardiansInserted, 1);
  assert.equal(result.guardiansDeduped, 1);
  // This loader call created two family links to the single shared guardian.
  assert.equal(result.guardianFamilyLinks, 2);
  // Only one guardian row exists for the shared inbox.
  assert.equal(state.guardiansByEmail.size, 1);
});

test('malformed and empty rows are rejected by the parser, not crashed on', async () => {
  const messy = [
    'household_id,first_name,last_name,email,phone,relationship,is_primary,location,member_ids',
    ',Nobody,Home,no.household@example.test,6085550200,parent,yes,Waunakee,10000001', // blank household id
    'H-90001,,,,,,yes,Waunakee,10000001',                                            // no name, no contact
    'H-90002,Real,Guardian,real@example.test,6085550201,parent,yes,Waunakee,10000001',
  ].join('\n');
  const parsed = parseGuardiansCsv(messy);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.rejected.length, 2);
  assert.deepEqual(parsed.rejected.map(r => r.reason).sort(), ['missing_id', 'missing_name']);

  const { db } = makeDb();
  await loadMembers(db);
  // Only the well-formed row reaches the loader; it does not throw.
  const result = await importHouseholdsAndContacts(db, { guardians: parsed.rows, emergencyContacts: [] });
  assert.equal(result.guardiansInserted, 1);

  // An entirely empty export is a no-op, not a crash.
  const emptyResult = await importHouseholdsAndContacts(db, { guardians: [], emergencyContacts: [] });
  assert.equal(emptyResult.guardiansInserted, 0);
  assert.equal(emptyResult.contactsInserted, 0);
});

test('guardian and contact locations map to canonical ids', () => {
  const guardians = parseGuardiansCsv(fixture('gymdesk-guardians.csv')).rows;
  const byHousehold = new Map(guardians.map(g => [g.householdId, g]));
  assert.equal(byHousehold.get('H-70001')?.locationId, 'waunakee');
  assert.equal(byHousehold.get('H-70002')?.locationId, 'verona');
  assert.equal(byHousehold.get('H-70003')?.locationId, 'eastmad'); // "East Madison" -> eastmad, never eastmadison
});
