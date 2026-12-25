/**
 * An invented Authorize.net that keeps cards the way its documents say: a token works once, a card
 * number is a duplicate whatever its date is (E00039), the old date stays, and dates are hidden
 * unless a read asks for them. Nothing leaves this machine.
 */
type Card = { id: string; number: string; exp: string; bank?: boolean };

export function cardVault() {
  const customers = new Map<string, Card[]>();
  const tokens = new Map<string, Omit<Card, 'id'>>();
  const box = {
    customers, asked: [] as string[],
    /** It leaves the number of the card it already has out of its answer. */
    silent: false,
    refuseUpdates: false,
    /** What Accept.js gives the page for the typed card. */
    token(number: string, exp: string, bank = false) {
      const dataValue = `opaque-token-${tokens.size + 1}`;
      tokens.set(dataValue, { number, exp, bank });
      return { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue };
    },
    put(customer: string, card: Card) { customers.set(customer, [...(customers.get(customer) || []), card]); },
    card: (id: string) => [...customers.values()].flat().find(card => card.id === id),
    deps: {} as { fetch: typeof fetch },
  };
  let next = 88000000;
  const no = (code: string, text: string, more = {}) => ({ messages: { resultCode: 'Error', message: [{ code, text }] }, ...more });
  const ok = (more = {}) => ({ messages: { resultCode: 'Ok', message: [{ code: 'I00001', text: 'Successful.' }] }, ...more });
  const spend = (opaque: any) => { const card = tokens.get(opaque?.dataValue); tokens.delete(opaque?.dataValue); return card; };
  const shown = (card: Card, dates: boolean) => ({
    customerPaymentProfileId: card.id,
    payment: card.bank ? { bankAccount: { accountNumber: 'XXXX' + card.number.slice(-4), routingNumber: 'XXXX0000' } }
      : { creditCard: { cardNumber: 'XXXX' + card.number.slice(-4), expirationDate: dates ? card.exp : 'XXXX', cardType: 'Visa' } },
  });
  const answer = (name: string, body: any) => {
    const cards = customers.get(String(body.customerProfileId)) || [];
    const mine = cards.find(card => card.id === String(body.customerPaymentProfileId ?? body.paymentProfile?.customerPaymentProfileId));
    if (name === 'createCustomerProfileRequest' || name === 'createCustomerPaymentProfileRequest') {
      const profile = name === 'createCustomerProfileRequest' ? body.profile.paymentProfiles : body.paymentProfile;
      const card = spend((Array.isArray(profile) ? profile[0] : profile).payment.opaqueData);
      if (!card) return no('E00114', 'Invalid OTS Token.');
      const customer = name === 'createCustomerProfileRequest' ? String(++next) : String(body.customerProfileId);
      const same = cards.find(row => row.number === card.number);
      if (same) return no('E00039', 'A duplicate customer payment profile already exists.', box.silent ? {} : { customerProfileId: customer, customerPaymentProfileId: same.id });
      const id = String(++next);
      box.put(customer, { ...card, id });
      return ok({ customerProfileId: customer, customerPaymentProfileId: id, customerPaymentProfileIdList: [id] });
    }
    if (name === 'getCustomerProfileRequest') return ok({ profile: { customerProfileId: body.customerProfileId, paymentProfiles: cards.map(card => shown(card, body.unmaskExpirationDate === true)) } });
    if (!mine) return no('E00040', 'The record cannot be found.');
    if (name === 'getCustomerPaymentProfileRequest') return ok({ paymentProfile: shown(mine, body.unmaskExpirationDate === true) });
    if (name === 'updateCustomerPaymentProfileRequest') {
      if (box.refuseUpdates) return no('E00001', 'An error occurred during processing.');
      const sent = body.paymentProfile.payment.creditCard;
      if (sent.cardNumber !== 'XXXX' + mine.number.slice(-4)) return no('E00013', 'Card number is invalid.');
      mine.exp = sent.expirationDate;
      return ok();
    }
    throw new Error('unexpected ' + name);
  };
  box.deps.fetch = (async (_url: string, init: { body: string }) => {
    const [name, body] = Object.entries(JSON.parse(init.body))[0] as [string, any];
    box.asked.push(name);
    return new Response(JSON.stringify(answer(name, body)));
  }) as unknown as typeof fetch;
  return box;
}
