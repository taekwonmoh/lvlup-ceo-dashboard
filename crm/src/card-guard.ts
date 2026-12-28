/**
 * Shared card-payload guard. No card number ever reaches the processor layer or
 * the database; the only thing that crosses the wire is an Accept.js opaque token.
 * This module has no dependencies so both authorize.ts and charge-gate.ts can
 * reuse it without a circular import.
 */

const checkDigitOk = (digits: string) => [...digits].reverse().reduce((total, digit, at) => {
  const n = at % 2 ? Number(digit) * 2 : Number(digit);
  return total + (n > 9 ? n - 9 : n);
}, 0) % 10 === 0;

/**
 * A card number inside other text, such as a name or a description: typed, with or without a date after
 * it, or put there by a card reader. A phone number is too short to be one, and years in a row are not
 * one: no card starts the way a year does. Keep in step with `holds` in crm/ui/pos-card.js.
 */
export function holdsCardNumber(text: unknown): boolean {
  const flat = String(text ?? '').replace(/[\s.-]+/g, ' ');
  if (/%?B[\d ]{12,23}\^|;\d{12,19}=|\d{16}/i.test(flat)) return true;
  return (flat.match(/\d+(?: \d+)*/g) || []).some(run => run.split(' ').some((_part, from, parts) => {
    let all = '';
    let years = true;
    for (const part of parts.slice(from)) {
      all += part;
      years = years && /^(199\d|20[0-3]\d)$/.test(part);
      if (!years && /^[2-6](?:\d{12,15}|\d{18})$/.test(all) && checkDigitOk(all)) return true;
    }
    return false;
  }));
}

const CARD_KEYS = /^(cardnumber|card_number|cvv|cvc|pan|accountnumber|account_number)$/i;

/**
 * Walks a value and returns the path of the first thing that looks like a raw
 * card/account number (a 13–19 digit run, or a known card field name), or null.
 */
export function findCardPayload(value: unknown, path = ''): string | null {
  if (value == null) return null;
  if (typeof value === 'string') {
    const compact = value.replace(/[ -]/g, '');
    if (/^\d{13,19}$/.test(compact)) return path || 'value';
    return null;
  }
  if (typeof value === 'number') {
    const text = String(value);
    if (/^\d{13,19}$/.test(text)) return path || 'value';
    return null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findCardPayload(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (CARD_KEYS.test(key)) return key;
      const hit = findCardPayload(child, path ? `${path}.${key}` : key);
      if (hit) return hit;
    }
  }
  return null;
}
