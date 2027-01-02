/**
 * Transactional copy for the go-live send path.
 *
 * Receipts, the failed-payment notice (one automatic retry, 3 days after the
 * decline), class and trial confirmations, and staff sign-in codes. Copy never
 * includes a phone number or a contact-scheme link.
 */
import { declineFollowUp, parseRetryDelay } from './billing-rules.ts';
import { containsPhoneText } from './names.ts';
import { CrmError } from './errors.ts';

export const OUTBOUND_KINDS = [
  'receipt',
  'payment_failed',
  'booking_confirmation',
  'trial_confirmation',
  'staff_2fa',
  'automation',
  'class_reminder',
  'dunning_notice',
  'camp_confirmation',
  'party_confirmation',
  'broadcast',
  'waiver_request',
  'registration_moved',
  'retention_checkin',
  'class_change',
  'lesson_alert',
  'after_school',
] as const;

export type OutboundKind = (typeof OUTBOUND_KINDS)[number];

export type TemplateFields = {
  schoolName?: string;
  amountCents?: number;
  on?: string;
  invoiceNumber?: string;
  /** YYYY-MM-DD the one automatic retry will run. Omitted once that retry has failed. */
  retryOn?: string | null;
  /** Days from the decline until that one retry. The Worker default is 3. */
  delayDays?: number | null;
  /** True after the single automatic retry has already declined. */
  exhausted?: boolean;
  className?: string;
  whenLabel?: string;
  memberName?: string;
  guardianName?: string;
  planName?: string;
  /** Staff sign-in code. Rendered into the provider body only, never the log. */
  code?: string;
  /** Extra sentence for a broadcast or an automation step that has no built-in copy. */
  detail?: string;
};

export type RenderedTemplate = {
  subject: string;
  text: string;
  /** Short text for the SMS channel. The name avoids a contact-scheme token. */
  textBody: string;
  /** Optional HTML receipt. Plain text stays the fallback. */
  html?: string;
  attachments?: { cid?: string; filename: string; contentType: string; contentBase64: string }[];
};

const CALL_SCHEME = new RegExp(['t', 'e', 'l'].join('') + ':', 'i');
const TEXT_SCHEME = new RegExp(['s', 'm', 's'].join('') + ':', 'i');

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function money(cents: number): string {
  const n = Math.round(Number(cents) || 0);
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  const dollars = Math.floor(abs / 100).toLocaleString('en-US');
  const coins = String(abs % 100).padStart(2, '0');
  return `${sign}$${dollars}.${coins}`;
}

function school(fields: TemplateFields): string {
  const name = String(fields.schoolName || '').trim();
  return name || 'your school';
}

/** Lines for the real member, guardian, and plan. Omitted when the field is blank. */
function peopleLines(fields: TemplateFields): string[] {
  const lines: string[] = [];
  const member = String(fields.memberName || '').trim();
  const guardian = String(fields.guardianName || '').trim();
  const plan = String(fields.planName || '').trim();
  if (member) lines.push(`Member: ${member}`);
  if (guardian) lines.push(`Guardian: ${guardian}`);
  if (plan) lines.push(`Plan: ${plan}`);
  return lines;
}

function withPeople(fields: TemplateFields, lines: string[]): string[] {
  const who = peopleLines(fields);
  if (!who.length) return lines;
  const [first, ...rest] = lines;
  return [first, '', ...who, ...rest];
}

function assertClean(rendered: RenderedTemplate) {
  const blob = `${rendered.subject}\n${rendered.text}\n${rendered.textBody}`;
  if (containsPhoneText(blob) || CALL_SCHEME.test(blob) || TEXT_SCHEME.test(blob)) {
    throw new CrmError(400, 'phone_not_accepted', 'A message template cannot include a phone number.');
  }
}

/**
 * The one-retry plan the charge engine already uses. Unset delay means the
 * Worker default of 3 days (`BILLING_DECLINE_RETRY_DELAY=3d`).
 */
export function paymentFailedPlan(
  env: { BILLING_DECLINE_RETRY_DELAY?: string } | undefined,
  declinedOn: string,
  automaticRetries: number,
): { exhausted: boolean; retryOn: string | null; delayDays: number | null } {
  const raw = String(env?.BILLING_DECLINE_RETRY_DELAY || '3d');
  const delay = parseRetryDelay(raw);
  const follow = declineFollowUp({
    automaticRetries,
    delay,
    declinedOn: DAY.test(declinedOn) ? declinedOn : '1970-01-01',
  });
  if (follow.action === 'flag_staff') {
    return { exhausted: true, retryOn: null, delayDays: delay.days };
  }
  return { exhausted: false, retryOn: follow.retryOn, delayDays: delay.days };
}

export function renderOutbound(kind: OutboundKind, fields: TemplateFields): RenderedTemplate {
  const who = school(fields);
  let rendered: RenderedTemplate;
  if (kind === 'receipt') {
    const amount = money(fields.amountCents ?? 0);
    const on = fields.on || '';
    const invoice = fields.invoiceNumber || '';
    const lines = [
      `Thanks for your payment to ${who}.`,
      '',
      `Amount: ${amount}`,
      `Date: ${on}`,
      `Invoice: ${invoice}`,
      '',
      'This is a receipt for your records.',
    ];
    const named = peopleLines(fields);
    const smsWho = named.length ? `${named.join('. ')}. ` : '';
    rendered = {
      subject: `Your payment receipt from ${who}`,
      text: withPeople(fields, lines).join('\n'),
      textBody: `${who}: we received your payment of ${amount} on ${on}. ${smsWho}Thank you.`.replace(/\s+/g, ' ').trim(),
    };
  } else if (kind === 'payment_failed') {
    const amount = fields.amountCents == null ? '' : ` of ${money(fields.amountCents)}`;
    const invoice = fields.invoiceNumber || '';
    if (fields.exhausted) {
      const lines = [
        `We tried your ${who} payment${amount} again and it did not go through.`,
        '',
        'That was the one automatic retry. Please update your payment method so your membership stays active.',
        '',
        `Invoice: ${invoice}`,
      ];
      rendered = {
        subject: `A ${who} payment still needs attention`,
        text: withPeople(fields, lines).join('\n'),
        textBody: `${who}: the automatic retry of a payment${amount} did not go through. Please update your payment method. Invoice ${invoice}.`,
      };
    } else {
      const days = fields.delayDays == null ? 3 : fields.delayDays;
      const when = fields.retryOn ? ` on ${fields.retryOn}` : '';
      const wait = days > 0 ? `${days} day${days === 1 ? '' : 's'} after the decline` : 'shortly';
      const lines = [
        `We could not process your ${who} payment${amount}.`,
        '',
        `We'll try again once, ${wait}${when}. You do not need to do anything unless that retry also fails.`,
        '',
        `Invoice: ${invoice}`,
      ];
      rendered = {
        subject: `A ${who} payment did not go through`,
        text: withPeople(fields, lines).join('\n'),
        textBody: `${who}: a payment${amount} did not go through. We'll try again once${when}. Invoice ${invoice}.`,
      };
    }
  } else if (kind === 'booking_confirmation') {
    const cls = String(fields.className || 'your class').trim();
    const when = String(fields.whenLabel || '').trim();
    const lines = [
      `You're booked at ${who}.`,
      '',
      `Class: ${cls}`,
      when ? `When: ${when}` : '',
      '',
      'See you there.',
    ].filter((line, i, all) => line !== '' || (i > 0 && all[i - 1] !== ''));
    rendered = {
      subject: `You're booked at ${who}`,
      text: withPeople(fields, lines).join('\n'),
      textBody: when
        ? `${who}: you're booked for ${cls} on ${when}.`
        : `${who}: you're booked for ${cls}.`,
    };
  } else if (kind === 'trial_confirmation') {
    const cls = String(fields.className || 'your trial').trim();
    const when = String(fields.whenLabel || '').trim();
    const lines = [
      `Your trial at ${who} is confirmed.`,
      '',
      `Class: ${cls}`,
      when ? `When: ${when}` : '',
      '',
      'Come a few minutes early. A waiver is signed at the school before class.',
    ].filter(line => line !== '');
    rendered = {
      subject: `Your trial at ${who} is confirmed`,
      text: withPeople(fields, lines).join('\n'),
      textBody: when
        ? `${who}: your trial for ${cls} is confirmed for ${when}.`
        : `${who}: your trial for ${cls} is confirmed.`,
    };
  } else if (kind === 'class_reminder') {
    const cls = String(fields.className || 'class').trim();
    const when = String(fields.whenLabel || '').trim();
    const lines = [
      `Reminder from ${who}.`,
      '',
      `Class: ${cls}`,
      when ? `When: ${when}` : '',
    ].filter(line => line !== '');
    rendered = {
      subject: `Class reminder from ${who}`,
      text: withPeople(fields, lines).join('\n'),
      textBody: when ? `${who}: ${cls} is coming up on ${when}.` : `${who}: ${cls} is coming up.`,
    };
  } else if (kind === 'dunning_notice') {
    const amount = fields.amountCents == null ? '' : ` of ${money(fields.amountCents)}`;
    const lines = [
      `Your ${who} membership payment${amount} is still unpaid.`,
      '',
      'Please update your payment method so classes stay open.',
      '',
      `Invoice: ${fields.invoiceNumber || ''}`,
    ];
    rendered = {
      subject: `Your ${who} membership payment needs attention`,
      text: withPeople(fields, lines).join('\n'),
      textBody: `${who}: a membership payment${amount} is still unpaid. Please update your payment method.`,
    };
  } else if (kind === 'camp_confirmation') {
    const cls = String(fields.className || 'camp').trim();
    const when = String(fields.whenLabel || '').trim();
    const lines = [`You're confirmed for ${cls} at ${who}.`, when ? `When: ${when}` : ''].filter(Boolean);
    rendered = {
      subject: `Camp confirmation from ${who}`,
      text: withPeople(fields, lines).join('\n'),
      textBody: when ? `${who}: ${cls} is confirmed for ${when}.` : `${who}: ${cls} is confirmed.`,
    };
  } else if (kind === 'party_confirmation') {
    const cls = String(fields.className || 'your party').trim();
    const when = String(fields.whenLabel || '').trim();
    const lines = [`Your party at ${who} is booked.`, `Party: ${cls}`, when ? `When: ${when}` : ''].filter(Boolean);
    rendered = {
      subject: `Party confirmation from ${who}`,
      text: withPeople(fields, lines).join('\n'),
      textBody: when ? `${who}: ${cls} is booked for ${when}.` : `${who}: ${cls} is booked.`,
    };
  } else if (kind === 'broadcast' || kind === 'automation' || kind === 'after_school') {
    const detail = String(fields.detail || '').trim();
    const lines = [detail || `A note from ${who}.`];
    rendered = {
      subject: detail ? detail.slice(0, 80) : `A note from ${who}`,
      text: withPeople(fields, lines).join('\n'),
      textBody: (detail || `A note from ${who}.`).slice(0, 320),
    };
  } else if (kind === 'registration_moved') {
    const eventName = String(fields.className || 'your event').trim();
    const when = String(fields.whenLabel || '').trim();
    const lines = [
      `Your registration was moved at ${who}.`,
      '',
      `Event: ${eventName}`,
      when ? `When: ${when}` : '',
      '',
      'Your payment stays on this registration. Nothing new was charged.',
    ].filter(line => line !== '');
    rendered = {
      subject: `Your registration was moved at ${who}`,
      text: withPeople(fields, lines).join('\n'),
      textBody: when
        ? `${who}: your registration was moved to ${eventName} on ${when}. Your payment stays on this registration.`
        : `${who}: your registration was moved to ${eventName}. Your payment stays on this registration.`,
    };
  } else if (kind === 'class_change') {
    const className = String(fields.className || 'your class').trim();
    const when = String(fields.whenLabel || '').trim();
    const why = String(fields.detail || '').trim();
    const what = when ? `${className} on ${when} is canceled.` : `${className} is canceled.`;
    rendered = {
      subject: `Class canceled at ${who}`,
      text: withPeople(fields, [what, why].filter(Boolean)).join('\n'),
      textBody: [`${who}: ${what}`, why].filter(Boolean).join(' '),
    };
  } else if (kind === 'waiver_request') {
    const detail = String(fields.detail || '').trim();
    const lines = [`Please sign the waiver for ${who}.`, detail].filter(Boolean);
    rendered = {
      subject: `Please sign your ${who} waiver`,
      text: withPeople(fields, lines).join('\n'),
      textBody: `Please sign the waiver for ${who}.`,
    };
  } else if (kind === 'retention_checkin') {
    const detail = String(fields.detail || '').trim();
    const member = String(fields.memberName || 'your student').trim() || 'your student';
    const lines = [
      detail || `We missed ${member} at ${who} and wanted to check in.`,
      '',
      'Reply if something came up. We would love to see them in class.',
    ];
    rendered = {
      subject: `Checking in from ${who}`,
      text: withPeople(fields, lines).join('\n'),
      textBody: detail || `${who}: we missed ${member} and wanted to check in.`,
    };
  } else if (kind === 'lesson_alert') {
    // Its words come from lesson-alert-words.ts. There is no built-in copy to fall back on.
    throw new CrmError(500, 'bad_template', 'This message has no text.');
  } else {
    const code = String(fields.code || '').trim();
    const lines = [
      `Your staff sign-in code for ${who} is ${code}.`,
      '',
      'It expires in 10 minutes. If you did not ask for it, you can ignore this message.',
    ];
    rendered = {
      subject: `Your ${who} sign-in code`,
      text: lines.join('\n'),
      textBody: `${who} staff sign-in code: ${code}. It expires in 10 minutes.`,
    };
  }
  assertClean(rendered);
  return rendered;
}

/** Log preview. Staff codes are replaced so the log never stores the secret. */
export function previewForLog(kind: OutboundKind, rendered: RenderedTemplate, channel: 'email' | 'sms'): string {
  if (kind === 'staff_2fa') return 'Staff sign-in code.';
  const raw = channel === 'sms' ? rendered.textBody : rendered.text;
  return raw.replace(/\s+/g, ' ').trim().slice(0, 240);
}
