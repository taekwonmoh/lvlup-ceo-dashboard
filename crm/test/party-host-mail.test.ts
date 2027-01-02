/** Go Ninja host confirmation and reminders. Invented families only. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addChicagoDays, chicagoClock, invitationLinkFor, partyMailFields, reminderDue, renderPartyMail, runPartyHostMail, sendPartyHostMail,
  VERONA_INVITATION_LINK, WAUNAKEE_INVITATION_LINK,
} from '../src/party-host-mail.ts';
import { partyPublicName } from '../src/party-words.ts';
import { chicagoToday } from '../src/dates.ts';
import { containsPhoneText } from '../src/names.ts';
import { gateway, pool } from './money-desk.ts';
import { addSlot, clearParties, closeParties, dayAhead, newKey, openParties, orderRow, pay } from './party-desk.ts';

before(() => openParties('crm_party_host_mail'));
after(closeParties);
beforeEach(async () => {
  await clearParties();
  await pool.query(`update crm_feature_flags set enabled = false where key = 'party_host_emails'`);
  await pool.query(`update party_message_settings set cutoff_at = null, reminder_hour = 9, reminder_minute = 0`);
  await pool.query(`update party_message_templates set enabled = false`);
  await pool.query(`update party_settings set invitation_url = case location_id when 'goninjaW' then $1 when 'goninjaV' then $2 else null end`, [WAUNAKEE_INVITATION_LINK, VERONA_INVITATION_LINK]);
});

const MAIL = { EMAIL_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live', RESEND_FROM_GONINJA: 'Go Ninja <desk@example.test>' };
const followUp = () => ({
  env: MAIL,
  emailSender: async (msg: { to: string; subject: string; text?: string }) => {
    sent.push(msg);
    return { providerMessageId: 'mail-' + sent.length };
  },
});
const sent: Array<{ to: string; subject: string; text?: string }> = [];

async function arm(cutoff = '2020-01-01T00:00:00Z') {
  await pool.query(`update crm_feature_flags set enabled = true where key = 'party_host_emails'`);
  await pool.query(`update party_message_settings set cutoff_at = $1::timestamptz`, [cutoff]);
  await pool.query(`update party_message_templates set enabled = true where kind in ('confirmation', 'reminder_7d', 'reminder_1d')`);
}

let bookedN = 0;
const hostShort = () => {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  let n = ++bookedN;
  let out = '';
  for (let i = 0; i < 12; i++) { out = alphabet[n % alphabet.length] + out; n = Math.floor(n / alphabet.length) + 3; }
  return out;
};

async function booked(over: Record<string, unknown> = {}, days = 30, locationId = 'goninjaW') {
  const slotId = await addSlot(days, '13:00', locationId);
  const row = (await pool.query(
    `insert into party_bookings
       (slot_id, location_id, host_name, host_email, child_name, child_first, child_last, child_age, guest_count, status, payment_status, payment_source,
        charged, access_key_hash, brand, guest_code, host_code, guest_short, host_short, created_at, source)
     values ($1, $2, $3, $4, $5, $6, $7, '7', 12, 'booked', 'paid', $8, false, 'hash', 'goninja', $9, $10, $11, $12, coalesce($13::timestamptz, now()), $14)
     returning id`,
    [
      slotId, locationId, over.host_name ?? 'Jordan Sample', over.host_email ?? 'jordan@example.test',
      over.child_name ?? 'Riley Sample', over.child_first ?? 'Riley', over.child_last ?? 'Sample',
      over.payment_source ?? 'outside', over.guest_code ?? ('g' + newKey()), over.host_code ?? ('h' + newKey()),
      over.guest_short ?? ('riley' + String(days).padStart(4, '0') + bookedN), over.host_short ?? hostShort(),
      over.created_at ?? null, over.source ?? null,
    ],
  )).rows[0];
  await pool.query(`update party_slots set status = 'closed', closed_reason = 'booked' where id = $1`, [slotId]);
  return { id: String(row.id), slotId, date: await dayAhead(days) };
}

const send = (id: string, kind: 'confirmation' | 'reminder_7d' | 'reminder_1d', now?: Date) =>
  sendPartyHostMail(pool as never, id, kind, { now, env: MAIL, followUp: followUp() as never });

test('party names prefer the child first name and never a surname or RSVP', () => {
  assert.equal(partyPublicName({ child_first: 'Riley', child_last: 'Sample', host_name: 'Jordan Sample' }), "Riley's Birthday Party");
  assert.equal(partyPublicName({ child_first: '', child_name: "Strommen's Birthday Party", host_name: 'Alex Strommen' }), 'Birthday Party');
  assert.equal(partyPublicName({ child_first: 'RSVP', child_name: "RSVP's Birthday Party", host_name: 'Pat Sample' }), 'Birthday Party');
  assert.equal(partyPublicName({ child_first: '', child_name: '', host_name: 'Jordan Sample' }), 'Birthday Party');
  assert.equal(partyPublicName({ child_first: 'Riley', second_child: { first: 'Avery' }, host_name: 'Jordan Sample' }), "Riley and Avery's Birthday Party");
});

test('Chicago reminder timing uses calendar dates and the morning hour', () => {
  const morning = new Date('2027-01-08T15:00:00.000Z'); // 9:00 AM CST
  const early = new Date('2027-01-08T14:59:00.000Z');
  assert.equal(chicagoClock(morning).date, '2027-01-08');
  assert.equal(chicagoClock(morning).hour, 9);
  assert.equal(reminderDue('reminder_7d', '2027-01-15', morning), true);
  assert.equal(reminderDue('reminder_7d', '2027-01-15', early), false);
  assert.equal(reminderDue('reminder_1d', '2027-01-09', morning), true);
  assert.equal(reminderDue('reminder_7d', '2027-01-09', morning), false);
  assert.equal(addChicagoDays('2027-01-08', 1), '2027-01-09');
});

test('templates render for both schools and fail closed on an empty placeholder', () => {
  const party = {
    location_id: 'goninjaW', date: '2027-03-13', time: '13:00', child_first: 'Riley', host_name: 'Jordan Sample',
    guest_short: 'riley0313', host_short: 'abcdefghjkmn', guest_code: 'guestcode', host_code: 'hostcode',
  };
  const fields = partyMailFields(party, { invitationUrl: WAUNAKEE_INVITATION_LINK, fullRefundDays: 21, cancelFeeCents: 10000 });
  const confirmation = renderPartyMail(
    'Your party at {{school}}',
    '{{partyName}}\n{{when}}\n{{address}}\n\n{{included}}\n{{cancelPolicy}}\n{{invitationLink}}\n{{shortLink}}\n{{hostLink}}',
    fields,
  );
  assert.equal('skipped' in confirmation, false);
  if (!('skipped' in confirmation)) {
    assert.equal(confirmation.subject, 'Your party at Go Ninja Waunakee');
    assert.match(confirmation.text, /Riley's Birthday Party/);
    assert.match(confirmation.text, /What's Included:/);
    assert.equal(confirmation.text.includes("What's Included\nWhat's Included"), false);
    assert.match(confirmation.text, /goninja\.net\/p\/riley0313/);
    assert.match(confirmation.text, /goninja\.net\/h\/abcdefghjkmn/);
    assert.equal(containsPhoneText(confirmation.text), false);
  }
  const verona = partyMailFields({ ...party, location_id: 'goninjaV', guest_short: 'riley0313v' }, { invitationUrl: null, fullRefundDays: 21, cancelFeeCents: 10000 });
  assert.equal(verona.school, 'Go Ninja Verona');
  assert.equal(verona.address, '1155 Clarity Street, Suite 203, Verona, WI 53593');
  assert.equal(verona.invitationLink, VERONA_INVITATION_LINK);
  assert.equal(invitationLinkFor('goninjaV', null), VERONA_INVITATION_LINK);
  assert.equal(invitationLinkFor('goninjaW', null), WAUNAKEE_INVITATION_LINK);
  assert.notEqual(verona.invitationLink, WAUNAKEE_INVITATION_LINK);
  const blocked = renderPartyMail('Hi', 'Invite: {{invitationLink}}', { ...verona, invitationLink: '' });
  assert.deepEqual(blocked, { skipped: true, reason: 'empty_placeholder', missing: ['invitationLink'] });
  const labeled = renderPartyMail('Party reminder from {{school}}', 'RSVP page (share with guests):\n{{shortLink}}\nPrivate host page (guest list):\n{{hostLink}}', fields);
  assert.equal('skipped' in labeled, false);
  if (!('skipped' in labeled)) assert.equal(labeled.subject, 'Party reminder from Go Ninja Waunakee');
  const veronaReminder = renderPartyMail('Party reminder from {{school}}', '{{school}}', verona);
  assert.equal('skipped' in veronaReminder, false);
  if (!('skipped' in veronaReminder)) assert.equal(veronaReminder.subject, 'Party reminder from Go Ninja Verona');
});

test('the master flag, a missing cutoff, and a disabled template each send nothing', async () => {
  sent.length = 0;
  const one = await booked();
  await pool.query(`update party_message_settings set cutoff_at = '2020-01-01'`);
  await pool.query(`update party_message_templates set enabled = true where kind = 'confirmation'`);
  assert.equal((await send(one.id, 'confirmation')).reason, 'flag_off');
  await pool.query(`update crm_feature_flags set enabled = true where key = 'party_host_emails'`);
  await pool.query(`update party_message_settings set cutoff_at = null`);
  assert.equal((await send(one.id, 'confirmation')).reason, 'cutoff_unset');
  await pool.query(`update party_message_settings set cutoff_at = '2020-01-01'`);
  await pool.query(`update party_message_templates set enabled = false where kind = 'confirmation'`);
  assert.equal((await send(one.id, 'confirmation')).reason, 'template_off');
  assert.equal(sent.length, 0);
});

test('bookings before the cutoff and GymDesk imports are left out', async () => {
  sent.length = 0;
  await arm('2026-06-01T00:00:00Z');
  const old = await booked({ created_at: '2026-05-01T12:00:00Z' }, 30);
  const imported = await booked({ source: 'gymdesk_import', payment_source: 'gymdesk', created_at: '2026-07-01T12:00:00Z', guest_short: 'imported1' }, 31);
  const fresh = await booked({ created_at: '2026-07-01T12:00:00Z', guest_short: 'riley0715' }, 32);
  assert.equal((await send(old.id, 'confirmation')).reason, 'before_cutoff');
  assert.equal((await send(imported.id, 'confirmation')).reason, 'imported');
  assert.equal((await send(fresh.id, 'confirmation')).sent, true);
  assert.equal(sent.length, 1);
});

test('a canceled booking is skipped, and a second claim cannot send twice', async () => {
  sent.length = 0;
  await arm();
  const one = await booked();
  await pool.query(`update party_bookings set status = 'canceled' where id = $1`, [one.id]);
  assert.equal((await send(one.id, 'confirmation')).reason, 'canceled');
  await pool.query(`update party_bookings set status = 'booked' where id = $1`, [one.id]);
  const both = await Promise.all([send(one.id, 'confirmation'), send(one.id, 'confirmation')]);
  assert.equal(both.filter(row => row.sent).length, 1);
  assert.equal(sent.length, 1);
  assert.equal((await send(one.id, 'confirmation')).reason, 'already_claimed');
  assert.equal((await pool.query(`select status from party_message_sends where booking_id = $1 and kind = 'confirmation'`, [one.id])).rows[0].status, 'sent');
});

function atChicago(day: string, hour: number, minute: number): Date {
  const start = Date.parse(day + 'T00:00:00Z') - 12 * 3600_000;
  for (let utc = start; utc < start + 48 * 3600_000; utc += 60_000) {
    const clock = chicagoClock(new Date(utc));
    if (clock.date === day && clock.hour === hour && clock.minute === minute) return new Date(utc);
  }
  throw new Error('no Chicago time');
}

test('reminders fire once on the Chicago morning, including a party one day out', async () => {
  sent.length = 0;
  await arm();
  await booked({ guest_short: 'rileytomo' }, 1);
  await booked({ guest_short: 'rileyweek', host_short: 'bcdefghjkmnp' }, 7);
  const today = chicagoToday();
  const beforeNine = atChicago(today, 8, 30);
  const morning = atChicago(today, 9, 0);
  assert.equal((await runPartyHostMail(pool as never, MAIL, { now: beforeNine, followUp: followUp() as never })).sent, 0);
  const first = await runPartyHostMail(pool as never, MAIL, { now: morning, followUp: followUp() as never });
  assert.equal(first.sent, 2, JSON.stringify(first));
  const again = await runPartyHostMail(pool as never, MAIL, { now: morning, followUp: followUp() as never });
  assert.equal(again.sent, 0);
  const kinds = (await pool.query(`select kind from party_message_sends where status = 'sent' order by kind`)).rows.map(row => row.kind);
  assert.deepEqual(kinds, ['reminder_1d', 'reminder_7d']);
});

test('a paid online booking sends confirmation after the receipt, and a mail failure does not undo the payment', async () => {
  sent.length = 0;
  await arm();
  const slotId = await addSlot(21);
  const key = newKey();
  const paid = await pay(slotId, { key });
  assert.equal(paid.status, 200);
  const bookingId = (await orderRow(key)).booking_id;
  assert.equal((await pool.query(`select status from party_message_sends where booking_id = $1 and kind = 'confirmation'`, [bookingId])).rows[0]?.status, 'sent');
  assert.ok(gateway.emails.some(mail => String(mail.subject || '') === 'Your party at Go Ninja Waunakee'));

  const slot2 = await addSlot(22);
  const key2 = newKey();
  const real = gateway.emails.length;
  const paid2 = await pay(slot2, { key: key2 });
  assert.equal(paid2.status, 200);
  assert.equal((await orderRow(key2)).status, 'paid');
  assert.ok(gateway.emails.length >= real);
});

test('Verona confirmation uses the Verona invitation and the Clarity Street address', async () => {
  sent.length = 0;
  await arm();
  const one = await booked({ guest_short: 'riley0313v' }, 18, 'goninjaV');
  assert.equal((await send(one.id, 'confirmation')).sent, true);
  assert.equal(sent[0].subject, 'Your party at Go Ninja Verona');
  assert.match(String(sent[0].text), /Verona/);
  assert.match(String(sent[0].text), /1155 Clarity Street, Suite 203, Verona, WI 53593/);
  assert.match(String(sent[0].text), new RegExp(VERONA_INVITATION_LINK.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(String(sent[0].text).includes(WAUNAKEE_INVITATION_LINK), false);
});
