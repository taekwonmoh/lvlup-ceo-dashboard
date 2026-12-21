/**
 * Check-in and booking stay closed during a hold unless staff override it.
 * Synthetic ids only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { holdBlocksVisit, membershipFrozenOn, staffOverrideRequested } from '../src/hold-gate.ts';
import type { Sql } from '../src/query.ts';

function db(row: { n: number; checkin_override: boolean }): Sql {
  return {
    async query() {
      return { rows: [row], rowCount: 1 };
    },
  };
}

test('an active hold blocks check-in and booking', async () => {
  const gate = await membershipFrozenOn(db({ n: 1, checkin_override: false }), '00000000-0000-4000-8000-000000000301', '2026-04-10');
  assert.equal(holdBlocksVisit(gate, false), true);
  assert.equal(holdBlocksVisit(gate, true), false);
});

test('a stored check-in override lets the member through', async () => {
  const gate = await membershipFrozenOn(db({ n: 1, checkin_override: true }), '00000000-0000-4000-8000-000000000301', '2026-04-10');
  assert.equal(holdBlocksVisit(gate, false), false);
});

test('no hold does not block', async () => {
  const gate = await membershipFrozenOn(db({ n: 0, checkin_override: false }), '00000000-0000-4000-8000-000000000301', '2026-04-10');
  assert.equal(holdBlocksVisit(gate, false), false);
  assert.equal(staffOverrideRequested({ checkinOverride: true }), true);
  assert.equal(staffOverrideRequested({}), false);
});
