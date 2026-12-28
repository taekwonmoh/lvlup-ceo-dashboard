/** What is sent about a free class, when, and mostly when nothing is. Fake senders, invented people, a fixed clock. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { firstClassKit, SECRET, type Kit } from './first-class-kit.ts';
import { afterClassEmail, APPROVED_WORDS, confirmEmail, confirmText, messageSamples, MESSAGE_KEYS, runFirstClassMessages, sendChange, sendConfirmation, type Person } from '../src/first-class-messages.ts';
import { noticeDepsFor } from '../src/member-notices.ts';
import { handleUnsubscribe, unsubscribeToken, verifyUnsubscribeToken } from '../src/unsubscribe.ts';

/** What the owner really approved. The tests of how sending works approve everything for a moment. */
const REAL = [...APPROVED_WORDS];
function approveAll() {
  for (const what of ['confirm', 'reminder', 'changed', 'after_class', 'missed', 'unfinished']) for (const how of ['email', 'text']) for (const who of ['child', 'mini_tigers', 'adult', 'fitboxing', 'several']) APPROVED_WORDS.add(`${what}_${how}:${who}`);
}
function approveReal() { APPROVED_WORDS.clear(); for (const line of REAL) APPROVED_WORDS.add(line); }

let kit: Kit;
let mail: any[] = []; let texts: any[] = [];
const ENV = {
  CRM_TOKEN_SECRET: SECRET, EMAIL_DELIVERY_ENABLED: '1', SMS_DELIVERY_ENABLED: '1', AUTOMATION_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live',
  EMAIL_FROM_LVLUP: 'desk@example.test', TWILIO_MESSAGING_SERVICE_SID: 'MG' + '0'.repeat(32),
} as any;
const deps = () => ({
  ...noticeDepsFor(kit.pool as never, ENV),
  emailSender: async (msg: any) => { mail.push(msg); return { providerMessageId: 'm' + mail.length }; },
  smsSender: async (msg: any) => { texts.push(msg); return { providerMessageId: 't' + texts.length }; },
}) as never;
before(async () => { kit = await firstClassKit('crm_fc_messages'); await kit.pool.query(`update message_schedule_settings set scheduled_sending = true`); });
beforeEach(async () => { approveAll(); mail = []; texts = []; await kit.wipe(); await kit.pool.query(`truncate outbound_message_log`); await turn({}); });
after(() => kit.pool.end());
const turn = (messages: Record<string, boolean>) => kit.pool.query(`update first_class_settings set messages = $1::jsonb where location_id = 'verona'`, [JSON.stringify(messages)]);
/** Noon in Chicago, some days from now, so quiet hours never matter by accident. */
const noon = async (days: number, clock = '12:00') => (await kit.one(`select (((now() at time zone 'America/Chicago')::date + $1::int + $2::time) at time zone 'America/Chicago') as at`, [days, clock])).at as Date;
async function booked(at: Date, over: Record<string, unknown> = {}) {
  const classId = await kit.klass({ at, capacity: 9 });
  const got = await kit.book([{ classId }], over);
  assert.equal(got.status, 200, got.text);
  return String((await kit.one(`select id from bookings where session_id = $1`, [classId])).id);
}
const all = Object.fromEntries(MESSAGE_KEYS.map(key => [key, true]));

test('everything is off at first, and off means nothing is sent', async () => {
  const id = await booked(await noon(3), { texts: true });
  assert.deepEqual(await sendConfirmation(kit.pool, ENV, [id], await noon(0), deps()), { email: false, text: false });
  assert.deepEqual(await sendChange(kit.pool, ENV, id, 'moved', await noon(0), deps()), { email: false, text: false });
  assert.deepEqual(await runFirstClassMessages(kit.pool, ENV, await noon(2), deps()), { ran: false, sent: 0 });
  assert.equal(mail.length + texts.length, 0);
});

test('the confirmation has the real time and the private link, goes out once, and the log hides the link', async () => {
  await turn({ confirm_email: true, confirm_text: true });
  const id = await booked(await noon(3), { texts: true });
  const now = await noon(0);
  assert.deepEqual(await sendConfirmation(kit.pool, ENV, [id], now, deps()), { email: true, text: true });
  assert.deepEqual(await sendConfirmation(kit.pool, ENV, [id], now, deps()), { email: true, text: true }, 'already sent is still a yes');
  assert.equal(mail.length, 1); assert.equal(texts.length, 1);
  assert.equal(mail[0].to, 'dana@example.test');
  const body = JSON.stringify(mail[0]);
  assert.match(body, /at 12:00 PM/); assert.match(body, /my-class#t=/);
  assert.equal(await kit.count(`outbound_message_log where row_to_json(outbound_message_log)::text like '%my-class%'`), 0);
});

test('no yes to texts means no text, and only the switched-on channel is used', async () => {
  await turn({ confirm_email: true, confirm_text: true });
  const id = await booked(await noon(3));
  assert.deepEqual(await sendConfirmation(kit.pool, ENV, [id], await noon(0), deps()), { email: true, text: false });
  assert.equal(texts.length, 0);
});

test('a test copy or a redirect never claims the family was told', async () => {
  await turn({ confirm_email: true });
  const id = await booked(await noon(3));
  assert.equal((await sendConfirmation(kit.pool, { ...ENV, OUTBOUND_MODE: '' }, [id], await noon(0), deps())).email, false);
  assert.equal((await sendConfirmation(kit.pool, { ...ENV, EMAIL_DELIVERY_ENABLED: '0' }, [id], await noon(0), deps())).email, false);
});

test('a text at night waits, is not claimed, and goes in the morning', async () => {
  await turn({ confirm_text: true });
  const id = await booked(await noon(3), { texts: true });
  assert.equal((await sendConfirmation(kit.pool, ENV, [id], await noon(0, '23:00'), deps())).text, false);
  assert.equal(texts.length, 0);
  await runFirstClassMessages(kit.pool, ENV, await noon(1, '08:15'), deps());
  assert.equal(texts.length, 1);
});

test('a text held for the night is dropped when it is no longer true', async () => {
  const cases: Array<[string, (id: string) => Promise<unknown>]> = [
    ['canceled', id => kit.pool.query(`update bookings set status = 'cancelled' where id = $1`, [id])],
    ['moved', async id => kit.pool.query(`update bookings set session_id = $2 where id = $1`, [id, await kit.klass({ at: await noon(4), capacity: 9 })])],
    ['switched off', () => turn({})],
    ['no more yes to texts', () => kit.pool.query(`update leads set text_consent_at = null`)],
    ['another phone', () => kit.pool.query(`update leads set phone = '+16085550155'`)],
  ];
  for (const [name, change] of cases) {
    await kit.wipe(); await kit.pool.query(`truncate outbound_message_log`);
    await turn({ confirm_text: true });
    const id = await booked(await noon(3), { texts: true });
    await sendConfirmation(kit.pool, ENV, [id], await noon(0, '23:00'), deps());
    assert.equal(await kit.count(`outbound_message_log where status = 'deferred'`), 1, name);
    await change(id);
    await runFirstClassMessages(kit.pool, ENV, await noon(1, '08:15'), deps());
    if (name === 'switched off') { await turn({ after_class: true }); await runFirstClassMessages(kit.pool, ENV, await noon(1, '08:30'), deps()); }
    assert.equal(texts.length, 0, name);
    assert.equal((await kit.one(`select reason from outbound_message_log`)).reason, 'out_of_date', name);
  }
});

test('each press writes to the address typed in it, whichever child is first', async () => {
  await turn({ confirm_email: true });
  const at = await noon(3); const id = await kit.klass({ at, capacity: 9 });
  const now = await noon(0);
  const ids = async (email: string) => (await kit.pool.query(`select b.id from bookings b join leads l on l.id = b.lead_id where l.email = $1 order by b.created_at`, [email])).rows.map(row => String(row.id));
  for (const [n, students] of [['Ava', 'Ben'], ['Ben', 'Ava']].entries()) {
    const email = `new${n}@example.test`;
    await kit.pool.query(`truncate first_class_requests, bookings, attendance, leads cascade`);
    await kit.book([{ first: 'Ava', classId: id }]);
    mail = [];
    // The phone is the one on the old lead, the email is new.
    const got = await kit.book(students.map(first => ({ first, classId: id })), { parent: { email } });
    assert.equal(got.status, 200, got.text);
    const made = await ids(email);
    assert.equal(made.length, 2);
    await sendConfirmation(kit.pool, ENV, made, now, deps());
    assert.deepEqual(mail.map(row => row.to), [email], students.join());
  }
});

/** Through the real routes, with the mail service faked. */
async function withFakeMail(run: (book: (form: unknown, ip: string) => Promise<any>) => Promise<void>) {
  const real = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init: any) => {
    mail.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify({ id: 'm' + mail.length }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as never;
  try {
    await run((form, ip) => kit.api('POST', '/v1/public/first-classes/book', form, undefined, { env: { ...ENV, RESEND_API_KEY: 'fake' }, headers: { 'cf-connecting-ip': '2a06:98c0:3600::103', 'x-lvlup-visitor': ip } }));
  } finally { globalThis.fetch = real; }
}

test('one press sent eighty times with new addresses writes to four of them', async () => {
  await turn({ confirm_email: true });
  const id = await kit.klass({ capacity: 5 });
  const form = kit.form([{ classId: id }]);
  await withFakeMail(async book => {
    for (let n = 0; n < 80; n++) await book({ ...form, parent: { ...form.parent, email: `list${n}@example.test`, phone: '60855' + (50100 + n) } }, `198.51.100.${n}`);
  });
  assert.equal(mail.length, 4);
});

test('whoever types a known phone reads only the names they typed, and the lead keeps its blank', async () => {
  await turn(all);
  const at = await noon(2);
  const id = await kit.klass({ at, capacity: 5 });
  await kit.pool.query(`insert into leads (location_id, guardian_name, guardian_first_name, phone, child_name, first_name, source) values
    ('verona', 'Robin Known', 'Robin', '+16085550100', 'Ava Lou', 'Ava Lou', 'desk'), ('verona', 'Lee Hidden', 'Lee', '+16085550199', null, null, 'meta')`);
  const parent = { first: 'Sam', last: 'Sample' };
  await withFakeMail(async book => {
    assert.deepEqual((await book(kit.form([{ classId: id }], { parent: { ...parent, email: 'sam@example.test' } }), '198.51.100.1')).json.told, { email: true, text: false });
    assert.equal((await book(kit.form([{ classId: id, first: 'Zoe' }], { parent: { ...parent, email: 'sam2@example.test', phone: '6085550199' } }), '198.51.100.2')).status, 200);
  });
  assert.deepEqual(mail.map(row => row.to).flat(), ['sam@example.test', 'sam2@example.test']);
  for (const row of mail) assert.match(row.text, /^Hey Sam,/);
  assert.equal(await kit.count(`leads`), 2, 'both matched');
  assert.equal(await kit.count(`leads where email is not null`), 0);
  // This booking's own later messages go to who booked it, with the same names.
  mail = [];
  await kit.pool.query(`update bookings set booked_at = now() - interval '9 hours', created_at = now() - interval '9 hours'`);
  await runFirstClassMessages(kit.pool, ENV, await noon(1), deps());
  assert.deepEqual(mail.map(row => row.to).sort(), ['sam2@example.test', 'sam@example.test']);
  assert.doesNotMatch(JSON.stringify(mail), /Robin|Lee|Known|Hidden|Lou/);
  // Staff say it is not theirs. Nothing more goes there.
  mail = [];
  const row = await kit.one(`select b.id as booking, r.id as request, b.lead_id from bookings b join first_class_requests r on r.id = b.first_class_request_id where r.typed->>'email' = 'sam@example.test'`);
  assert.equal((await kit.api('POST', `/v1/first-classes/requests/${row.request}/contact`, { leadId: row.lead_id, theirs: false }, kit.login('front_desk'))).status, 200);
  assert.deepEqual(await sendChange(kit.pool, ENV, row.booking, 'canceled', await noon(0), deps()), { email: false, text: false });
  assert.equal(mail.length, 0);
});

test('a lead this press added follows what staff corrected on it', async () => {
  await turn({ confirm_email: true });
  const id = await booked(await noon(3));
  await kit.pool.query(`update leads set guardian_first_name = 'Danielle', guardian_name = 'Danielle Example', first_name = 'Avery', child_name = 'Avery'`);
  await sendConfirmation(kit.pool, ENV, [id], await noon(0), deps());
  assert.match(mail[0].subject, /^Avery is booked/);
  assert.match(mail[0].text, /^Hey Danielle,/);
});

test('sent to somebody else is not sent to this family', async () => {
  await turn({ confirm_email: true });
  const id = await booked(await noon(3));
  const now = await noon(0);
  await sendConfirmation(kit.pool, ENV, [id], now, deps());
  await kit.pool.query(`update leads set email = 'typo-fixed@example.test'`);
  assert.deepEqual(await sendConfirmation(kit.pool, { ...ENV, EMAIL_DELIVERY_ENABLED: '0' }, [id], now, deps()), { email: false, text: false });
  assert.equal((await sendConfirmation(kit.pool, ENV, [id], now, deps())).email, true);
  assert.deepEqual(mail.map(row => row.to), ['dana@example.test', 'typo-fixed@example.test']);
});

test('one address gets a few of these a day, however many bookings name it', async () => {
  await turn({ changed: true });
  const now = await noon(0);
  for (let n = 0; n < 3; n++) {
    const id = await booked(await noon(3 + n), { parent: { email: 'dana@example.test', phone: `608555011${n}` } });
    for (let hour = 0; hour < 5; hour++) {
      await kit.pool.query(`update bookings set family_changed_at = $2 where id = $1`, [id, new Date(now.getTime() + hour * 1000)]);
      await kit.pool.query(`update class_sessions set starts_at = starts_at + interval '1 minute' where id = (select session_id from bookings where id = $1)`, [id]);
      await sendChange(kit.pool, ENV, id, 'moved', now, deps());
    }
  }
  assert.equal(mail.length, 8);
});

test('the reminder goes the day before, once, and not after a cancel', async () => {
  await turn(all);
  const id = await booked(await noon(3), { texts: true });
  await booked(await noon(3, '13:00'), { parent: { email: 'two@example.test', phone: '6085550111' } });
  await kit.pool.query(`update bookings set status = 'cancelled' where id <> $1`, [id]);
  await runFirstClassMessages(kit.pool, ENV, await noon(2, '09:00'), deps());
  assert.equal(mail.length, 0, 'before 10');
  await runFirstClassMessages(kit.pool, ENV, await noon(2, '10:15'), deps());
  await runFirstClassMessages(kit.pool, ENV, await noon(2, '10:30'), deps());
  assert.deepEqual([mail.length, texts.length], [1, 1]);
  assert.match(JSON.stringify(mail[0]), /tomorrow/);
});

test('after class and did not come follow the mark, wait for automation sending, and stop when it is undone', async () => {
  await turn(all);
  const id = await booked(await noon(3), { texts: true });
  const at = await noon(3, '14:00');
  await runFirstClassMessages(kit.pool, ENV, at, deps());
  assert.equal(mail.length, 0, 'nobody marked them');
  const { lead_id, session_id } = await kit.one(`select lead_id, session_id from bookings where id = $1`, [id]);
  await kit.pool.query(`insert into attendance (session_id, lead_id, location_id, attended_on, status, source) values ($1, $2, 'verona', $3, 'present', 'staff')`, [session_id, lead_id, at]);
  await runFirstClassMessages(kit.pool, { ...ENV, AUTOMATION_DELIVERY_ENABLED: '0' }, at, deps());
  assert.equal(mail.length, 0);
  await runFirstClassMessages(kit.pool, ENV, at, deps());
  assert.equal(mail.length, 1);
  assert.match(JSON.stringify(mail[0]), /favorite part/);
  assert.match(JSON.stringify(mail[0]), /[Ss]top these emails/);
  await kit.pool.query(`delete from attendance`);
  await kit.pool.query(`update bookings set status = 'no_show' where id = $1`, [id]);
  await runFirstClassMessages(kit.pool, ENV, await noon(4, '10:15'), deps());
  assert.equal(mail.length, 2);
  assert.match(mail[1].subject, /We missed Ava/);
});

test('a stop, also an old link that stops everything, holds back follow-ups and never the confirmation or the reminder', async () => {
  await turn(all);
  const press = (token: string) => handleUnsubscribe({ method: 'POST', parts: ['v1', 'unsubscribe'], token, env: ENV, pool: kit.pool as never });
  const attended = async (id: string, at: Date) => {
    const { lead_id, session_id } = await kit.one(`select lead_id, session_id from bookings where id = $1`, [id]);
    await kit.pool.query(`insert into attendance (session_id, lead_id, location_id, attended_on, status, source) values ($1, $2, 'verona', $3, 'present', 'staff')`, [session_id, lead_id, at]);
  };
  const env = { ...ENV, CRM_PUBLIC_BASE_URL: 'https://example.test' };
  let link = '';
  for (const stop of ['', 'all', 'the link in the follow-up']) {
    await kit.wipe();
    await kit.pool.query(`truncate outbound_message_log`);
    mail = [];
    if (stop) await press(stop === 'all' ? unsubscribeToken(SECRET, 'dana@example.test', 'all')! : link);
    const id = await booked(await noon(3));
    assert.equal((await sendConfirmation(kit.pool, env, [id], await noon(0), deps())).email, true, `confirmation after: ${stop}`);
    await runFirstClassMessages(kit.pool, env, await noon(2, '10:15'), deps());
    assert.equal(mail.length, 2, `reminder after: ${stop}`);
    await attended(id, await noon(3));
    await runFirstClassMessages(kit.pool, env, await noon(3, '14:00'), deps());
    assert.equal(mail.length, stop ? 2 : 3, `follow-up after: ${stop}`);
    if (!stop) {
      link = decodeURIComponent(/unsubscribe\?t=(\S+)/.exec(mail[2].text)![1]);
      assert.equal(verifyUnsubscribeToken(SECRET, link)?.scope, 'marketing');
    }
    await kit.pool.query(`truncate message_suppressions, newsletter_optouts`);
  }
  await kit.pool.query(`insert into message_suppressions (channel, address, reason) values ('email', 'dana@example.test', 'bounced')`);
  await kit.wipe();
  assert.equal((await sendConfirmation(kit.pool, env, [await booked(await noon(3))], await noon(0), deps())).email, false, 'a mailbox that does not exist');
  await kit.pool.query(`truncate message_suppressions`);
});

test('somebody who could not finish is asked once, at the email they typed', async () => {
  await turn({ unfinished: true });
  const id = await kit.klass({ at: await noon(3), capacity: 1 });
  await kit.book([{ first: 'Zed', classId: id }], { parent: { phone: '6085550111', email: 'zed@example.test' } });
  assert.equal((await kit.book([{ classId: id }])).status, 409);
  await kit.pool.query(`update first_class_requests set created_at = $1::timestamptz - interval '20 minutes'`, [await noon(1)]);
  for (let i = 0; i < 2; i++) await runFirstClassMessages(kit.pool, ENV, await noon(1), deps());
  assert.deepEqual(mail.map(row => row.to), ['dana@example.test']);
});

test('the owner reads the same words families get, with the credit only when it is on', () => {
  const kid: Person = { school: 'verona', parent: 'Dana', first: 'Ava', adult: false, program: 'tigers', when: 'Tue, Jan 5 at 4:30 PM', time: '4:30 PM', link: '(their private link)' };
  const samples = messageSamples('verona', 0);
  assert.deepEqual(samples.map(row => row.key), [...MESSAGE_KEYS]);
  assert.equal(samples[0].samples[0].text, confirmEmail([kid]).text);
  assert.equal(samples[1].samples[0].text, confirmText(kid));
  assert.doesNotMatch(afterClassEmail(kid, 0).text, /credit|\$/);
  assert.match(afterClassEmail(kid, 10000).text, /free uniform plus a \$100 tuition credit/);
  for (const row of samples) for (const item of row.samples) assert.doesNotMatch(item.text, /undefined|null|\{|—/);
});

const APPROVED_EMAIL = `Hey Dana,

Ava is all set for a free first class at LVLUP DeForest: Tue, Jan 5 at 4:30 PM.

Watch this 2-minute video before your first class: https://lvlupma.com/watch?v=120

Before you come:

Where: 7125 River Rd, DeForest, WI 53532
Wear comfortable athletic clothes. No uniform needed.
Bring a water bottle.
Arrive 10 minutes early so we can welcome you and introduce Ava to the instructor.
Parents watch from the lobby, so Ava can focus on the mat.

Bring a friend! Kids feel more comfortable trying something new with a buddy. Just reply with their name and we'll save them a spot. If your friend enrolls, Ava gets to play the LVLUP dice game for a referral prize, and everyone wins.

Something come up? Change or cancel here: (their private link) Or just reply to this email.

See you soon,
Team LVLUP`;

test('the approved words are the ones the owner read, letter for letter', () => {
  approveReal();
  assert.deepEqual([...REAL].sort(), ['confirm_email:child', 'confirm_text:child', 'missed_text:child', 'reminder_text:child'], 'the live paths keep the Dec 25 words while follow-ups are off');
  const by = Object.fromEntries(messageSamples('deforest', 10000).flatMap(item => item.samples.map(sample => [`${item.key}/${sample.about}`, sample])));
  assert.equal(by['confirm_email/Child'].subject, "Ava is booked! Here's what to expect");
  assert.equal(by['confirm_email/Child'].text.slice(0, APPROVED_EMAIL.length), APPROVED_EMAIL);
  assert.equal(by['confirm_text/Child'].text, 'Ava is booked for a free class at LVLUP DeForest, Tue, Jan 5 at 4:30 PM! Arrive 10 min early, comfy clothes + water. Need a new time? (their private link) or just reply. - Team LVLUP');
  assert.equal(by['reminder_text/Child'].text, "Reminder: Ava's free class at LVLUP DeForest is tomorrow at 4:30 PM. Arrive 10 min early. Need a new time? (their private link) - Team LVLUP");
  assert.equal(by['missed/Child, text'].text, 'We missed Ava at LVLUP DeForest. Want a new time? Just reply. - Team LVLUP');
  assert.match(by['confirm_email/Fitboxing'].text, /We'll loan you gloves, or you can bring your own or purchase ours before class\./);
  assert.equal(by['confirm_email/Fitboxing'].text.includes('wraps'), false);
  assert.equal(Object.values(by).every(sample => sample.approved), true);
});

test('the page with the words for the owner has every line families can get, and says which are approved', () => {
  approveReal();
  const page = readFileSync(new URL('../docs/free-class-release/free-class-live-words.md', import.meta.url), 'utf8');
  const [yes, waiting] = page.split('## Waiting for a yes');
  for (const item of messageSamples('waunakee', 10000)) {
    for (const sample of item.samples) {
      const lines = [sample.subject ? `Subject: ${sample.subject}` : '', ...sample.text.split('\n\nLVLUP Waunakee\n')[0].split('\n')].filter(Boolean);
      for (const line of lines) assert.ok((sample.approved ? yes : page).includes(`\n${line}\n`), `${item.name}, ${sample.about}: ${line}`);
      assert.equal((sample.approved ? yes : waiting).includes(`**${item.name}`), true, item.name);
    }
  }
});

test('with follow-ups off, only the Dec 25 words reach a family', async () => {
  approveReal();
  await turn(all);
  const now = await noon(0);
  const idsOf = async (classId: string) => (await kit.pool.query(`select id from bookings where session_id = $1 order by created_at, id`, [classId])).rows.map(row => String(row.id));
  const make = async (n: number, students: Array<Record<string, unknown>>, klass: Record<string, unknown> = {}) => {
    const classId = await kit.klass({ at: await noon(3), capacity: 9, ageMin: 3, ageMax: null, ...klass });
    const got = await kit.book(students.map(row => ({ classId, ...row })), { texts: true, parent: { email: `f${n}@example.test`, phone: `60855501${n}0` } });
    assert.equal(got.status, 200, got.text);
    return idsOf(classId);
  };
  const say = (ids: string[]) => sendConfirmation(kit.pool, ENV, ids, now, deps());
  const child = await make(1, [{}]);
  assert.deepEqual(await say(child), { email: true, text: true });
  assert.deepEqual(await say(await make(2, [{ age: '4' }], { program: 'mini_tigers' })), { email: false, text: true }, 'Mini Tigers: the text is the same as for any child, the email is not');
  assert.deepEqual(await say(await make(3, [{ self: true, first: 'Dana', last: 'Example', age: '34' }], { program: 'adults' })), { email: false, text: false }, 'an adult');
  assert.deepEqual(await say(await make(4, [{ age: '19' }], { program: 'beginners' })), { email: false, text: false }, 'a grown child booked by a parent');
  assert.deepEqual(await say(await make(5, [{ age: '16' }], { program: 'fitboxing' })), { email: false, text: false }, 'Fitboxing');
  const two = await make(6, [{}, { first: 'Ben' }]);
  assert.equal((await say(two)).email, false, 'two children in one email');
  assert.ok(mail.length === 1 && mail[0].to === 'f1@example.test');
  texts = []; mail = [];
  assert.deepEqual(await sendChange(kit.pool, ENV, child[0], 'moved', now, deps()), { email: false, text: false });
  assert.deepEqual(await sendChange(kit.pool, ENV, child[0], 'canceled', now, deps()), { email: false, text: false });
  await runFirstClassMessages(kit.pool, ENV, await noon(2, '10:15'), deps());
  assert.equal(mail.length, 0, 'no reminder email');
  assert.equal(texts.length, 4, 'one reminder text for each child: one, one Mini Tiger, and two');
  for (const row of texts) assert.match(JSON.stringify(row), /Reminder: (Ava|Ben)'s free class/);
  texts = [];
  await kit.pool.query(`update bookings set status = 'no_show' where id = $1`, [child[0]]);
  await runFirstClassMessages(kit.pool, ENV, await noon(4, '10:15'), deps());
  assert.equal(mail.length, 0, 'no missed email');
  assert.deepEqual([texts.length, /We missed Ava at LVLUP Verona\. Want a new time\? Just reply\. - Team LVLUP/.test(JSON.stringify(texts[0]))], [1, true]);
});

test('a text held for the night does not go when its words are no longer approved', async () => {
  approveReal();
  await turn({ confirm_text: true });
  const id = await booked(await noon(3), { texts: true });
  await sendConfirmation(kit.pool, ENV, [id], await noon(0, '23:00'), deps());
  await kit.pool.query(`update leads set child_age = '19'`);
  await runFirstClassMessages(kit.pool, ENV, await noon(1, '08:15'), deps());
  assert.equal(texts.length, 0);
});
