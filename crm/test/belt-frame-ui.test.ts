/** Photo frames follow the belt. A black belt is black, never gold, and a
 * black belt of the 1st to 5th degree shows one gold bar per degree on that frame. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ANA, full, ok, PROFILE } from './live-desk-fixtures.ts';
import { openDesk, type Reply, type Sent } from './live-desk-harness.ts';

await import(new URL('../ui/belt-frame.js', import.meta.url).href);
const framesApi = (globalThis as unknown as { CrmBeltFrame: {
  blackBeltRank: (row: Record<string, unknown>) => boolean;
  beltFrame: (row: Record<string, unknown>) => string;
  blackBeltDegree: (row: Record<string, unknown>) => number;
  degreeBarsHtml: (row: Record<string, unknown>) => string;
} }).CrmBeltFrame;

const css = readFileSync(new URL('../ui/portal.css', import.meta.url), 'utf8');
const drawer = (page: { html: () => string }) => page.html().split('class="drawer"')[1] || '';
const bars = (html: string) => {
  const hit = html.match(/<span class="degree-bars" data-degree="(\d+)"[^>]*>(.*?)<\/span>/);
  if (!hit) return 0;
  return (hit[2].match(/<i><\/i>/g) || []).length;
};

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

test('degree bars are gold, drawn on the black ring', () => {
  for (const degree of [1, 2, 3, 4, 5]) assert.match(css, new RegExp(`\\.degree-bars\\[data-degree="${degree}"\\] \\{ background: conic-gradient\\([^\\n]*#f7c948`));
  assert.match(css, /\.avatar \.degree-bars \{[^}]*inset: 0; border-radius: 50%/);
});

test('degree count follows the rank, including recommended and decided names', () => {
  assert.equal(framesApi.blackBeltDegree({ rankName: '1st Degree Black Belt' }), 1);
  assert.equal(framesApi.blackBeltDegree({ rankName: '3rd Degree Black Belt' }), 3);
  assert.equal(framesApi.blackBeltDegree({ rankName: '5th Degree Black Belt' }), 5);
  assert.equal(framesApi.blackBeltDegree({ rankName: '3rd Degree Black Belt - R' }), 3);
  assert.equal(framesApi.blackBeltDegree({ rankName: '3rd Degree Black Belt Recommended' }), 3);
  assert.equal(framesApi.blackBeltDegree({ rankName: '2nd Degree Black Belt Decided' }), 2);
  assert.equal(framesApi.blackBeltDegree({ rankKey: 'bb5', rankName: 'Black' }), 5);
  assert.equal(framesApi.blackBeltDegree({ rankName: 'Red / Black' }), 0);
  assert.equal(framesApi.blackBeltDegree({ rankName: 'Orange Belt' }), 0);
  assert.equal(framesApi.beltFrame({ rankName: 'Orange Belt' }), 'belt-gold');
  assert.equal((framesApi.degreeBarsHtml({ rankName: '5th Degree Black Belt' }).match(/<i><\/i>/g) || []).length, 5);
  assert.equal(framesApi.degreeBarsHtml({ rankName: '6th Degree Black Belt' }), '');
  assert.equal((framesApi.degreeBarsHtml({ rankName: '2nd Degree Black Belt' }).match(/<i><\/i>/g) || []).length, 2);
});

test('a live black belt profile frames the photo in black', async () => {
  const page = await openRank('1st Degree Black Belt');
  const html = drawer(page);
  assert.match(html, /class="avatar belt-black"/);
  assert.doesNotMatch(html, /class="avatar belt-gold"/);
  assert.doesNotMatch(html, /class="avatar belt-rank-gold"/);
  assert.equal(bars(html), 1);
});

test('a live 3rd degree profile shows three degree stripes', async () => {
  const page = await openRank('3rd Degree Black Belt');
  const html = drawer(page);
  assert.match(html, /class="avatar belt-black"/);
  assert.equal(bars(html), 3);
});

test('a live 5th degree profile shows five degree bars', async () => {
  const page = await openRank('5th Degree Black Belt');
  const html = drawer(page);
  assert.match(html, /class="avatar belt-black"/);
  assert.equal(bars(html), 5);
});

test('a recommended black belt keeps the degree stripe count', async () => {
  const page = await openRank('3rd Degree Black Belt - R');
  const html = drawer(page);
  assert.match(html, /class="avatar belt-black"/);
  assert.equal(bars(html), 3);
});

test('Red / Black uses the same black frame and no degree stripes', async () => {
  const page = await openRank('Red / Black');
  const html = drawer(page);
  assert.match(html, /class="avatar belt-black"/);
  assert.equal(bars(html), 0);
});

test('a color belt with a black stripe is not framed as a black belt', async () => {
  const page = await openRank('White Black Stripe');
  const html = drawer(page);
  assert.doesNotMatch(html, /class="avatar belt-black"/);
  assert.match(html, /class="avatar belt-white"/);
  assert.equal(bars(html), 0);
});

test('an orange belt keeps the ordinary frame', async () => {
  const page = await openRank('Orange Belt');
  const html = drawer(page);
  assert.doesNotMatch(html, /class="avatar belt-black"/);
  assert.match(html, /class="avatar belt-gold"/);
  assert.equal(bars(html), 0);
});
