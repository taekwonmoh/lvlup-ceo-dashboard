/** "Send to a number or address" on the live desk. Invented people, a stubbed server. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { full, ok } from './live-desk-fixtures.ts';
import { openDesk, type Reply, type Sent } from './live-desk-harness.ts';

const LVLUP = ['waunakee', 'eastmad', 'verona', 'deforest'];
const TYPED = '(608) 555-0190';
const NIA = '00000000-0000-4000-8000-000000000011';

async function desk(o: { on?: boolean; mayCancel?: boolean; places?: string[]; held?: boolean; fails?: boolean; noSides?: boolean } = {}) {
  const places = o.places || [];
  const all = !places.length;
  const me = { role: all ? 'admin' : 'staff', platformRole: all ? 'owner' : 'school_lead', email: 'kim@example.test', name: 'Kim Ortega', locationIds: places, allSchools: all, canFinance: all, moneySchools: all ? null : places,
    canEnroll: true, canCancelClass: o.mayCancel !== false,
    ...(o.noSides ? {} : { sides: { list: all ? ['both', 'lvlup', 'goninja'] : ['lvlup'], start: 'lvlup', goninja: ['goninjaW', 'goninjaV'], lvlup: LVLUP, afterSchool: ['goninjaW'], camps: [] } }),
    access: { revenue: true, billing: true, payroll: false, reports: true, pos: true, events: true, messaging: true, settings: all } };
  const page = await openDesk('#messages', full, (call: Sent): Reply | undefined => {
    if (call.path === '/v1/health') return ok({ staffMessages: '1', smsDelivery: '1', emailDelivery: '1', outboundMode: 'live' });
    if (call.path === '/v1/me' || call.path === '/v1/staff/me') return ok(me);
    if (call.path === '/v1/crm-flags') return ok({ flags: { message_typed_recipient: o.on !== false } });
    if (call.path === '/v1/members') return ok({ members: [{ id: NIA, firstName: 'Nia', lastName: 'Fox', locationId: 'waunakee', status: 'active' }] });
    if (call.path === '/v1/messages/send' && call.body.confirm) {
      return o.fails ? ok({ error: { code: 'delivery_off', message: 'Text delivery is off. Nothing was sent.' } }, 409)
        : ok({ channel: call.body.channel, results: [{ memberId: 'typed', status: 'sent', to: ['+16085550190'] }], sent: true });
    }
    if (call.path === '/v1/messages/send') {
      const text = call.body.channel === 'sms';
      return ok({ channel: call.body.channel, batchSize: 20, deliveryOn: true, testMode: false, quietHours: false,
        readyIds: o.held ? [] : ['typed'], held: o.held ? [{ memberId: 'typed', name: call.body.typed, reason: 'opted_out' }] : [],
        sample: o.held ? null : { name: call.body.typed, subject: call.body.subject || '', text: call.body.body },
        recipients: o.held ? [] : [{ memberId: 'typed', name: call.body.typed, typed: call.body.typed, note: `This ${text ? 'number' : 'address'} is not on file for anyone. Check it before you send.`,
          to: [{ address: text ? '+16085550190' : String(call.body.typed).toLowerCase(), name: 'Typed by you', relation: '', on: true, optedOut: false }] }] });
    }
    return undefined;
  });
  return page;
}

test('an owner on one school types a number, reviews it as typed, and sends it by itself', async () => {
  const page = await desk();
  assert.match(page.text(), /Send to a number or address/);
  await page.click('msg-typed-on');
  assert.match(page.text(), /Mobile number/);
  assert.match(page.text(), /Sent from Waunakee\./);
  assert.match(page.text(), /One number at a time\. You see it again before anything sends\. If they opted out, it does not send\./);
  assert.doesNotMatch(page.html(), /id="aud-query"/, 'the student search steps aside');
  page.typeInto('msg-typed', TYPED);
  page.fields['msg-body'] = 'Your uniform is in.';
  await page.tap('msg-send', 'Review text to this number');
  const review = page.posts('/v1/messages/send')[0].body;
  assert.deepEqual([review.typed, review.locationId, review.memberIds, review.confirm, review.to], [TYPED, 'waunakee', [], undefined, undefined]);
  assert.match(page.text(), /Text this number\?/);
  assert.match(page.text(), /As they will see it/);
  assert.match(page.text(), /Going to this number, as you typed it\./);
  assert.match(page.html(), /<strong class="msg-to-address">\(608\) 555-0190<\/strong><span class="meta">This number is not on file for anyone\. Check it before you send\.<\/span>/);
  assert.doesNotMatch(page.html(), /data-act="msg-to"/, 'nothing to untick');
  await page.tap('msg-send-confirm', 'Send now to this number');
  const sent = page.posts('/v1/messages/send')[1].body;
  assert.deepEqual([sent.typed, sent.locationId, sent.memberIds, sent.confirm, sent.sendId], [TYPED, 'waunakee', [], true, review.sendId]);
  assert.match(page.text(), /Texted \(608\) 555-0190\./);
  assert.doesNotMatch(page.html(), /id="msg-typed"/, 'the box closes once it has gone');
});

test('an email address works the same way, and All Schools asks which school it is from', async () => {
  const page = await desk();
  await page.click('aud-channel', { 'data-channel': 'email' });
  await page.click('msg-typed-on');
  assert.match(page.text(), /Email address/);
  page.typeInto('msg-typed', 'Lee.Stone@example.test');
  page.fields['msg-subject'] = 'Uniform';
  page.fields['msg-body'] = 'It is in.';
  await page.tap('msg-send', 'Review email to this address');
  assert.match(page.text(), /Email this address\?/);
  assert.match(page.html(), /<strong class="msg-to-address">Lee\.Stone@example\.test<\/strong>/);
  await page.tap('msg-send-confirm', 'Send now to this address');
  assert.match(page.text(), /Emailed Lee\.Stone@example\.test\./);

  // A page on All Schools has no school of its own.
  const wide = await desk({ noSides: true });
  assert.match(wide.html(), /<option value="all" selected>All Schools<\/option>/);
  await wide.click('msg-typed-on');
  assert.match(wide.html(), /<label>Send from<select id="msg-typed-school"><option value="">Choose a school<\/option>/);
  wide.typeInto('msg-typed', TYPED);
  wide.fields['msg-body'] = 'Hello.';
  await wide.click('msg-send');
  assert.equal(wide.posts('/v1/messages/send').length, 0);
  assert.match(wide.text(), /Choose the school this is sent from\./);
  wide.fire('change', { target: { id: 'msg-typed-school', value: 'verona', getAttribute: () => null, closest: () => null, matches: () => false, classList: { contains: () => false } } });
  await wide.settle();
  await wide.click('msg-send');
  assert.equal(wide.posts('/v1/messages/send')[0].body.locationId, 'verona');
});

test('nothing typed, an opted-out number, and a send that fails each say so plainly', async () => {
  const empty = await desk();
  await empty.click('msg-typed-on');
  empty.fields['msg-body'] = 'Hello.';
  await empty.click('msg-send');
  assert.match(empty.text(), /Type a mobile number first\./);
  assert.equal(empty.posts('/v1/messages/send').length, 0);

  const held = await desk({ held: true });
  await held.click('msg-typed-on');
  held.typeInto('msg-typed', TYPED);
  held.fields['msg-body'] = 'Hello.';
  await held.click('msg-send');
  assert.match(held.text(), /This message cannot go to \(608\) 555-0190\. The reason is below\./);
  assert.match(held.text(), /Opted out, so nothing can be sent here \(1\): \(608\) 555-0190/);
  assert.doesNotMatch(held.html(), /data-act="msg-send-confirm"/);

  const fails = await desk({ fails: true });
  await fails.click('msg-typed-on');
  fails.typeInto('msg-typed', TYPED);
  fails.fields['msg-body'] = 'Hello.';
  await fails.click('msg-send');
  await fails.click('msg-send-confirm');
  assert.match(fails.text(), /That did not go through to \(608\) 555-0190\. Text delivery is off\. Nothing was sent\. Review and send again\. They will not get it twice\./);
  assert.match(fails.html(), /id="msg-typed"[^>]*value="\(608\) 555-0190"/, 'what was typed is still there');
});

test('with the switch off, or for a login that is not a school lead or an owner, the button is not there', async () => {
  for (const page of [await desk({ on: false }), await desk({ mayCancel: false, places: ['waunakee'] })]) {
    assert.doesNotMatch(page.text(), /Send to a number or address/);
    await page.click('msg-typed-on');
    assert.doesNotMatch(page.html(), /id="msg-typed"/);
  }
  const lead = await desk({ places: ['waunakee'] });
  assert.match(lead.text(), /Send to a number or address/);
});

test('Text or Email on a student\'s profile leaves the typed number mode, so the message goes to the student', async () => {
  for (const channel of ['text', 'email']) {
    const page = await desk();
    // An earlier message was left in "Send to a number or address", with a number still in the box.
    await page.click('msg-typed-on');
    page.typeInto('msg-typed', TYPED);
    assert.match(page.html(), /id="msg-typed"/);
    // Text or Email on Nia's profile.
    await page.click('compose-member', { 'data-id': NIA, 'data-channel': channel });
    assert.doesNotMatch(page.html(), /id="msg-typed"/, 'the typed box is gone');
    assert.doesNotMatch(page.text(), /Review (text to this number|email to this address)/);
    assert.match(page.text(), /Recipients · 1/);
    assert.match(page.text(), new RegExp(`Review ${channel} to 1 student`));
    page.fields['msg-body'] = 'Your uniform is in.';
    if (channel === 'email') page.fields['msg-subject'] = 'Uniform';
    await page.click('msg-send');
    const review = page.posts('/v1/messages/send')[0].body;
    assert.deepEqual([review.memberIds, review.typed], [[NIA], undefined], 'the review asks for the student and names no typed number');
  }
});

test('opening New Message with nobody named keeps what was typed', async () => {
  const page = await desk();
  await page.click('msg-typed-on');
  page.typeInto('msg-typed', TYPED);
  await page.click('compose-open');
  assert.match(page.html(), /id="msg-typed"[^>]*value="\(608\) 555-0190"/, 'a draft to a typed number is not thrown away by the New Message button');
});
