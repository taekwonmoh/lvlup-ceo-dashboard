/**
 * Money routes: the register, shop sales and stock, saved cards and the links that ask for one, payment plans, gift cards, promo codes,
 * discounts, family credits, and membership price changes.
 *
 * `anyOf` is the switch a login needs when it has switches; one of them is enough.
 * `manager` also needs an owner or a manager, because one code can cut the price for
 * every family. An instructor login with no switches is refused on all of them.
 */
export type MoneyRule = { anyOf: Array<'billing' | 'pos'>; manager: boolean };

const BILLING: MoneyRule = { anyOf: ['billing'], manager: false };
const MANAGER: MoneyRule = { anyOf: ['billing'], manager: true };
const REGISTER: MoneyRule = { anyOf: ['pos', 'billing'], manager: false };

export function moneyRule(method: string, parts: string[]): MoneyRule | null {
  if (parts[0] !== 'v1') return null;
  const [, head, id, action, , last] = parts;
  const read = method === 'GET' || method === 'HEAD';
  if (head === 'pos') return read ? null : REGISTER;
  if (head === 'payment-methods' || head === 'installment-plans') return read ? REGISTER : BILLING;
  if (head === 'card-update-links') return read ? REGISTER : BILLING;
  // Selling, taking back, counting, and pricing shop items.
  if ((head === 'pro-shop' && id === 'sales') || (head === 'shop' && id === 'inventory')) return read ? null : REGISTER;
  // Pricing a cart with discounts, and setting up the rules. Who may do which is checked in the route.
  if (head === 'pro-shop' && id === 'discounts') return read ? null : REGISTER;
  if (head === 'pro-shop' && id === 'adp-orders') return read ? null : REGISTER;
  if (head === 'giftcards') return read || action === 'redeem' ? REGISTER : MANAGER;
  if (head === 'promo-redemptions') return read ? null : REGISTER;
  if (head === 'promo-codes') return read ? null : MANAGER;
  if (head === 'shop' && id === 'promos') return read ? null : { anyOf: ['pos', 'billing'], manager: true };
  // Anyone signed in can price a cart. That writes nothing.
  if (head === 'discounts') return read || id === 'apply-preview' ? null : MANAGER;
  if (head === 'tuition-credits') return BILLING;
  if (head === 'billing' && (id === 'splits' || id === 'shares')) return BILLING;
  if (head === 'families' && action === 'credits') return read ? null : BILLING;
  if (head === 'memberships' && action === 'upcoming' && last === 'override') return read ? null : BILLING;
  if (head === 'memberships' && method === 'PATCH' && parts.length === 3) return BILLING;
  if (head === 'payment-overrides') return read ? null : BILLING;
  return null;
}
