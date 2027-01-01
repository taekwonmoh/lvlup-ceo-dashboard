/** Party checklist routes against Postgres. Invented people. The switch starts off. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { pool } from './money-desk.ts';
import {
  addSlot, ask, clearParties, closeParties, instructor, lead, lvlupLead, openParties, otherLead, owner, pay,
} from './party-desk.ts';
import { requiredStepKeys } from '../src/party-checklist.ts';

before(() => openParties('crm_party_checklist'));
after(closeParties);
beforeEach(async () => {
  await clearParties();
  await pool.query(`update crm_feature_flags set enabled = false where key in ('party_checklist', 'party_checklist_slack')`);
  await pool.query(`insert into staff_users (email, name) values
    ('owner@example.test', 'Owner Sample'),
    ('lead@example.test', 'Lead Sample'),
    ('coach@example.test', 'Coach Sample'),
    ('verona@example.test', 'Verona Sample'),
    ('lvlup@example.test', 'LVLUP Sample')
    on conflict (email) do update set name = excluded.name`);
});

const one = (id: string) => `/v1/parties/bookings/${id}/checklist`;
async function booked(): Promise<string> {
  const slotId = await addSlot(30);
  const paid = await pay(slotId);
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  return (await pool.query(`select id from party_bookings where slot_id = $1 and status = 'booked'`, [slotId])).rows[0].id;
}
async function turnOn() {
  await pool.query(`update crm_feature_flags set enabled = true where key = 'party_checklist'`);
}

test('the switch starts off, GET says so, and a write is refused', async () => {
  const id = await booked();
  const got = await ask(instructor, 'GET', one(id));
  assert.equal(got.status, 200);
  assert.equal(got.body.on, false);
  const wrote = await ask(instructor, 'POST', `${one(id)}/steps/1`, { extra: '12:30' });
  assert.equal(wrote.status, 409);
  assert.equal(wrote.body.error.code, 'checklist_off');
});

test('an instructor at the party location can initial, the server stamps the name, and a free-typed name is ignored', async () => {
  await turnOn();
  const id = await booked();
  const got = await ask(instructor, 'POST', `${one(id)}/steps/1`, { extra: '12:30', name: 'Someone Else', initialedName: 'Someone Else' });
  assert.equal(got.status, 200, JSON.stringify(got.body));
  const step = got.body.sections[0].steps[0];
  assert.equal(step.initialed, true);
  assert.equal(step.initialedName, 'Coach Sample');
  assert.equal(step.extraValue, '12:30');
  assert.equal(JSON.stringify(got.body).includes('Someone Else'), false);
  const audit = (await pool.query(`select action, actor_email from audit_log where entity_id = $1 and action = 'party_checklist_initialed'`, [id])).rows[0];
  assert.equal(audit.actor_email, 'coach@example.test');
});

test('a login for the other Go Ninja school, and a LVLUP login, are refused', async () => {
  await turnOn();
  const id = await booked();
  for (const who of [otherLead, lvlupLead]) {
    const got = await ask(who, 'GET', one(id));
    assert.equal(got.status, 404, JSON.stringify(got.body));
    const wrote = await ask(who, 'POST', `${one(id)}/steps/2`, {});
    assert.equal(wrote.status, 404, JSON.stringify(wrote.body));
  }
});

test('undo clears the initial, and last-party step 22 stays closed until the switch is on', async () => {
  await turnOn();
  const id = await booked();
  assert.equal((await ask(lead, 'POST', `${one(id)}/steps/2`, {})).status, 200);
  const undone = await ask(lead, 'POST', `${one(id)}/steps/2/undo`, {});
  assert.equal(undone.status, 200);
  assert.equal(undone.body.sections[0].steps[1].initialed, false);
  const blocked = await ask(lead, 'POST', `${one(id)}/steps/22`, {});
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error.code, 'last_party_off');
  const opened = await ask(lead, 'PATCH', one(id), { lastParty: true });
  assert.equal(opened.status, 200);
  assert.equal(opened.body.lastParty, true);
  assert.equal(opened.body.required, 24);
  assert.equal((await ask(lead, 'POST', `${one(id)}/steps/22`, {})).status, 200);
});

test('completion needs every required step, and step 9 starts the party timer', async () => {
  await turnOn();
  const id = await booked();
  const early = await ask(owner, 'POST', `${one(id)}/complete`, {});
  assert.equal(early.status, 409);
  assert.equal(early.body.error.code, 'incomplete');
  for (const key of requiredStepKeys(false)) {
    const got = await ask(instructor, 'POST', `${one(id)}/steps/${key}`, key === '1' ? { extra: '12:15' } : {});
    assert.equal(got.status, 200, `${key} ${JSON.stringify(got.body)}`);
  }
  const afterNine = await ask(instructor, 'GET', one(id));
  assert.ok(afterNine.body.partyStartedAt);
  const saved = await ask(instructor, 'PATCH', one(id), { tip: '20.00', suppliesLow: 'napkins', incident: { occurred: true, who: 'Guest', what: 'Scraped knee', firstAid: true, parentNotified: true, managerNotified: false } });
  assert.equal(saved.body.tipCents, 2000);
  assert.equal(saved.body.suppliesLow, 'napkins');
  assert.equal(saved.body.incident.occurred, true);
  const done = await ask(instructor, 'POST', `${one(id)}/complete`, {});
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.ok(done.body.completedAt);
  assert.equal(done.body.completedBy, 'Coach Sample');
  assert.equal(done.body.slack.sent, false);
  const row = (await pool.query(`select last_party, tip_cents, supplies_low, completed_by_name from party_checklist_runs where booking_id = $1`, [id])).rows[0];
  assert.equal(row.tip_cents, 2000);
  assert.equal(row.completed_by_name, 'Coach Sample');
});

test('turning last party on after the other steps still needs step 22 to complete', async () => {
  await turnOn();
  const id = await booked();
  for (const key of requiredStepKeys(false)) assert.equal((await ask(instructor, 'POST', `${one(id)}/steps/${key}`, {})).status, 200);
  await ask(instructor, 'PATCH', one(id), { lastParty: true });
  const early = await ask(instructor, 'POST', `${one(id)}/complete`, {});
  assert.equal(early.status, 409);
  assert.match(early.body.error.message, /22/);
});
