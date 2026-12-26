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
  const parts: Record<string, any> = { '.en-scroll': { scrollTop: 0 }, '[role=alert]': { scrollIntoView() {} }, '[data-enl-quote]': { innerHTML: '' } };
  const host: any = { id: '', innerHTML: '', remove() { there = false; }, querySelector: (sel: string) => parts[sel] ?? null };
  let there = false;
  const context: any = {
    console, Date, Promise, Number, setTimeout: (fn: () => void) => { setImmediate(fn); return 1; }, clearTimeout() {}, confirm: (text: string) => { questions.push(text); return says.yes; }, addEventListener: (type: string, fn: any) => { onWindow[type] = fn; }, removeEventListener: (type: string) => { delete onWindow[type]; },
    document: { getElementById: () => (there ? host : null), createElement: () => host, body: { appendChild() { there = true; } }, addEventListener: (type: string, fn: any) => { onPage[type] = fn; }, removeEventListener: (type: string) => { delete onPage[type]; },
      querySelector: (sel: string) => (sel.includes('data-enl-error') && host.innerHTML.includes('data-enl-error') ? { remove() { host.innerHTML = host.innerHTML.replace(/<div data-enl-error>.*?<\/p>/, ''); } } : sel === '[data-enl-hits]' ? { innerHTML: '' } : null) },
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
  }, 'waunakee', leadId);
  await settle();
  return {
    sent, opened, questions, says, isOpen: () => there, escape: () => onPage.keydown?.({ key: 'Escape' }),
    leaving: () => { let held = false; onWindow.beforeunload?.({ preventDefault() { held = true; } }); return held; },
    html: () => host.innerHTML + parts['[data-enl-quote]'].innerHTML,
    type: async (key: string, value: string) => { host.oninput({ target: { value, getAttribute: () => key } }); await settle(); },
    typeNow: (key: string, value: string) => host.oninput({ target: { value, getAttribute: () => key } }),
    click: async (act: string, id = '') => { host.onclick({ target: { classList: { contains: () => false }, closest: () => ({ getAttribute: (name: string) => (name === 'data-id' ? id : act) }) } }); await settle(); },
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
