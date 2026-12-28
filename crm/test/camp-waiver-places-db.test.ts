/**
 * Each Go Ninja location is another company with its own waiver, so a signature counts only for the
 * dates at that location. A free credit is good at both, so one child can need both. Invented families.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { allowRefunds, pool } from './money-desk.ts';
import {
  ask, attention, buyer, clearCamps, closeCamps, code, day, family, familyCode, front, kid, later, night, openCamps, otherLead, owner, pay, roster, rowOf, settleAll, STAFF, takeOff,
} from './camps-desk.ts';

before(() => openCamps('crm_camp_waiver_places'));
after(closeCamps);
beforeEach(async () => { await clearCamps(); await allowRefunds(); });

const TEXT = { goninjaW: 'The invented waiver of the first company. '.repeat(8), goninjaV: 'The invented waiver of the second company. '.repeat(8) };
const saveWaiver = async (locationId: 'goninjaW' | 'goninjaV') => (await ask(owner, 'PUT', `${STAFF}/booking`, { locationId, waiverText: TEXT[locationId] })).body.waiverVersion as string;
const press = (link: string, body: Record<string, unknown>) => family(link, '/waiver', { signerName: 'Jordan Sample', agreed: true, ...body });

/** Two children of one family paid for a Waunakee night with the waiver signed. Riley got a free credit for it. */
async function signedThere(over: Record<string, unknown> = {}) {
  const version = await saveWaiver('goninjaW'), from = await night(200, { name: 'Waunakee night' });
  const paid = await pay({ children: [kid([from]), kid([from], { ref: 'b', first: 'Avery' })], waiver: { version, signerName: 'Jordan Sample', agreed: true }, ...over });
  assert.equal(paid.status, 200, JSON.stringify(paid.body.error));
  settleAll();
  await later(from, 20);
  await takeOff(from);
  const link = familyCode(paid), credit = (await family(link)).body.children[0].places[0].credit.id as string;
  return { from, link, credit, version };
}

test('a waiver signed for Waunakee is not a waiver for Verona: the private page asks for that one, and the list says it is missing', async () => {
  const { from, link, credit, version } = await signedThere(), other = await saveWaiver('goninjaV');
  const verona = await night(400, { locationId: 'goninjaV', name: 'Verona night' });
  const before = (await family(link)).body;
  assert.deepEqual([before.waivers, before.children.map((child: any) => child.missing)], [[], [[], []]], 'nothing is needed yet');

  const page = (await family(link, `/credits/${credit}`, { sessionId: verona })).body, [riley, avery] = page.children;
  assert.deepEqual(page.waivers.map((one: any) => [one.locationId, one.school, one.version, one.text, one.children]), [['goninjaV', 'Verona', other, TEXT.goninjaV.trim(), ['Riley']]]);
  assert.deepEqual([page.waiver.version, riley.waiver, riley.missing, avery.missing], [other, 'needed', ['waiver'], []], 'a page from before shows this one too');
  assert.deepEqual(riley.waivers.map((one: any) => [one.locationId, one.state]), [['goninjaV', 'needed']]);
  const there = await roster(verona);
  assert.deepEqual([there.session.missing.waiver, there.kids[0].kid.waiver], [1, { on: null, note: null, at: 'goninjaV' }]);
  assert.equal(there.kids[0].kid.waivers.goninjaW.on !== null, true, 'and the list knows where it was signed');
  assert.equal((await roster(from)).session.missing.waiver, 0);

  // The words of the first location are not the words of this one.
  assert.deepEqual(code(await press(link, { version, locationId: 'goninjaV' })), [409, 'waiver_changed']);
  assert.equal((await roster(verona)).session.missing.waiver, 1);
  const signed = await press(link, { version: other, locationId: 'goninjaV' });
  assert.deepEqual([signed.status, signed.body.waivers, signed.body.children[0].missing, signed.body.children[0].waiver.signer], [200, [], [], 'Jordan Sample']);
  const now = await roster(verona);
  assert.deepEqual([now.session.missing.waiver, now.kids[0].kid.waiver.note, now.kids[0].kid.waivers.goninjaW.note], [0, `Signed online by Jordan Sample, waiver ${other}`, `Signed online by Jordan Sample, waiver ${version}`]);
  const kept = (await pool.query(`select first_name, waiver_version, waivers from gn_order_kids order by n`)).rows;
  assert.deepEqual(kept.map(row => [row.first_name, row.waiver_version, Object.keys(row.waivers), row.waivers.goninjaV?.version, !!row.waivers.goninjaV?.hash]), [['Riley', version, ['goninjaV'], other, true], ['Avery', version, [], undefined, false]]);
});

test('a page that does not say the location signs the waiver whose words it showed', async () => {
  const { link, credit } = await signedThere(), other = await saveWaiver('goninjaV'), verona = await night(400, { locationId: 'goninjaV' });
  await family(link, `/credits/${credit}`, { sessionId: verona });
  assert.equal((await press(link, { version: other })).status, 200);
  assert.equal((await roster(verona)).session.missing.waiver, 0);
});

test('a location without a waiver online asks for it at the desk, and staff write it down for that location only', async () => {
  const { from, link, credit } = await signedThere(), verona = await night(400, { locationId: 'goninjaV', name: 'Verona night' });
  const page = (await family(link, `/credits/${credit}`, { sessionId: verona })).body;
  assert.deepEqual([page.waivers, page.children[0].waiver, page.children[0].waivers.map((one: any) => one.state), page.children[0].missing], [[], 'at_desk', ['at_desk'], []]);
  const row = (await roster(verona)).kids[0];
  const saved = await ask(front, 'POST', `${STAFF}/kids`, { kidId: row.kid.kidId, version: row.kid.version, waiverAt: 'goninjaV', waiverOn: day(0), waiverNote: 'On paper' });
  assert.deepEqual([saved.status, saved.body.kid?.waiver], [200, { on: day(0), note: 'On paper', at: 'goninjaV' }], JSON.stringify(saved.body.error));
  const [there, here] = [await roster(verona), (await pool.query(`select waiver_note, waivers from gn_kids where first_name = 'Riley'`)).rows[0]];
  assert.deepEqual([there.session.missing.waiver, there.kids[0].kid.waiver.note, /Signed online/.test(here.waiver_note), here.waivers.goninjaV.note], [0, 'On paper', true, 'On paper'], 'the one of the first location is still there');
  // Taking it off again takes off only this one.
  const again = await ask(front, 'POST', `${STAFF}/kids`, { kidId: row.kid.kidId, version: saved.body.kid.version, waiverAt: 'goninjaV', waiverOn: null, waiverNote: '' });
  assert.deepEqual([again.body.kid.waiver.on, (await roster(verona)).session.missing.waiver, (await roster(from)).session.missing.waiver], [null, 1, 0]);
  assert.deepEqual(code(await ask(front, 'POST', `${STAFF}/kids`, { kidId: row.kid.kidId, version: again.body.kid.version, waiverAt: 'waunakee', waiverOn: day(0) })), [400, 'bad_location']);
});

test('a stranger who signs for the other location: the signature waits, with the name of the location', async () => {
  // The first payment is by a stranger, for a child who is on file with other parents.
  const from = await night(200, { name: 'Waunakee night' });
  await ask(front, 'POST', `${STAFF}/sessions/${from}/kids`, { key: 'press-known-child', new: { first: 'Riley', last: 'Sample', birthDate: '2017-05-02', parentName: 'Robin Known', parentPhone: '608-555-0166' }, paidHow: 'not_paid' });
  const mine = (await roster(from)).kids[0];
  await ask(front, 'POST', `${STAFF}/spots/${mine.spotId}/remove`, { version: mine.version, reason: 'Pays online' });
  const { link, credit } = await signedThere({ buyer: { ...buyer, name: 'Sam Stranger', phone: '608-555-0166' } }), other = await saveWaiver('goninjaV');
  const verona = await night(400, { locationId: 'goninjaV', name: 'Verona night' });
  await family(link, `/credits/${credit}`, { sessionId: verona });
  assert.equal((await press(link, { version: other, locationId: 'goninjaV', signerName: 'Sam Stranger' })).status, 200);
  const list = await roster(verona), row = list.kids[0];
  assert.deepEqual([list.session.missing.waiver, row.kid.waiver.on], [1, null]);
  // The list where the child comes shows what waits, and that desk is asked.
  assert.deepEqual([row.kid.told.length, row.kid.told[0].payer.name, (await attention()).told.length], [1, 'Sam Stranger', 0]);
  const [riley] = (await attention(otherLead, 'goninjaV')).told;
  assert.deepEqual([riley.child, riley.sessionId, riley.waiver.signer, riley.waiver.where], ['Riley Sample', verona, 'Jordan Sample and Sam Stranger', 'Waunakee and Verona']);
  const used = await ask(otherLead, 'POST', `${STAFF}/told/${riley.orderKidId}`, { version: riley.version, use: ['waiver'], asked: true });
  assert.equal(used.status, 200, JSON.stringify(used.body.error));
  assert.equal((await roster(verona)).session.missing.waiver, 0, 'a parent on file said yes, so both count');
});

test('two entries of one child joined: the waiver of each location is still there', async () => {
  const { from, link, credit } = await signedThere(), other = await saveWaiver('goninjaV'), verona = await night(400, { locationId: 'goninjaV', name: 'Verona night' });
  await family(link, `/credits/${credit}`, { sessionId: verona });
  await press(link, { version: other, locationId: 'goninjaV' });
  await ask(front, 'POST', `${STAFF}/sessions/${from}/kids`, { key: 'press-second-entry', new: { first: 'Riley', last: 'Sample', birthDate: '2017-05-02', parentName: 'Jordan Sample', parentPhone: '608-555-0123' }, sameChildOk: true, paidHow: 'not_paid' });
  const one = (await rowOf(from)).kid.kidId, two = (await rowOf(verona)).kid.kidId;
  // The new entry is the older one here, so it stays.
  await pool.query(`update gn_kids set created_at = created_at - interval '1 day' where id = $1`, [one]);
  const joined = await ask(owner, 'POST', `${STAFF}/kids/same`, { one: { kidId: one }, other: { kidId: two }, same: true });
  assert.equal(joined.status, 200, JSON.stringify(joined.body.error));
  const kept = (await roster(verona)).kids[0].kid;
  assert.deepEqual([kept.kidId, kept.waiver.on !== null, kept.waivers.goninjaW.on !== null], [one, true, true]);
});
