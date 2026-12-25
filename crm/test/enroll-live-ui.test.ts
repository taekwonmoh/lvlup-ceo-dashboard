/** The live enrollment form on its own: the price on the screen, a lost answer, and picking a lead. Invented people. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

type Res = { ok: boolean; status: number; body: any; offline?: boolean };
const ok = (body: unknown): Res => ({ ok: true, status: 200, body });
const no = (status: number, code: string, message: string, more = {}): Res => ({ ok: false, status, body: { error: { code, message }, ...more } });
const LOST: Res = { ok: false, status: 0, body: null, offline: true };
const PLANS = { plans: [{ planId: 'p6', group: 'Standard', name: 'Standard', offered: true, amountCents: 110000, pays: 'every 6 months, paid up front' }], canSeeOld: true };
const quote = (cents: number) => ok({ firstPaymentOn: '2026-12-24', amountCents: cents, cardCents: cents, bankCents: cents, lines: [{ planName: 'Standard', amountCents: cents, pays: 'every 6 months, paid up front', nextPaymentOn: '2027-06-24' }] });

async function form(answer: (path: string, body: any) => Res | undefined, leadId?: string) {
  const sent: { path: string; body: any }[] = [];
  const opened: string[] = [];
  const register: unknown[] = [];
  const focused: string[] = [];
  const parts: Record<string, any> = { '.en-scroll': { scrollTop: 0 }, '[role=alert]': { scrollIntoView() {} }, '[data-enl-quote]': { innerHTML: '' } };
  const host: any = { id: '', innerHTML: '', remove() {}, querySelector: (sel: string) => parts[sel] ?? null };
  let there = false;
  const context: any = {
    console, Date, Promise, Number, setTimeout: (fn: () => void) => { setImmediate(fn); return 1; }, clearTimeout() {}, confirm: () => true,
    document: { getElementById: () => (there ? host : null), createElement: () => host, body: { appendChild() { there = true; } }, addEventListener() {}, removeEventListener() {}, activeElement: null,
      querySelector: (sel: string) => (sel.startsWith('.enl-intro') ? { focus: () => focused.push(sel) } : null) },
  };
  context.window = context;
  vm.runInNewContext(readFileSync(new URL('../ui/enroll-live.js', import.meta.url), 'utf8'), context);
  const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve)); };
  context.CrmEnrollLive.open({
    today: '2026-12-24', schools: [{ id: 'waunakee', name: 'Waunakee' }], apiBase: () => '', reload() {}, openProfile: (id: string) => opened.push(id),
    takePayment: (...args: unknown[]) => register.push(JSON.parse(JSON.stringify(args))),
    api: async (path: string, options: any) => {
      if (options?.method === 'POST') sent.push({ path, body: options.body });
      return answer(path, options?.body) ?? (path.startsWith('/v1/enroll/plans') ? ok(PLANS) : path === '/v1/enroll/quote' ? quote(110000) : ok({ requests: [] }));
    },
  }, 'waunakee', leadId);
  await settle();
  return {
    sent, opened, register, focused,
    /** The keyboard is on this answer button. */
    standOn: (i: string, id: string) => { context.document.activeElement = { getAttribute: (name: string) => ({ 'data-enl-act': 'intro', 'data-i': i, 'data-id': id } as Record<string, string>)[name] ?? null }; },
    price: () => String(parts['[data-enl-quote]'].innerHTML), html: () => host.innerHTML + parts['[data-enl-quote]'].innerHTML,
    type: async (key: string, value: string) => { host.oninput({ target: { value, getAttribute: () => key } }); await settle(); },
    typeNow: (key: string, value: string) => host.oninput({ target: { value, getAttribute: () => key } }),
    click: async (act: string, id = '', i = '0') => { host.onclick({ target: { classList: { contains: () => false }, closest: () => ({ getAttribute: (name: string) => (name === 'data-id' ? id : name === 'data-i' ? i : act) }) } }); await settle(); },
    saves: () => sent.filter(row => row.path === '/v1/enroll/household'),
  };
}

test('the price on the screen goes with the enrollment, and nothing is sent before there is one', async () => {
  const f = await form(path => path === '/v1/enroll/household' ? ok({ persisted: true, members: [{ memberId: 'm1', name: 'Kit Sample', planName: 'Standard', amountCents: 110000, nextPaymentOn: '2027-06-24' }], firstPaymentOn: '2026-12-24', billingReady: true, autoBilling: true }) : undefined);
  f.typeNow('s0.planId', 'p6');
  await Promise.all([f.click('enroll')]);
  assert.equal(f.saves().length, 0, 'the price was not on the screen yet');
  assert.match(f.html(), /The price is still being worked out/);
  assert.match(f.html(), /\$1,100\.00/);
  assert.doesNotMatch(f.html(), /first class/);
  await f.click('enroll');
  assert.equal(f.saves()[0].body.students[0].quotedCents, 110000);
  assert.match(f.html(), /Kit Sample is enrolled\./);
});

test('a price that moved is shown again before anyone is enrolled', async () => {
  let cents = 110000;
  const f = await form(path => path === '/v1/enroll/quote' ? quote(cents) : path === '/v1/enroll/household' ? no(409, 'price_changed', 'The price changed since you looked. Nothing was saved. Check it and try again.') : undefined);
  await f.type('s0.planId', 'p6');
  cents = 130000;
  await f.click('enroll');
  assert.match(f.html(), /The price changed since you looked/);
  assert.match(f.html(), /\$1,300\.00/);
  assert.doesNotMatch(f.html(), /is enrolled/);
});

test('a lost answer is not called unsaved, and the next press opens the student it saved', async () => {
  const answers = [LOST, no(409, 'already_member', 'Kit already has a membership at Waunakee. Nothing new was saved.', { memberId: 'm9' })];
  const f = await form(path => path === '/v1/enroll/household' ? answers.shift() : undefined);
  await f.type('s0.planId', 'p6');
  await f.click('enroll');
  assert.match(f.html(), /No answer came back, so this may have been saved\. Look the student up before you try again\./);
  assert.doesNotMatch(f.html(), /Nothing was saved/);
  await f.click('enroll');
  assert.match(f.html(), /already has a membership/);
  await f.click('open-existing');
  assert.deepEqual(f.opened, ['m9']);
});

test('picking a lead keeps the membership and birthday already typed, never another child’s birthday', async () => {
  const lead = (name: string) => ok({ leadId: 'l-' + name, locationId: 'waunakee', guardian: { firstName: 'Pat', lastName: 'Lead' }, students: [{ firstName: name, lastName: 'Lead' }] });
  const f = await form(path => path.startsWith('/v1/enroll/lead/') ? lead(path.slice(-3)) : undefined);
  await f.type('s0.planId', 'p6');
  await f.type('s0.birthDate', '2016-05-04');
  const quotes = () => f.sent.filter(row => row.path === '/v1/enroll/quote').length;
  const before = quotes();
  await f.click('lead-pick', 'Kit');
  assert.match(f.html(), /value="2016-05-04"/);
  assert.match(f.html(), /value="p6" selected/);
  assert.equal(quotes(), before + 1, 'the price is worked out again for what is on the form now');
  await f.click('lead-pick', 'Sam');
  assert.doesNotMatch(f.html(), /value="2016-05-04"/);
});

test('unused credit on file is said after enrolling, because the payment is less than the price shown', async () => {
  const done = async (creditCents: number, amountCents = 110000) => {
    const f = await form(path => path === '/v1/enroll/household' ? ok({ persisted: true, members: [{ memberId: 'm1', name: 'Kit Sample', planName: 'Standard', amountCents }], firstPaymentOn: '2026-12-24', billingReady: true, autoBilling: true, creditCents }) : undefined);
    await f.type('s0.planId', 'p6');
    await f.click('enroll');
    assert.match(f.html(), /Kit Sample is enrolled\./);
    return f.html();
  };
  assert.match(await done(5000), /\$50\.00 of unused tuition credit on file\. It comes off their next payments charged here/);
  assert.doesNotMatch(await done(0), /unused tuition credit/);
  assert.doesNotMatch(await done(5000, 0), /unused tuition credit/);
});

/* ---- the same-day intro credit ---- */

const TODAY = '2026-12-24';
type Intro = { code: string; words: string; question?: string; hint?: string; days?: string[]; creditCents?: number; takenBy?: string; crmCents?: number };
const quoted = (intros: Intro[], over: Record<string, any> = {}, price = 20900) => {
  const lines = intros.map(intro => {
    const creditCents = intro.creditCents || 0;
    const dueCents = Math.max(0, price - creditCents) - (over.otherCreditCents || 0);
    return { planName: 'LVLUP Monthly', amountCents: price, pays: 'a month', nextPaymentOn: '2027-01-24', otherCreditCents: 0, dueCents, carryCents: Math.max(0, creditCents - price), cardCents: dueCents, bankCents: dueCents, ...over, intro: { hint: '', question: '', days: [], creditCents: 0, takenBy: 'crm', ...intro } };
  });
  const sum = (key: 'amountCents' | 'dueCents') => lines.reduce((total, line) => total + line[key], 0);
  return ok({ firstPaymentOn: TODAY, amountCents: sum('amountCents'), dueCents: sum('dueCents'), cardCents: sum('dueCents'), bankCents: sum('dueCents'), lines });
};
/** Answers like the server for a student with nothing on file. */
const introServer = (takenBy: string, days = [TODAY]) => (path: string, body: any) => path !== '/v1/enroll/quote' ? undefined : quoted(body.students.map((s: any) => {
  const question = `Was ${s.firstName}’s intro class today?`;
  if (!s.firstName) return { code: 'ask', words: 'Enter the student’s name to see if the same-day intro credit applies.' };
  if (s.introOn === 'no') return { code: 'said_no', words: 'No intro credit: the intro class was not today.', question, days };
  return s.introOn ? { code: 'given', words: 'Intro class today: $100 off.', question, days, creditCents: 10000, takenBy } : { code: 'ask', words: question, question, days, hint: 'They are booked for 5:00 PM today.' };
}));
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

test('nobody is enrolled before the intro class question is answered, and no answer is picked for them', async () => {
  const f = await form(introServer('crm'));
  await f.type('s0.planId', 'p6');
  assert.match(text(f.html()), /Enter the student’s name to see if the same-day intro credit applies/);
  await f.type('s0.firstName', '<b>Ana');
  assert.match(f.html(), /Was &lt;b&gt;Ana’s intro class today\?/);
  assert.doesNotMatch(f.html(), /<b>Ana/);
  assert.match(text(f.html()), /They are booked for 5:00 PM today\./);
  assert.equal(f.html().match(/aria-pressed="false"/g)!.length, 2);
  assert.doesNotMatch(f.html(), /aria-pressed="true"/);
  await f.click('enroll');
  assert.equal(f.saves().length, 0);
  assert.match(text(f.html()), /Answer the intro class question for &lt;b&gt;Ana, then press Enroll/);
});

test('Yes takes $100.00 off on the screen, and the answer and the credit go with the enrollment', async () => {
  const answer = introServer('crm');
  const f = await form((path, body) => path === '/v1/enroll/household' ? ok({
    persisted: true, firstPaymentOn: TODAY, billingReady: true, autoBilling: true, creditCents: 0,
    members: [{ memberId: 'm1', name: 'Ana Sample', planName: 'LVLUP Monthly', amountCents: 20900, pays: 'a month', dueCents: 10900, carryCents: 0, otherCreditCents: 0, introCredit: { code: 'given', words: '', creditCents: 10000, takenBy: 'crm' } }],
  }) : answer(path, body));
  await f.type('s0.planId', 'p6');
  await f.type('s0.firstName', 'Ana');
  await f.click('intro', TODAY);
  const seen = text(f.html());
  assert.match(seen, /Ana · LVLUP Monthly \$209\.00/);
  assert.match(seen, /Same-day intro credit −\$100\.00 Intro class today: \$100 off\./);
  assert.match(seen, /First payment \$109\.00/);
  assert.match(f.html(), /aria-pressed="true"[^>]*>Yes</);
  assert.doesNotMatch(seen, /GymDesk/);
  await f.click('enroll');
  assert.deepEqual([f.saves()[0].body.students[0].introOn, f.saves()[0].body.students[0].quotedCents, f.saves()[0].body.students[0].quotedCreditCents], [TODAY, 20900, 10000]);
  assert.match(text(f.html()), /First payment for Ana: \$109\.00 \. That is \$209\.00 less the \$100\.00 same-day intro credit\./);
  assert.doesNotMatch(f.html(), /data-enl-act="register"/, 'the card is charged for them');
});

test('while GymDesk collects, the form and the done screen tell the desk to take it off, and never say it was', async () => {
  const answer = introServer('desk');
  const f = await form((path, body) => path === '/v1/enroll/household' ? ok({
    persisted: true, firstPaymentOn: TODAY, billingReady: false, autoBilling: false, creditCents: 0,
    members: [{ memberId: 'm1', membershipId: 'ms-1', name: 'Ana Sample', planName: 'LVLUP Monthly', amountCents: 20900, pays: 'a month', dueCents: 10900, carryCents: 0, introCredit: { code: 'given', words: '', creditCents: 10000, takenBy: 'desk' } }],
  }) : answer(path, body));
  await f.type('s0.planId', 'p6');
  await f.type('s0.firstName', 'Ana');
  await f.click('intro', TODAY);
  const sentence = /GymDesk still collects tuition at this school, so the CRM will not take this off\. Take \$100\.00 off Ana’s first payment yourself, one time: in GymDesk if you set them up there, or at the desk\. Collect \$109\.00, not \$209\.00\./;
  assert.match(text(f.html()), sentence);
  await f.click('enroll');
  assert.match(text(f.html()), sentence);
  await f.click('register');
  assert.deepEqual(f.register, [['m1', 'waunakee', { cat: 'tuition', amount: '109.00', parts: [{ membershipId: 'ms-1', cents: 10900, desc: 'Ana Sample. LVLUP Monthly $209.00. Same-day intro credit -$100.00.' }], desc: 'LVLUP Monthly $209.00. Same-day intro credit -$100.00.' }]]);
});

test('a price below the credit never goes under $0 and says where the rest goes', async () => {
  const at = async (takenBy: string, crmCents = 0) => {
    const f = await form(path => path === '/v1/enroll/quote' ? quoted([{ code: 'given', words: 'Intro class today: $100 off.', creditCents: 10000, takenBy, crmCents }], {}, 5900) : undefined);
    f.typeNow('s0.firstName', 'Ana');
    await f.type('s0.planId', 'p6');
    return text(f.html());
  };
  const crm = await at('crm');
  assert.match(crm, /Same-day intro credit −\$59\.00/);
  assert.match(crm, /\$41\.00 is left for the next payment\./);
  assert.match(crm, /First payment \$0\.00/);
  assert.match(await at('desk'), /Take \$59\.00 off Ana’s first payment and \$41\.00 off the next one yourself/);
  const split = await at('desk', 4100);
  assert.match(split, /GymDesk still collects this payment.*Take \$59\.00 off Ana’s first payment yourself, one time: .*Collect \$0\.00, not \$59\.00\. The CRM takes the other \$41\.00 off by itself when it collects the next payment\. Do not take that part off\./);
  assert.doesNotMatch(split, /off the next one/);
});

test('two children are paid in one sale for exactly what they owe together', async () => {
  const kid = (memberId: string, name: string, over: Record<string, unknown> = {}) => ({ memberId, name, membershipId: 'ms-' + memberId, planName: 'LVLUP Monthly', amountCents: 20900, pays: 'a month', dueCents: 10900, carryCents: 0, introCredit: { code: 'given', words: '', creditCents: 10000, takenBy: 'crm' }, ...over });
  const done = async (members: unknown[]) => {
    const f = await form(path => path === '/v1/enroll/household' ? ok({ persisted: true, firstPaymentOn: TODAY, billingReady: true, autoBilling: false, creditCents: 0, members }) : undefined);
    await f.type('s0.planId', 'p6');
    await f.click('enroll');
    return f;
  };
  const both = await done([kid('m1', 'Ana Sample'), kid('m2', '<i>Ben Sample')]);
  assert.equal(both.html().split('data-enl-act="register"').length, 2, 'one button, not one for each child');
  assert.match(text(both.html()), /Take \$218\.00 for Ana and &lt;i&gt;Ben at the register/);
  await both.click('register');
  assert.deepEqual(both.register, [['m1', 'waunakee', { cat: 'tuition', amount: '218.00', desc: 'First payments: Ana $109.00, <i>Ben $109.00. Same-day intro credit -$200.00.',
    parts: [{ membershipId: 'ms-m1', cents: 10900, desc: 'Ana Sample. LVLUP Monthly $209.00. Same-day intro credit -$100.00.' }, { membershipId: 'ms-m2', cents: 10900, desc: '<i>Ben Sample. LVLUP Monthly $209.00. Same-day intro credit -$100.00.' }] }]]);
  // A brother who did not get the credit still owes his price today.
  const mixed = await done([kid('m1', 'Ana Sample'), kid('m2', 'Ben Sample', { dueCents: 20900, introCredit: { code: 'said_no', words: 'No intro credit: the intro class was not today.', creditCents: 0, takenBy: 'crm' } })]);
  assert.match(text(mixed.html()), /Take \$318\.00 for Ana and Ben at the register/);
  await mixed.click('register');
  assert.deepEqual((mixed.register[0] as any[])[2].parts.map((part: any) => [part.membershipId, part.cents, part.desc]), [
    ['ms-m1', 10900, 'Ana Sample. LVLUP Monthly $209.00. Same-day intro credit -$100.00.'], ['ms-m2', 20900, 'Ben Sample. LVLUP Monthly $209.00.']]);
  // Nothing to take for one of them: the other is one sale.
  const one = await done([kid('m1', 'Ana Sample', { amountCents: 5900, dueCents: 0, carryCents: 4100 }), kid('m2', 'Ben Sample')]);
  assert.match(text(one.html()), /Take \$109\.00 at the register/);
  await one.click('register', '', '1');
  assert.equal((one.register[0] as unknown[])[0], 'm2');
});

test('answering for the second child keeps the keyboard on the second child', async () => {
  const f = await form(introServer('crm'));
  await f.type('s0.planId', 'p6');
  await f.type('s0.firstName', 'Ana');
  await f.click('student-add');
  await f.type('s1.planId', 'p6');
  await f.type('s1.firstName', 'Ben');
  await f.click('intro', TODAY, '0');
  f.focused.length = 0;
  f.standOn('1', 'no');
  await f.click('intro', 'no', '1');
  assert.ok(f.focused.length);
  assert.deepEqual([...new Set(f.focused)], ['.enl-intro [data-i="1"][data-id="no"]']);
});

test('changing the student drops the answer, and other credit has its own line', async () => {
  const f = await form(introServer('crm'));
  await f.type('s0.planId', 'p6');
  await f.type('s0.firstName', 'Ana');
  await f.click('intro', 'no');
  assert.match(text(f.html()), /No intro credit: the intro class was not today\./);
  await f.type('s0.firstName', 'Ben');
  assert.match(text(f.price()), /Was Ben’s intro class today\?/);
  assert.doesNotMatch(f.price(), /aria-pressed="true"/);
  const other = await form(path => path === '/v1/enroll/quote' ? quoted([{ code: 'given', words: 'Intro class today: $100 off.', creditCents: 10000 }], { otherCreditCents: 4100 }) : undefined);
  await other.type('s0.planId', 'p6');
  assert.match(text(other.html()), /Other credit on the account −\$41\.00[\s\S]*First payment \$68\.00/);
});

test('a sign-up sent on another day offers that day, and a form left open past midnight asks again', async () => {
  let stale = true;
  const f = await form((path, body) => {
    if (path !== '/v1/enroll/quote') return undefined;
    if (body.students[0].introOn && stale) { stale = false; return no(400, 'bad_intro_day', 'Answer again.'); }
    return introServer('crm', ['2026-12-21', TODAY])(path, body);
  });
  await f.type('s0.planId', 'p6');
  await f.type('s0.firstName', 'Ana');
  assert.match(text(f.html()), /Yes, Dec 21 Yes, today No/);
  await f.click('intro', '2026-12-21');
  assert.match(text(f.price()), /Was Ana’s intro class today\?/);
  assert.doesNotMatch(f.price(), /aria-pressed="true"/);
});

test('a school without the offer shows nothing about it and is not asked again for each letter', async () => {
  const f = await form(() => undefined);
  await f.type('s0.planId', 'p6');
  const before = f.sent.length;
  await f.type('s0.firstName', 'Ana');
  await f.type('g.email', 'pat@example.test');
  assert.equal(f.sent.length, before);
  assert.doesNotMatch(f.html(), /intro/);
  assert.match(text(f.html()), /First payment \$1,100\.00/);
});

test('the offer moved while the form was open: the new answer is shown before anyone is enrolled', async () => {
  let on = true;
  const f = await form((path, body) => path === '/v1/enroll/household' ? (on = false, no(409, 'intro_credit_changed', 'The same-day intro credit changed since you looked. Nothing was saved. Check the price, then press Enroll again.')) : on ? introServer('crm')(path, body) : undefined);
  await f.type('s0.planId', 'p6');
  await f.type('s0.firstName', 'Ana');
  await f.click('intro', TODAY);
  await f.click('enroll');
  assert.match(text(f.html()), /changed since you looked/);
  assert.match(text(f.html()), /First payment \$1,100\.00/);
  assert.doesNotMatch(f.html(), /is enrolled/);
});
