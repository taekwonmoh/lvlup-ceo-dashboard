/**
 * A window that was opened a while ago says what the family gets. The clock goes on, somebody else may
 * give money back, and the family may ask for something else. The server looks again under the same lock,
 * and saves nothing when the window is not right any more. Invented families, a pretend payment company.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { allowRefunds, pool } from './money-desk.ts';
import {
  addWeek, ask, attention, clearCamps, closeCamps, code, day, family, familyCode, front, kid, later, ledger, night, openCamps, outside, owner, pay, refund, roster, rowOf, settleAll, spots, STAFF, taken,
} from './camps-desk.ts';

before(() => openCamps('crm_camp_old_windows'));
after(closeCamps);
beforeEach(async () => { await clearCamps(); await allowRefunds(); });

const refOf = async () => String((await ledger()).find(line => line.entry_type === 'payment')!.payment_ref);
const remove = (row: any, more: Record<string, unknown>, who = owner) => ask(who, 'POST', `${STAFF}/spots/${row.spotId}/remove`, { version: row.version, reason: 'Family trip', ...more });
const move = (row: any, sessionId: string, saw: Record<string, unknown> | undefined, who = front) => ask(who, 'POST', `${STAFF}/spots/${row.spotId}/move`, { version: row.version, sessionId, saw });
/** What the window of "Take off" says, as crm/ui/gn-booking.js sends it. */
const said = (row: any) => ({ cents: row.payment.refund.cents, credit: row.payment.refund.credit });
/** What the window of "Move" says. */
const moveSaid = (row: any) => ({ wentBackCents: row.payment.wentBackCents, late: row.payment.late, askedAt: row.payment.asked?.at ?? null });
/** The camp week starts this many days from now. */
const shift = (id: string, first: number) => pool.query(`update gn_session_days d set on_day = $2::date + (d.on_day - (select min(x.on_day) from gn_session_days x where x.session_id = $1))::int where d.session_id = $1`, [id, day(first)]);

test('the window said all the money goes back, and the 24 hours passed while it was open: nothing is saved, and it says what holds now', async () => {
  const id = await night(200);
  await pay({ children: [kid([id])] });
  settleAll();
  const row = await rowOf(id);
  assert.deepEqual(said(row), { cents: 3602, credit: false });
  await later(id, 20);
  const late = await remove(row, { saw: said(row) });
  assert.deepEqual(code(late), [409, 'changed']);
  assert.match(late.body.error.message, /not what this window said\. Now: It starts in 20 hours\. That is less than 24 hours, so no money goes back\. The family gets one free credit/);
  assert.deepEqual([await taken(id), said(late.body.row)], [1, { cents: 0, credit: true }], 'and the window gets what holds now');
  assert.equal((await remove(late.body.row, { saw: said(late.body.row) })).status, 200);
});

test('a window that said a free credit, opened before the date was moved further away, takes nothing off', async () => {
  // Paid while it was days away: between midnight and 4 AM, 20 hours from now is still today, and nobody can book today on the website.
  const id = await night(200);
  await pay({ children: [kid([id])] });
  await later(id, 20);
  const row = await rowOf(id);
  await later(id, 300);
  assert.deepEqual([code(await remove(row, { saw: said(row) })), await taken(id)], [[409, 'changed'], 1]);
});

test('money that went back while the window was open: "give everything back" has another amount now', async () => {
  const id = await addWeek({ from: 5 });
  await pay({ children: [kid([id])] });
  settleAll();
  const row = await rowOf(id), all = { giveBack: 'all', saw: { cents: row.payment.cents - row.payment.wentBackCents, credit: false } };
  assert.equal((await refund(await refOf(), 5000, row.payment.itemId, owner, undefined, { keepsSpot: true, keptFor: 'price' })).status, 201);
  const no = await remove(row, all);
  assert.deepEqual([code(no), no.body.row.payment.wentBackCents, await taken(id)], [[409, 'changed'], 5000, 1]);
  const yes = await remove(no.body.row, { giveBack: 'all', saw: { cents: 30767 - 5000, credit: false } });
  assert.deepEqual([yes.status, yes.body.refund.cents], [200, 25767]);
});

test('a page from before sends nothing about its window, and still works', async () => {
  const id = await addWeek(), other = await addWeek({ from: 67 });
  await pay({ children: [kid([id]), kid([id], { ref: 'b', first: 'Avery' })] });
  assert.equal((await remove(await rowOf(id), {})).status, 200);
  assert.equal((await move(await rowOf(id, 'Avery'), other, undefined)).status, 200);
});

test('a camp week became too late for a refund while the move window was open: it says so first', async () => {
  const [id, to] = [await addWeek({ from: 20 }), await addWeek({ from: 60 })];
  await pay({ children: [kid([id])] });
  const row = await rowOf(id);
  assert.equal(row.payment.late, false);
  await shift(id, 10);
  const no = await move(row, to, moveSaid(row));
  assert.deepEqual([code(no), no.body.row.payment.late, await taken(id)], [[409, 'changed'], true, 1]);
  assert.match(no.body.error.message, /too late for a refund now, so there is none after this move either/);
  const yes = await move(no.body.row, to, moveSaid(no.body.row));
  assert.deepEqual([yes.status, yes.body.row.payment.late], [200, true]);
});

test('money went back while the move window was open: the child does not move with it', async () => {
  const [id, to] = [await addWeek(), await addWeek({ from: 67 })];
  await pay({ children: [kid([id])] });
  settleAll();
  const row = await rowOf(id);
  assert.equal((await refund(await refOf(), 2000, row.payment.itemId, owner, undefined, { keepsSpot: true, keptFor: 'price' })).status, 201);
  const no = await move(row, to, moveSaid(row));
  assert.deepEqual([code(no), no.body.row.payment.wentBackCents, await taken(id), await taken(to)], [[409, 'changed'], 2000, 1, 0]);
  assert.equal((await move(no.body.row, to, moveSaid(no.body.row))).status, 200);
});

test('the family asked for another week while staff had the first question open: neither the move nor "no move" goes through', async () => {
  const [id, two, three] = [await addWeek({ name: 'Week 1' }), await addWeek({ from: 67, name: 'Week 2' }), await addWeek({ from: 74, name: 'Week 3' })];
  const link = familyCode(await pay({ children: [kid([id])] })), { itemId } = (await family(link)).body.children[0].places[0];
  await family(link, '/move', { itemId, sessionId: two });
  const [seen] = (await attention(front)).movesAsked, saw = { wentBackCents: seen.wentBackCents, late: seen.late, askedAt: seen.at };
  assert.deepEqual([seen.kind, seen.late, seen.wentBackCents], ['summer_week', false, 0]);
  await family(link, '/move', { itemId, sessionId: three, note: 'Better the week after' });
  assert.deepEqual(code(await ask(front, 'POST', `${STAFF}/spots/${seen.spotId}/move`, { version: seen.version, sessionId: two, saw })), [409, 'changed']);
  assert.deepEqual(code(await ask(front, 'POST', `${STAFF}/moves/${itemId}/done`, { note: 'They stay', askedAt: seen.at })), [409, 'changed']);
  const [now] = (await attention(front)).movesAsked;
  assert.deepEqual([now.to.sessionId, now.note, await taken(id)], [three, 'Better the week after', 1], 'the new question is still there');
  assert.equal((await ask(front, 'POST', `${STAFF}/moves/${itemId}/done`, { note: 'They stay', askedAt: now.at })).status, 200);
  assert.deepEqual((await attention(front)).movesAsked, []);
});

test('a bank took a part back: the window that asks about it says what really happens when the child is taken off', async () => {
  const id = await addWeek();
  await pay({ children: [kid([id])] });
  await outside(await refOf(), 'chargeback', 'bank-1', 10000);
  const [one] = (await attention()).moneyBack;
  assert.deepEqual([one.how, one.refund.cents, /The other \$207\.67 goes back/.test(one.refund.words)], ['card', 20767, true]);
  const off = await ask(owner, 'POST', `${STAFF}/spots/${one.spotId}/remove`, { version: one.version, reason: 'Not coming', saw: { cents: one.refund.cents, credit: false } });
  assert.deepEqual([off.status, off.body.refund.cents, (await spots())[0].status, (await roster(id)).kids], [200, 20767, 'off', []]);
});
