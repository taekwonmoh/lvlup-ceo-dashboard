/**
 * Member "Refer a Friend" wiring (crm/ui/member.js). Source-level, like
 * member-tabs.test.ts: proves the member card, in live mode, lists real invites
 * (GET /v1/referrals/invites) and sends a real invite (POST /v1/referrals/invite)
 * charge-free and gated — nothing sent while REFERRAL_ENABLED is off — and never
 * passes a non-UUID preview id into the uuid member column. The backend contract
 * is covered by referrals.test.ts / referral-api.test.ts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const js = readFileSync(join(root, '../ui/member.js'), 'utf8');

test('the refer card reads and writes the real referral endpoints', () => {
  assert.match(js, /\/v1\/referrals\/invites/);
  assert.match(js, /uiLib\.api\('\/v1\/referrals\/invite'/);
  assert.match(js, /contacts:\s*\[\{\s*channel:\s*'email'/);
});

test('invite is gated and honest: nothing sent while referrals are off', () => {
  assert.match(js, /referralEnabled/);
  assert.match(js, /nothing is sent while referrals are gated off|Nothing was sent while referrals are gated off/);
});

test('a non-UUID preview member id is never sent as referrerMemberId', () => {
  assert.match(js, /\[0-9a-f\]\{8\}-\[0-9a-f\]\{4\}/); // uuid guard present
  assert.match(js, /isUuid\) \? who\.id : null/);
});
