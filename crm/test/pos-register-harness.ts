/** The real register scripts with a small stand-in page and server. Invented people. Nothing leaves this file. */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const SAM = uid(901);
export const PAT = uid(902);
export const NEW = uid(903);
export const CAP = uid(1);
export const TEE = uid(2);
export const VISA = uid(801);
const MC = uid(802);

type Row = Record<string, any>;
export type Call = { path: string; body?: any };
const at = (qty: number) => ({ stockQty: qty, locations: [{ locationId: 'waunakee', qty }] });
const row = (n: number, name: string, label: string, over: Row = {}): Row => ({
  id: uid(n), sku: 'sku-' + n, name, brand: 'lvlup', category: 'Apparel', priceCents: 1000, lowStockAt: 1, active: true, productGroup: null,
  variants: label ? [{ label }] : [], gymdeskProductId: String(n), ...at(5), ...over,
});
/** A cap with no sizes, and a team shirt in three sizes. None are left in L. */
export const ITEMS = [row(1, 'Cap', ''), row(2, 'Team Shirt', 'S', { priceCents: 3600, ...at(2) }), row(3, 'Team Shirt', 'M', { priceCents: 3600, ...at(4) }), row(4, 'Team Shirt', 'L', { priceCents: 3600, ...at(0) })];

export const paid = (over: Row = {}) => ({ ok: true, status: 200, body: { charged: true, methodLabel: 'Visa ending 1111', invoiceNumber: 'posabc', paymentRef: uid(700), ...over } });
export const declined = (label: string) => ({ ok: false, status: 402, body: { charged: false, error: { code: 'charge_declined', message: `The bank did not approve ${label}. Nothing was charged. Try another card.` } } });

export function register(over: { answer?: (call: Call) => unknown; school?: () => string; token?: () => string; newCard?: Row | null; mayCash?: boolean; items?: Row[]; files?: string[]; Accept?: Row; wait?: (fn: () => void, ms: number) => void } = {}) {
  const calls: Call[] = [];
  const toasts: string[] = [];
  const fields: Record<string, any> = {};
  const listeners: Array<{ type: string; fn: (event: any) => void }> = [];
  const scrolled: number[] = [];
  let onScreen = false;
  const context: Record<string, any> = {
    CRM_LIVE_DESK: true, console, crypto: globalThis.crypto, Intl, Date, Promise, atob: globalThis.atob, setTimeout, clearTimeout, JSON,
    document: {
      getElementById: (id: string) => fields[id] || null, querySelector: () => null, querySelectorAll: () => [], activeElement: null,
      getElementsByClassName: () => (onScreen ? [{}] : []), addEventListener: (type: string, fn: (event: any) => void) => { listeners.push({ type, fn }); },
    },
  };
  context.scrollTo = (_x: number, y: number) => { scrolled.push(y); };
  if (over.wait) context.setTimeout = (fn: () => void, ms: number) => { over.wait!(fn, ms); return ms > 60000 ? 0 : setTimeout(fn, ms); };
  if (over.Accept) context.Accept = over.Accept;
  context.globalThis = context;
  context.window = context;
  vm.createContext(context);
  for (const file of over.files || ['shop-groups.js', 'pos-desk.js']) vm.runInContext(readFileSync(new URL('../ui/' + file, import.meta.url), 'utf8'), context, { filename: file });
  const desk = context.CrmPosDesk;
  const ok = (body: Row) => ({ ok: true, status: 200, body });
  const ctx: Row = {
    esc: (value: unknown) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
    money: (cents: number) => '$' + (cents / 100).toFixed(2),
    people: () => [{ id: SAM, first: 'Sam', last: 'Sample', school: 'waunakee' }, { id: PAT, first: 'Pat', last: 'Sample', school: 'waunakee' }, { id: NEW, first: 'Nia', last: 'Sample', school: 'waunakee' }],
    schoolId: over.school || (() => 'waunakee'), live: true, token: over.token || (() => 'token'), render() {},
    toast: (_tone: string, text: string) => { toasts.push(text); },
    ...(over.mayCash === undefined ? {} : { mayCash: over.mayCash }),
    api(path: string, opts?: { method?: string; body?: any }) {
      const call = { path, body: opts?.body };
      if (opts?.method === 'POST') calls.push(call);
      const said = over.answer?.(call);
      if (said) return Promise.resolve(said);
      if (path === '/v1/shop/inventory') return Promise.resolve(ok({ items: over.items || ITEMS, schools: ['waunakee', 'eastmad', 'verona'] }));
      if (path === '/v1/shop/promos') return Promise.resolve(ok({ promos: [] }));
      if (path.startsWith('/v1/pos/categories')) return Promise.resolve(ok({ categories: [], taxRateMilli: 5500, ...(over.newCard ? { newCard: over.newCard } : {}) }));
      if (path.startsWith('/v1/payment-methods')) {
        return Promise.resolve(ok({ methods: path.includes(SAM) ? [{ id: VISA, label: 'Visa ending 1111', methodType: 'card', expMonth: 8, expYear: 2099, isDefault: true }]
          : path.includes(PAT) ? [{ id: MC, label: 'Mastercard ending 2222', methodType: 'card', expMonth: 9, expYear: 2099, isDefault: true }] : [] }));
      }
      if (path === '/v1/pro-shop/sales/stock') return Promise.resolve(ok(call.body.action === 'finish' ? { done: true, items: [], queued: [] } : { saved: true }));
      if (path === '/v1/pos/charge') return Promise.resolve(paid());
      if (path === '/v1/pos/manual-payment') return Promise.resolve(ok({ persisted: true, paymentRef: 'abcdef12-0', taxCents: call.body.expectedTotalCents - call.body.lineItems.reduce((sum: number, line: Row) => sum + line.amountCents * line.qty, 0), totalCents: call.body.expectedTotalCents }));
      return Promise.resolve({ ok: false, status: 404, body: {} });
    },
  };
  const node = (attrs: Row) => ({ getAttribute: (name: string) => attrs[name] ?? null });
  const wait = async () => { for (let i = 0; i < 80; i += 1) await Promise.resolve(); };
  return {
    desk, context, calls, toasts, scrolled, fields, ctx,
    tap: (act: string, attrs: Row = {}) => desk.handle(act, node(attrs), ctx),
    type: (id: string, value: string) => { const box = Object.assign(fields[id] || { getAttribute: () => null }, { id, value }); return desk.onInput({ target: box }); },
    draw: async (): Promise<string> => { await wait(); desk.page(ctx); onScreen = true; await wait(); return desk.page(ctx); },
    /** Another page is on the screen. The next draw is somebody coming back. */
    leave: (_seen = true) => { onScreen = false; },
    clickOnPage: (act: string) => { const el = { ...node({ 'data-act': act }), closest: () => el } as any; for (const { type, fn } of listeners) if (type === 'click') fn({ target: el }); },
    focusOn: (target: any) => { for (const { type, fn } of listeners) if (type === 'focusin') fn({ target }); },
    charges: () => calls.filter(call => call.path === '/v1/pos/charge').map(call => call.body),
    text: async () => (await desk.page(ctx)).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' '),
  };
}
