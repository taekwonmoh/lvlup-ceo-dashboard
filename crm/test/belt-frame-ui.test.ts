/** Photo frames follow the belt. A black belt is black, never gold. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ANA, full, ok, PROFILE } from './live-desk-fixtures.ts';
import { openDesk, type Reply, type Sent } from './live-desk-harness.ts';

const css = readFileSync(new URL('../ui/portal.css', import.meta.url), 'utf8');
const drawer = (page: { html: () => string }) => page.html().split('class="drawer"')[1] || '';

function members(rankName: string, beltRank = rankName) {
  return {
    members: [
      { id: ANA, firstName: 'Ana', lastName: 'Alder', locationId: 'waunakee', status: 'active', planName: 'Standard', rankName, beltRank },
    ],
  };
}

async function openRank(rankName: string, beltRank = rankName) {
  const desk = {
    memberId: ANA, familyId: '00000000-0000-4000-8000-0000000000f1', locationId: 'waunakee', canSeeMoney: true, canSeeFamilyHolds: true,
    upcoming: { amountCents: 15900, nextBillOn: '2027-01-05', planName: 'Standard' }, memberships: [], payments: [],
    attendance: [], contacts: [], profile: { ...PROFILE, rank: rankName }, charges: false, sample: false,
    family: { guardians: [], members: [{ id: ANA, firstName: 'Ana', lastName: 'Alder', status: 'active', locationId: 'waunakee' }] },
  };
  return openDesk('#member/' + ANA, full, (call: Sent): Reply | undefined => {
    if (call.path === '/v1/members') return ok(members(rankName, beltRank));
    if (call.path.startsWith('/v1/desk/members/')) return ok(desk);
    return undefined;
  });
}

test('a black belt photo frame is black, with no gold class', () => {
  const frames = [...css.matchAll(/\.belt-black[^{]*\{[^}]*\}/g)].map((row) => row[0]).join('\n');
  assert.match(frames, /background:\s*#111111/);
  assert.doesNotMatch(frames, /#d4a017|#fde68a|#a16207|gold/i);
});

test('a live black belt profile frames the photo in black', async () => {
  const page = await openRank('1st Degree Black Belt');
  const html = drawer(page);
  assert.match(html, /class="avatar belt-black"/);
  assert.doesNotMatch(html, /class="avatar belt-gold"/);
  assert.doesNotMatch(html, /class="avatar belt-rank-gold"/);
});

test('Red / Black uses the same black frame', async () => {
  const page = await openRank('Red / Black');
  assert.match(drawer(page), /class="avatar belt-black"/);
});

test('a color belt with a black stripe is not framed as a black belt', async () => {
  const page = await openRank('White Black Stripe');
  const html = drawer(page);
  assert.doesNotMatch(html, /class="avatar belt-black"/);
  assert.match(html, /class="avatar belt-white"/);
});

test('an orange belt keeps the ordinary frame', async () => {
  const page = await openRank('Orange Belt');
  const html = drawer(page);
  assert.doesNotMatch(html, /class="avatar belt-black"/);
  assert.match(html, /class="avatar belt-gold"/);
});
