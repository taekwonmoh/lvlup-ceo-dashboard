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

async function form(answer: (path: string, body: any) => Res | undefined, leadId?: string, extra: Record<string, unknown> = {}) {
  const sent: { path: string; body: any }[] = [];
  const opened: string[] = [];
  const questions: string[] = [];
  const says = { yes: true };
  const onWindow: Record<string, (event: any) => void> = {};
  const onPage: Record<string, (event: any) => void> = {};
  const focused: string[] = [];
  const parts: Record<string, any> = { '.en-scroll': { scrollTop: 0 }, '[role=alert]': { scrollIntoView() {} }, '[data-enl-quote]': { innerHTML: '' } };
  const host: any = { id: '', innerHTML: '', remove() { there = false; }, querySelector: (sel: string) => parts[sel] ?? null };
  let there = false;
  const context: any = {
    console, Date, Promise, Number, setTimeout: (fn: () => void) => { setImmediate(fn); return 1; }, clearTimeout() {}, confirm: (text: string) => { questions.push(text); return says.yes; }, addEventListener: (type: string, fn: any) => { onWindow[type] = fn; }, removeEventListener: (type: string) => { delete onWindow[type]; },
    document: { getElementById: () => (there ? host : null), createElement: () => host, body: { appendChild() { there = true; } }, addEventListener: (type: string, fn: any) => { onPage[type] = fn; }, removeEventListener: (type: string) => { delete onPage[type]; }, activeElement: null,
      querySelector: (sel: string) => (sel.startsWith('.enl-intro') ? { focus: () => focused.push(sel) } : sel.includes('data-enl-error') && host.innerHTML.includes('data-enl-error') ? { remove() { host.innerHTML = host.innerHTML.replace(/<div data-enl-error>.*?<\/p>/, ''); } } : sel === '[data-enl-hits]' ? { innerHTML: '' } : null) },
  };
  context.window = context;
  vm.runInNewContext(readFileSync(new URL('../ui/enroll-live.js', import.meta.url), 'utf8'), context);
  const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve)); };
  context.CrmEnrollLive.open({
    today: '2026-12-24', schools: [{ id: 'waunakee', name: 'Waunakee' }], apiBase: () => '', reload() {}, openProfile: (id: string) => opened.push(id), ...extra,
    api: async (path: string, options: any) => {
      if (options?.method === 'POST') sent.push({ path, body: options.body });
      return answer(path, options?.body) ?? (path.startsWith('/v1/enroll/plans') ? ok(PLANS) : path === '/v1/enroll/quote' ? quote(110000) : ok({ requests: [] }));
    },
  }, String(extra.school || 'waunakee'), leadId);
  await settle();
  return {
    sent, opened, focused, questions, says, isOpen: () => there, escape: () => onPage.keydown?.({ key: 'Escape' }),
    leaving: () => { let held = false; onWindow.beforeunload?.({ preventDefault() { held = true; } }); return held; },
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

test('a message goes away when somebody fixes what it was about, and the box being typed in is left alone', async () => {
  const f = await form(path => path === '/v1/enroll/household' ? no(400, 'bad_email', 'Enter the parent’s email.') : undefined);
  await f.type('s0.planId', 'p6');
  await f.click('enroll');
  assert.match(f.html(), /Enter the parent’s email/);
  const before = f.html().length;
  f.typeNow('leadQuery', 'k');
  assert.match(f.html(), /Enter the parent’s email/, 'looking for a lead fixes nothing');
  f.typeNow('g.email', 'pat@example.test');
  assert.doesNotMatch(f.html(), /Enter the parent’s email/);
  assert.ok(f.html().length > before - 200, 'only the message was taken off');
});

test('Back, Escape, the X and leaving the page ask before typing is thrown away, and only then', async () => {
  const clean = await form(() => undefined);
  assert.equal(clean.leaving(), false);
  clean.escape();
  assert.deepEqual([clean.isOpen(), clean.questions.length], [false, 0], 'nothing typed, so no question');

  const f = await form(path => path === '/v1/enroll/household' ? ok({ persisted: true, members: [{ memberId: 'm1', name: 'Kit Sample', planName: 'Standard', amountCents: 0 }], firstPaymentOn: '2026-12-24', billingReady: true }) : undefined);
  await f.type('g.firstName', 'Pat');
  f.says.yes = false;
  f.escape(); // Back sends this key to the form
  await f.click('close');
  assert.deepEqual([f.isOpen(), f.leaving(), f.questions], [true, true, Array(2).fill('Close without saving? What you typed will be gone.')]);
  await f.type('s0.planId', 'p6');
  await f.click('enroll');
  assert.equal(f.saves()[0].body.guardian.firstName, 'Pat', 'the typing is still there');
  assert.match(f.html(), /Kit Sample is enrolled/);
  assert.equal(f.leaving(), false, 'it is saved');
  f.escape();
  assert.deepEqual([f.isOpen(), f.questions.length], [false, 2]);
});

test('with automatic billing off, only a login that can take cash is told to take the payment at the desk', async () => {
  const saved = ok({ persisted: true, members: [{ memberId: 'm1', name: 'Kit Sample', planName: 'Standard', amountCents: 110000 }], firstPaymentOn: '2026-12-24', billingReady: true, autoBilling: false });
  for (const [mayCash, says, never] of [
    [false, /Charge a saved card at the register, or ask an owner to take cash or a check\./, /at the desk/],
    [true, /Take the payment at the desk\./, /ask an owner/],
  ] as const) {
    const f = await form(path => path === '/v1/enroll/household' ? saved : undefined, undefined, { mayCash });
    await f.type('s0.planId', 'p6');
    await f.click('enroll');
    assert.match(f.html(), /Kit Sample is enrolled\./);
    assert.match(f.html(), says);
    assert.doesNotMatch(f.html(), never);
  }
});

/* ---- the same-day intro credit ---- */

const TODAY = '2026-12-24';
type Intro = { code: string; words: string; question?: string; hint?: string; days?: string[]; creditCents?: number; takenBy?: string; now?: boolean };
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
  return s.introOn ? { code: 'given', words: 'Intro class today: $100 off.', question, days, creditCents: 10000, takenBy, now: true } : { code: 'ask', words: question, question, days, hint: 'They are booked for 5:00 PM today.' };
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
    members: [{ memberId: 'm1', name: 'Ana Sample', planName: 'LVLUP Monthly', amountCents: 20900, pays: 'a month', dueCents: 10900, carryCents: 0, otherCreditCents: 0, introCredit: { code: 'given', words: '', creditCents: 10000, takenBy: 'crm', now: true } }],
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
});

test('a price below the credit never goes under $0 and says where the rest goes', async () => {
  const at = async (now: boolean) => {
    const f = await form(path => path === '/v1/enroll/quote' ? quoted([{ code: 'given', words: 'Intro class today: $100 off.', creditCents: 10000, takenBy: 'crm', now }], now ? {} : { dueCents: 5900, carryCents: 10000 }, 5900) : undefined);
    f.typeNow('s0.firstName', 'Ana');
    await f.type('s0.planId', 'p6');
    return text(f.html());
  };
  const crm = await at(true);
  assert.match(crm, /Same-day intro credit −\$59\.00/);
  assert.match(crm, /\$41\.00 is left for the next payment\./);
  assert.match(crm, /First payment \$0\.00/);
  const later = await at(false);
  assert.match(later, /taken at the desk at the full price\. The \$100\.00 waits and comes off the first payment charged here/);
  assert.doesNotMatch(later, /−\$/);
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
  const other = await form(path => path === '/v1/enroll/quote' ? quoted([{ code: 'given', words: 'Intro class today: $100 off.', creditCents: 10000, now: true }], { otherCreditCents: 4100 }) : undefined);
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

test('the form says where ADP, Tiger Leaders and Legacy went, at a LVLUP school only', async () => {
  const lvlup = await form(() => undefined);
  const words = 'ADP, Tiger Leaders and Legacy are upgrades, so they are not on this list. Start a Standard membership. Then open the student’s profile and upgrade them with Change membership.';
  assert.equal(lvlup.html().split(words).length - 1, 1);
  await lvlup.click('student-add');
  assert.equal(lvlup.html().split(words).length - 1, 1, 'said once, however many students');
  const ninja = await form(() => undefined, undefined, { schools: [{ id: 'goninjaW', name: 'Go Ninja Waunakee' }], school: 'goninjaW' });
  assert.equal(ninja.html().includes('are upgrades'), false);
});
