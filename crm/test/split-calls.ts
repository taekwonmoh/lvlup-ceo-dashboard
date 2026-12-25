/** The split payment screens and pages, called the way the Worker calls them. Invented families, no network. */
import { strict as assert } from 'node:assert';
import type { Actor } from '../src/auth.ts';
import type { OutboundDeps } from '../src/outbound.ts';
import { handleMemberSplit, handleSplits } from '../src/split-routes.ts';
import { handlePublicSplitSetup } from '../src/split-setup.ts';
import { ENV, type Kid, type World } from './billing-world.ts';
import { addGuardian, type Payer } from './split-world.ts';

export const env = { ...ENV, MANUAL_PAYMENTS_ENABLED: '1', CARD_ON_FILE_ENABLED: '1', EMAIL_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live' } as any;
export const OWNER = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, platformRole: 'owner', canFinance: true } as unknown as Actor;
export const desk = (locationIds: string[]) => ({ role: 'staff', email: 'desk@example.test', locationIds, familyIds: [], memberId: null, platformRole: 'front_desk', access: { billing: true, pos: true } }) as unknown as Actor;
export const parent = (payer: Payer, kid: Kid) => ({ role: 'guardian', email: payer.email, locationIds: [], familyIds: [kid.family], memberId: null }) as unknown as Actor;

export function splitCalls(w: World) {
  const sent: Array<{ to: string; subject: string; text: string; html: string }> = [];
  const outbound: OutboundDeps = { emailSender: async message => { sent.push({ to: message.to, subject: message.subject, text: String(message.text), html: String(message.html || '') }); return { providerMessageId: `m${sent.length}` }; } };
  const now = () => new Date(w.today() + 'T12:00:00Z');
  const staff = async (method: string, path: string, body: Record<string, unknown> = {}, over: { actor?: Actor; env?: any } = {}): Promise<any> => {
    const url = new URL('http://x/v1/billing/' + path);
    return (await handleSplits({
      method, parts: url.pathname.split('/').filter(Boolean), search: url.searchParams, actor: over.actor || OWNER, body, pool: w.pool as any, env: over.env || env, deps: w.deps(), outbound, now: now(),
    })).body;
  };
  const portal = async (payer: Payer, kid: Kid, body?: Record<string, unknown>) =>
    (await handleMemberSplit({ method: body ? 'POST' : 'GET', actor: parent(payer, kid), body: body || {}, pool: w.pool as any, env, now: now() })).body as any;
  let cards = 0;
  const link = async (step: 'open' | 'complete', token: string, body: Record<string, unknown> = {}, whileSaving?: () => Promise<unknown>) => {
    const n = ++cards;
    return (await handlePublicSplitSetup({
      parts: ['v1', 'public', 'split-setup', step], body: { token, ...body }, pool: w.pool as any, env, clientIp: `10.0.0.${n % 250}`, now: now(),
      vault: (async () => { await whileSaving?.(); return { customerProfileId: `95${n}`, customerPaymentProfileId: `96${n}`, mode: 'live' }; }) as any,
      fetchProfile: (async () => ({ paymentMethods: [{ customerPaymentProfileId: `96${n}`, type: 'card', brand: 'Visa', last4: '4242', expMonth: 12, expYear: 2099 }] })) as any,
      gatewayDeps: { fetch: (async () => new Response(JSON.stringify({ publicClientKey: 'client-key', messages: { resultCode: 'Ok', message: [] } }))) as any } as any,
    })).body as any;
  };
  /** A family with a second parent and nothing split yet. */
  const family = async (over: Parameters<World['kid']>[0] = {}) => {
    const kid = await w.kid({ cents: 20900, card: false, ...over });
    const pat = await w.one(`select g.id::text as id, g.email from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1 and gf.role = 'payer'`, [kid.family]) as Payer;
    return { kid, pat, lee: await addGuardian(w, kid.family, 'Lee') };
  };
  const halves = (kid: Kid, pat: Payer, lee: Payer, over: Record<string, unknown> = {}) => ({
    memberId: kid.member, payers: [{ guardianId: pat.id }, { guardianId: lee.id }], share: { kind: 'percent', firstPercent: 50 }, ...over,
  });
  const save = async (body: Record<string, unknown>, actor?: Actor) => {
    const preview = await staff('POST', 'splits/preview', body, { actor });
    return { preview, split: (await staff('POST', 'splits', { ...body, previewKey: preview.previewKey }, { actor })).split };
  };
  /** Staff look at the next charges, then save who pays the whole bill. */
  const choose = async (split: string, body: Record<string, unknown>) => {
    const preview = await staff('POST', `splits/${split}/choose-preview`, body);
    await staff('POST', `splits/${split}/choose`, { ...body, previewKey: preview.previewKey });
    return preview;
  };
  /** "They agreed in person", with the words staff read out. */
  const agreed = async (kid: Kid, split: string, slot: 1 | 2, on = w.today()) => {
    const page = await staff('GET', `splits?memberId=${kid.member}`);
    const agreeKey = page.splits.find((row: any) => row.id === split)?.payers[slot - 1].agreeKey ?? page.otherBills?.agree?.key;
    assert.ok(agreeKey);
    return staff('POST', `splits/${split}/payers/${slot}/agreed`, { agreedOn: on, agreeKey });
  };
  /** A card saved for the family, before anybody said whose it is. */
  const familyCard = async (kid: Kid, profile: string, isDefault = false): Promise<string> => {
    await w.card(kid.family, 'waunakee', profile);
    if (isDefault) await w.pool.query(`update payment_profiles set is_default = (payment_profile_id = $2) where family_id = $1`, [kid.family, profile]);
    return (await w.one(`select id::text as id from payment_profiles where payment_profile_id = $1`, [profile])).id as string;
  };
  /** Waunakee already collects in the CRM, and January is not billed yet. */
  const december = async () => { await w.reset(); await w.startOn('waunakee', '2026-12-20'); w.at('2026-12-28'); };
  const emails = async (split: string) => (await staff('GET', `splits/${split}/emails`)).emails as any[];
  const send = async (split: string, slots: number[], requestKey = `send-${crypto.randomUUID()}`) => {
    const all = await emails(split);
    return (await staff('POST', `splits/${split}/emails/send`, { requestKey, send: slots.map(slot => ({ slot, emailKey: all.find(email => email.slot === slot).emailKey })) })).results as any[];
  };
  const tokenIn = (text: string) => /#t=([A-Za-z0-9_-]{32})/.exec(text)![1];
  /** What was charged: the card and the amount. */
  const charged = () => w.charges.map(charge => [charge.profile, charge.cents]);
  return { sent, outbound, now, staff, portal, link, family, halves, save, choose, agreed, familyCard, december, emails, send, tokenIn, charged };
}
