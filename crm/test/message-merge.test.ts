/**
 * Staff compose merge tags, cursor insertion, missing-value hold-out, and
 * verified sign-up links.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  eventSignupUrl,
  familyLastName,
  insertAtCursor,
  insertLinkText,
  MEMBERSHIP_SIGNUP_LINKS,
  memberLastName,
  missingMergeFields,
  missingRecipients,
  missingWarning,
  participantFirstName,
  renderStaffMessage,
  smsCountLabel,
  upcomingEventLinks,
} from '../src/message-merge.ts';
import { applyMergeTags } from '../src/automations.ts';

const riley = { id: 'riley', first: 'Riley', last: 'Sample', familyLast: 'Sample', name: 'Riley Sample' };
const blake = { id: 'blake', first: 'Blake', last: 'Sample', familyLast: 'Chen', name: 'Blake Sample' };
const quinn = { id: 'quinn', first: 'Quinn', last: 'Sample', familyLast: '', name: 'Quinn Sample' };

test('participant first name prefers preferred name, then first name', () => {
  assert.equal(participantFirstName({ first: 'Riley', preferred: 'Ri' }), 'Ri');
  assert.equal(participantFirstName({ firstName: 'Riley' }), 'Riley');
  assert.equal(memberLastName({ lastName: 'Sample' }), 'Sample');
  assert.equal(familyLastName({ familyLast: 'Chen' }), 'Chen');
});

test('{first} still substitutes and last-name tags fill per recipient', () => {
  const text = renderStaffMessage('Hi {first} {last}, the {family_last} family', blake);
  assert.equal(text.ok, true);
  assert.equal(text.text, 'Hi Blake Sample, the Chen family');
  const legacy = renderStaffMessage('Hi {first_name}', riley);
  assert.equal(legacy.text, 'Hi Riley');
});

test('a missing family last name holds the recipient and never leaves a raw tag', () => {
  const rendered = renderStaffMessage('See you, {family_last} family', quinn);
  assert.equal(rendered.ok, false);
  assert.deepEqual(rendered.missing, ['familyLast']);
  assert.equal(rendered.text.includes('{family_last}'), false);
  const held = missingRecipients('Hi {first} {family_last}', [riley, quinn]);
  assert.equal(held.length, 1);
  assert.equal(held[0].name, 'Quinn Sample');
  assert.match(missingWarning(held), /1 recipient missing a name \(Quinn Sample\)/);
  assert.deepEqual(missingMergeFields('Hi {first}', quinn), []);
});

test('insertAtCursor replaces the selection and lands after the tag', () => {
  const mid = insertAtCursor('Hi , welcome', 3, 3, '{first}');
  assert.equal(mid.value, 'Hi {first}, welcome');
  assert.equal(mid.cursor, 10);
  const replaced = insertAtCursor('Hi NAME', 3, 7, '{last}');
  assert.equal(replaced.value, 'Hi {last}');
  assert.equal(replaced.cursor, 9);
  const append = insertAtCursor('Hello', null, null, '{first}');
  assert.equal(append.value, 'Hello{first}');
});

test('SMS count uses the substituted sample length', () => {
  const label = smsCountLabel('Hi {first}', riley);
  assert.match(label, /^8\/480 characters for Riley Sample/);
});

test('event links use the working preview page and skip past or cancelled rows', () => {
  assert.equal(
    eventSignupUrl('winter-tournament-2027-01-16'),
    'https://staff.lvlupma.com/crm/preview/event.html?slug=winter-tournament-2027-01-16',
  );
  assert.equal(eventSignupUrl('https://evil.example'), '');
  const rows = upcomingEventLinks([
    { id: 'past', title: 'Past', slug: 'past-event', date: '2026-12-04', locationId: 'eastmad' },
    { id: 'gone', title: 'Cancelled', slug: 'cancelled-event', date: '2027-01-16', locationId: 'eastmad', status: 'cancelled' },
    { id: 'soon', title: 'Winter tournament', slug: 'winter-tournament-2027-01-16', date: '2027-01-16', locationId: 'eastmad' },
  ], '2026-12-22', id => id === 'eastmad' ? 'East Madison' : id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, 'Winter tournament');
  assert.equal(rows[0].school, 'East Madison');
});

test('membership links are the verified live GymDesk signup pages', () => {
  assert.ok(MEMBERSHIP_SIGNUP_LINKS.every(row => row.url.startsWith('https://') && row.payOnline));
  assert.ok(MEMBERSHIP_SIGNUP_LINKS.some(row => row.url === 'https://lvlupwaunakee.gymdesk.com/signup/v/Ax182'));
  assert.equal(insertLinkText({ name: 'Winter tournament', url: 'https://example.test/e' }, 'sms'), 'https://example.test/e');
  assert.equal(insertLinkText({ name: 'Winter tournament', url: 'https://example.test/e' }, 'email'), 'Winter tournament: https://example.test/e');
});

test('automation merge accepts staff aliases and last-name tags', () => {
  const merged = applyMergeTags('Hi {first} {last} / {family_last}', {
    first_name: 'Riley',
    last_name: 'Sample',
    family_last_name: 'Chen',
  });
  assert.equal(merged, 'Hi Riley Sample / Chen');
});
