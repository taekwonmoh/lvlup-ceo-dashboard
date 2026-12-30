/**
 * The live profile's student info, contacts, and ATA number, and the exact phone or email
 * in a message review. Real screen scripts against a stubbed API. Invented people.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootDesk, type Reply } from './live-desk-harness.ts';

const ana = '00000000-0000-4000-8000-000000000001';
const dana = '00000000-0000-4000-8000-0000000000c1';
const ok = (body: unknown): Reply => ({ status: 200, body });
const PROFILE = {
  status: 'active', age: 10, birthDate: '2016-05-04', rank: 'Orange Belt', lastPromotedOn: '2026-11-14', program: 'Taekwondo',
  ataMembershipNumber: '', gymdeskMemberId: '12', beltSize: '', address: '1 Sample St, Waunakee, WI 53597',
  memberSince: '2024-09-03', lastClassOn: '2026-12-22', totalClasses: 80, classesLast30: 7,
};
const CONTACT = {
  id: dana, memberId: ana, kind: 'other', firstName: 'Dana', lastName: 'Alder', relationship: 'Dad',
  phone: '+15555550107', email: 'dana@example.test', getsTexts: true, getsEmails: false, addedBy: 'staff',
};
const TO = [
  { address: '+15555550101', name: 'Pat Alder', relation: 'Paying parent', on: true, optedOut: false },
  { address: '+15555550107', name: 'Dana Alder', relation: 'Dad', on: true, optedOut: false },
];

function net(over: { profile?: object | null; parent?: object; save?: (body: any) => Reply; extra?: object } = {}) {
  const posts: { path: string; body: any }[] = [];
  return {
    posts,
    answer: (path: string, body?: any): Reply => {
      if (path === '/v1/health') return ok({ staffMessages: '1', smsDelivery: '1', emailDelivery: '1', outboundMode: 'live' });
      if (path === '/v1/members') return ok({ members: [{ id: ana, firstName: 'Ana', lastName: 'Alder', locationId: 'waunakee', status: 'active', planName: 'Standard' }] });
      if (path === '/v1/desk/members/' + ana) {
        return ok({
          memberId: ana, upcoming: { amountCents: 17900, nextBillOn: '2027-01-02', planName: 'Standard' }, payments: [], attendance: [],
          family: {
            members: [{ id: ana, firstName: 'Ana', lastName: 'Alder', status: 'active' }],
            guardians: [{ ...over.parent, firstName: 'Pat', lastName: 'Alder', role: 'payer', phones: ['+15555550101'], emails: ['pat@example.test'], gets: ['+15555550101', 'pat@example.test'] }],
          },
          ...(over.profile === null ? {} : { profile: { ...PROFILE, ...over.profile }, contacts: [CONTACT] }),
          ...over.extra,
        });
      }
      if (body) posts.push({ path, body });
      if (path.endsWith('/ata') || path.includes('/contacts') || path.endsWith('/receipts')) return over.save ? over.save(body) : ok({ ataMembershipNumber: 'A-55', contact: { ...CONTACT, id: 'c2', firstName: 'Gran' } });
      if (path === '/v1/messages/send') {
        return body.confirm
          ? ok({ results: body.memberIds.map((memberId: string) => ({ memberId, status: 'sent', to: body.to })) })
          : ok({ channel: 'sms', readyIds: [ana], held: [], batchSize: 20, deliveryOn: true, sample: null,
            recipients: [{ memberId: ana, name: 'Ana Alder', to: TO.map(d => ({ ...d, on: body.to ? body.to.includes(d.address) : d.on })) }] });
      }
      return ok({});
    },
  };
}

async function open(over: Parameters<typeof net>[0] = {}) {
  const api = net(over);
  const desk = bootDesk('#people', api.answer);
  await desk.settle();
  desk.click('open', { 'data-id': ana });
  await desk.settle();
  return { desk, posts: api.posts };
}

test('a profile shows the student facts, the parent and every phone, with gaps marked', async () => {
  const { desk } = await open();
  const html = desk.html();
  for (const text of ['ATA #', 'May 4, 2016', 'Orange Belt', 'Nov 14, 2026', '1 Sample St', '80 total, 7 in the last 30 days', 'Pat Alder', '(555) 555-0101', 'pat@example.test', 'Dana Alder', 'for Ana only', 'Not on our emails']) {
    assert.ok(html.includes(text), text);
  }
  assert.match(html, /<dt>Belt size<\/dt><dd class="quiet">Not on file/);
  assert.equal(html.includes('Emergency and pickup'), false);
});

test('an older API without profile details shows no made-up contacts', async () => {
  const { desk } = await open({ profile: null });
  assert.equal(desk.html().includes('Student info'), false);
  assert.equal(desk.html().includes('Emergency and pickup'), false);
  assert.equal(desk.html().includes('Edit student details'), false);
});

test('the ATA number saves, and a refusal keeps what was typed', async () => {
  let refuse = true;
  const { desk, posts } = await open({
    save: () => (refuse ? { status: 400, body: { error: { message: 'ATA number must be 3-32 letters, digits, or hyphens.' } } } : ok({ ataMembershipNumber: 'A-55' })),
  });
  desk.click('info-ata-edit');
  desk.fields['ata-number'] = 'A 55';
  desk.click('info-ata-save');
  await desk.settle();
  assert.match(desk.html(), /must be 3-32 letters/);
  assert.match(desk.html(), /value="A 55"/);
  refuse = false;
  desk.fields['ata-number'] = 'A-55';
  desk.click('info-ata-save');
  await desk.settle();
  assert.deepEqual(posts.at(-1), { path: '/v1/members/' + ana + '/ata', body: { ataMembershipNumber: 'A-55' } });
  assert.match(desk.html(), /A-55 <button/);
});

test('staff add a contact from the profile, and removing one asks first', async () => {
  const { desk, posts } = await open();
  desk.click('info-contact-new');
  Object.assign(desk.fields, { 'ci-first': 'Gran', 'ci-last': 'Alder', 'ci-phone': '555-555-0109', 'ci-for': ana });
  desk.click('info-contact-save');
  await desk.settle();
  assert.equal(posts[0].path, '/v1/desk/members/' + ana + '/contacts');
  assert.deepEqual([posts[0].body.firstName, posts[0].body.phone, posts[0].body.memberId], ['Gran', '555-555-0109', ana]);
  assert.match(desk.html(), /Gran Alder/);
  desk.click('info-contact-remove', { 'data-id': dana });
  assert.match(desk.html(), /Remove Dana Alder\?/);
  desk.click('info-contact-remove-yes', { 'data-id': dana });
  await desk.settle();
  assert.equal(desk.html().includes('Dana Alder'), false);
});

test('the review lists each number, an unticked one is left out, and the result says where it went', async () => {
  const { desk, posts } = await open();
  desk.click('compose-member', { 'data-id': ana, 'data-channel': 'text' });
  desk.fields['msg-body'] = 'Hi';
  desk.click('msg-send');
  await desk.settle();
  assert.match(desk.html(), /Going to 2 phone numbers/);
  assert.match(desk.html(), /\(555\) 555-0107<\/span><span class="meta">Dana Alder · Dad/);
  desk.click('msg-to', { 'data-id': ana, 'data-to': '+15555550101' });
  assert.match(desk.html(), /Going to 1 phone number\./);
  desk.click('msg-send-confirm');
  await desk.settle();
  assert.deepEqual(posts.at(-1)!.body.to, ['+15555550107']);
  assert.match(desk.html(), /Texted 1 family\. Went to \(555\) 555-0107\./);
});

test('nothing sends when every number is unticked', async () => {
  const { desk, posts } = await open();
  desk.click('compose-member', { 'data-id': ana, 'data-channel': 'text' });
  desk.fields['msg-body'] = 'Hi';
  desk.click('msg-send');
  await desk.settle();
  for (const d of TO) desk.click('msg-to', { 'data-id': ana, 'data-to': d.address });
  assert.match(desk.html(), /Tick at least one phone or email/);
  assert.equal(desk.html().includes('data-act="msg-send-confirm"'), false);
  assert.equal(posts.length, 1);
});

test('Text next to one person writes to that number only', async () => {
  const { desk, posts } = await open();
  desk.click('info-message', { 'data-to': '+15555550107', 'data-name': 'Dana Alder' });
  assert.match(desk.html(), /Only to <strong>Dana Alder, \(555\) 555-0107/);
  desk.fields['msg-body'] = 'Hi';
  desk.click('msg-send');
  await desk.settle();
  assert.deepEqual(posts.at(-1)!.body.to, ['+15555550107']);
  desk.click('msg-send-confirm');
  await desk.settle();
  assert.deepEqual(posts.at(-1)!.body.to, ['+15555550107']);
});

test('staff see a parent’s tuition receipt choice, change it, and only say so after the server saves it', async () => {
  const gid = '00000000-0000-4000-8000-0000000000d1';
  let works = false;
  const { desk, posts } = await open({
    parent: { id: gid, tuitionReceipts: [{ email: 'pat@example.test', on: false }] },
    save: body => (works ? ok({ email: body.email, on: body.on }) : { status: 500, body: { error: { message: 'That did not save.' } } }),
  });
  assert.match(desk.html(), /Tuition receipts by email<\/strong><span class="meta">Off\. pat@example\.test/);
  assert.match(desk.html(), /One-time receipts and declined payment emails always go out/);
  const press = async () => { desk.click('info-receipts', { 'data-id': gid, 'data-email': 'pat@example.test' }); await desk.settle(); };
  await press();
  assert.match(desk.html(), /<span class="meta">Off\. pat/);
  works = true;
  await press();
  assert.deepEqual(posts.at(-1), { path: `/v1/desk/members/${ana}/guardians/${gid}/receipts`, body: { email: 'pat@example.test', on: true } });
  assert.match(desk.html(), /<span class="meta">On\. pat/);
});

test('what a family changed in the members app is listed with who, when, what it was and what it is now', async () => {
  const familyChanges = [
    { at: '2026-12-29T18:04:00.000Z', on: '2026-12-29', by: 'Pat Alder', field: 'medicalNotes', label: 'Medical notes and allergies', about: 'Ana', from: '', to: 'Peanut allergy <b>', notice: true },
    { at: '2026-12-29T18:03:00.000Z', on: '2026-12-29', by: 'Pat Alder', field: 'phone', label: 'Mobile phone', about: 'Pat Alder', from: '+15555550101', to: '+15555550109', notice: false },
    { at: '2026-12-28T18:03:00.000Z', on: '2026-12-28', by: 'Pat Alder', field: 'pickupPerson', label: 'Pickup person', about: '', from: '', to: 'Noor Okafor, Aunt, +15555550177, for every student', notice: true },
  ];
  const top = { alerts: [{ kind: 'family_change', tone: 'warn', title: 'The family changed medical notes', text: 'Pat Alder on Dec 29. See "Changed by the family" below.' }] };
  const { desk } = await open({ extra: { familyChanges, top } });
  const html = desk.html();
  for (const text of ['The family changed medical notes', 'id="part-family-changes"', 'Changed by the family', 'Medical notes and allergies · Ana', 'Dec 29, 2026 · Pat Alder', 'Peanut allergy &lt;b&gt;', '(555) 555-0109', 'Noor Okafor, Aunt, (555) 555-0177, for every student', '<span class="quiet">empty</span>']) {
    assert.ok(html.includes(text), text);
  }
  assert.match(html, /info-change notice[^]*info-change"/, 'the medical change stands out and the phone change does not');
  assert.equal(html.includes('<b>'), false);

  const none = await open();
  assert.equal(none.desk.html().includes('Changed by the family'), false);
});
