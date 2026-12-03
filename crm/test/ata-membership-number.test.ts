/**
 * ATA (American Taekwondo Association) membership number on the member profile.
 * DB-free and network-free: the profile read/write handlers (getMemberAta /
 * setMemberAta) run against an injected in-memory pg mock.
 *
 * Proves:
 *   - the profile read surfaces the stored number;
 *   - a valid number saves and reads back;
 *   - a malformed number is rejected (bad_ata), with no write;
 *   - an empty value clears the field to NULL;
 *   - staff scope is enforced — a guardian/member actor and a staff without the
 *     member's school are refused;
 *   - an unknown member is refused (404);
 *   - a card/phone-shaped payload is rejected before any write;
 *   - the write touches only members.ata_membership_number — never a
 *     signature/charge/gateway path.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getMemberAta, setMemberAta } from '../src/profiles.ts';
import type { Actor } from '../src/auth.ts';
import type { Sql } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

type Row = Record<string, any>;

const M1 = '00000000-0000-4000-8000-000000000001'; // a waunakee member
const FAM1 = '00000000-0000-4000-8000-0000000f0001'; // M1's household
const UNKNOWN = '00000000-0000-4000-8000-0000000000ff'; // valid uuid, not in the table

/** Any SQL that writes a table other than this field, or smells like a charge/gateway. */
function forbiddenWrites(seenSql: string[]): string[] {
  return seenSql.filter(s => {
    const q = s.toLowerCase().trim();
    if (!/^(insert|update|delete)\b/.test(q)) return false;
    // the only write we allow is the single-column member update
    return !(/^update\s+members\s+set\s+ata_membership_number/.test(q));
  });
}
function chargeMarkers(seenSql: string[]): boolean {
  return seenSql.some(s => /authorize|gateway|charge|refundtransaction|intuit|waiver_signatures/i.test(s));
}

function makeMock(seed: { ata?: string | null } = {}) {
  const members: Record<string, Row> = {
    [M1]: {
      id: M1,
      family_id: FAM1,
      location_id: 'waunakee',
      status: 'active',
      custom_status_id: null,
      photo_storage_path: null,
      ata_membership_number: seed.ata ?? null,
    },
  };
  const seenSql: string[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase();
    const id = String(params[0]);
    if (q.startsWith('update') && q.includes('ata_membership_number')) {
      const row = members[id];
      if (!row) return { rows: [], rowCount: 0 };
      row.ata_membership_number = params[1] == null ? null : String(params[1]);
      return { rows: [{ id: row.id, ata_membership_number: row.ata_membership_number }], rowCount: 1 };
    }
    if (q.startsWith('select') && q.includes('from members') && q.includes('custom_status_id')) {
      const row = members[id];
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (q.startsWith('select') && q.includes('ata_membership_number') && q.includes('from members')) {
      const row = members[id];
      return { rows: row ? [{ ata_membership_number: row.ata_membership_number }] : [], rowCount: row ? 1 : 0 };
    }
    throw new Error('unexpected sql: ' + sql);
  };
  return { pool: { query } as unknown as Sql, members, seenSql };
}

function admin(): Actor {
  return { role: 'admin', email: 'mike@lvlupma.com', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}
function staffAt(locs: string[]): Actor {
  return { role: 'staff', email: 'lead@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}
function guardian(): Actor {
  return { role: 'guardian', email: 'parent@example.com', locationIds: [], familyIds: [FAM1], memberId: null, canFinance: false, exp: 9999999999 };
}
function memberActor(): Actor {
  return { role: 'member', email: 'kid@example.com', locationIds: [], familyIds: [FAM1], memberId: M1, canFinance: false, exp: 9999999999 };
}

test('profile read surfaces the stored ATA number', async () => {
  const mock = makeMock({ ata: 'ATA-123456' });
  const res = await getMemberAta(mock.pool, staffAt(['waunakee']), M1);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { id: M1, ataMembershipNumber: 'ATA-123456' });
  assert.deepEqual(forbiddenWrites(mock.seenSql), []);
});

test('read returns null when the member has no ATA number', async () => {
  const mock = makeMock();
  const res = await getMemberAta(mock.pool, admin(), M1);
  assert.deepEqual(res.body, { id: M1, ataMembershipNumber: null });
});

test('a valid number saves and reads back', async () => {
  const mock = makeMock();
  const res = await setMemberAta(mock.pool, staffAt(['waunakee']), M1, { ataMembershipNumber: ' A1234567 ' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { id: M1, ataMembershipNumber: 'A1234567' }); // trimmed
  assert.equal(mock.members[M1].ata_membership_number, 'A1234567');
  const back = await getMemberAta(mock.pool, staffAt(['waunakee']), M1);
  assert.equal((back.body as any).ataMembershipNumber, 'A1234567');
  assert.deepEqual(forbiddenWrites(mock.seenSql), []);
  assert.equal(chargeMarkers(mock.seenSql), false);
});

test('snake_case key is also accepted', async () => {
  const mock = makeMock();
  const res = await setMemberAta(mock.pool, admin(), M1, { ata_membership_number: 'X9-88' });
  assert.equal((res.body as any).ataMembershipNumber, 'X9-88');
});

test('a malformed number is rejected and nothing is written', async () => {
  for (const bad of ['ab', 'has space', 'bad!char', 'x'.repeat(33), '+15551234567']) {
    const mock = makeMock({ ata: 'KEEP-1' });
    await assert.rejects(
      () => setMemberAta(mock.pool, admin(), M1, { ataMembershipNumber: bad }),
      (e: unknown) => e instanceof CrmError && e.status === 400 && e.code === 'bad_ata',
    );
    assert.equal(mock.members[M1].ata_membership_number, 'KEEP-1'); // untouched
    assert.deepEqual(forbiddenWrites(mock.seenSql), []);
  }
});

test('an empty value clears the field to null', async () => {
  const mock = makeMock({ ata: 'ATA-999' });
  const res = await setMemberAta(mock.pool, admin(), M1, { ataMembershipNumber: '   ' });
  assert.deepEqual(res.body, { id: M1, ataMembershipNumber: null });
  assert.equal(mock.members[M1].ata_membership_number, null);

  // explicit null clears too
  const mock2 = makeMock({ ata: 'ATA-999' });
  const res2 = await setMemberAta(mock2.pool, admin(), M1, { ataMembershipNumber: null });
  assert.equal((res2.body as any).ataMembershipNumber, null);
});

test('a missing field is a 400 (not a silent clear)', async () => {
  const mock = makeMock({ ata: 'ATA-999' });
  await assert.rejects(
    () => setMemberAta(mock.pool, admin(), M1, {}),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_ata',
  );
  assert.equal(mock.members[M1].ata_membership_number, 'ATA-999');
});

test('a card/phone payload is rejected before any write', async () => {
  const mock = makeMock({ ata: 'KEEP-1' });
  await assert.rejects(
    () => setMemberAta(mock.pool, admin(), M1, { ataMembershipNumber: 'OK-1', cardNumber: '4111111111111111' }),
    (e: unknown) => e instanceof CrmError && e.code === 'card_not_allowed',
  );
  assert.equal(mock.members[M1].ata_membership_number, 'KEEP-1');
  assert.deepEqual(forbiddenWrites(mock.seenSql), []);
});

test('staff scope: a guardian and a member actor are refused', async () => {
  for (const actor of [guardian(), memberActor()]) {
    const readMock = makeMock({ ata: 'ATA-1' });
    await assert.rejects(
      () => getMemberAta(readMock.pool, actor, M1),
      (e: unknown) => e instanceof CrmError && e.status === 403,
    );
    const writeMock = makeMock();
    await assert.rejects(
      () => setMemberAta(writeMock.pool, actor, M1, { ataMembershipNumber: 'A1234' }),
      (e: unknown) => e instanceof CrmError && e.status === 403,
    );
    assert.equal(writeMock.members[M1].ata_membership_number, null);
  }
});

test('staff scope: staff without the member\'s school are refused (404)', async () => {
  const mock = makeMock();
  await assert.rejects(
    () => setMemberAta(mock.pool, staffAt(['verona']), M1, { ataMembershipNumber: 'A1234' }),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
  await assert.rejects(
    () => getMemberAta(mock.pool, staffAt(['verona']), M1),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
  assert.equal(mock.members[M1].ata_membership_number, null);
});

test('an unknown member is refused (404)', async () => {
  const mock = makeMock();
  await assert.rejects(
    () => setMemberAta(mock.pool, admin(), UNKNOWN, { ataMembershipNumber: 'A1234' }),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
  await assert.rejects(
    () => getMemberAta(mock.pool, admin(), UNKNOWN),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

test('an anonymous actor is refused (401)', async () => {
  const mock = makeMock();
  await assert.rejects(
    () => getMemberAta(mock.pool, null, M1),
    (e: unknown) => e instanceof CrmError && e.status === 401,
  );
  await assert.rejects(
    () => setMemberAta(mock.pool, null, M1, { ataMembershipNumber: 'A1234' }),
    (e: unknown) => e instanceof CrmError && e.status === 401,
  );
});
