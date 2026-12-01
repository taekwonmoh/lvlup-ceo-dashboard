/**
 * Placeholder hook for the party guest waiver.
 *
 * A shared waiver module is landing in a parallel change. It will own templates,
 * type-based attachment rules, and digital signing (`requiredWaivers(context)`
 * plus a signing component). This file is the only party-side waiver step.
 * When that module is ready, `requiredPartyWaivers` should call
 * `requiredWaivers(context)` and return its steps. Do not add a signature pad,
 * a template editor, or attachment rules here.
 *
 * The dry run collects a typed name and a checkbox. That is not a signature system.
 */
import { CrmError } from './errors.ts';

export type PartyWaiverContext = {
  audience: 'guest' | 'host';
  brand: 'lvlup' | 'goninja';
  locationId: string;
  partyId?: string;
};

export type PartyWaiverStep = {
  documentCode: 'birthday_waiver_guest' | 'birthday_waiver_host';
  title: string;
  mode: 'placeholder';
  requiresTypedName: boolean;
  requiresCheckbox: boolean;
  source: 'party-waiver-adapter';
};

export function requiredPartyWaivers(context: PartyWaiverContext): PartyWaiverStep[] {
  const guest = context.audience !== 'host';
  return [{
    documentCode: guest ? 'birthday_waiver_guest' : 'birthday_waiver_host',
    title: guest ? 'Birthday guest waiver' : 'Birthday host waiver',
    mode: 'placeholder',
    requiresTypedName: true,
    requiresCheckbox: true,
    source: 'party-waiver-adapter',
  }];
}

export function acceptPartyWaiver(context: PartyWaiverContext, body: { signerName?: unknown; accepted?: unknown }) {
  const step = requiredPartyWaivers(context)[0];
  if (step.requiresCheckbox && body.accepted !== true) {
    throw new CrmError(400, 'waiver_required', 'Check the waiver to continue.');
  }
  const signerName = String(body.signerName || '').trim().replace(/\s+/g, ' ');
  if (step.requiresTypedName && (signerName.length < 2 || signerName.length > 60)) {
    throw new CrmError(400, 'waiver_required', 'Type the name of the person agreeing to the waiver.');
  }
  if (/@/.test(signerName) || /\d{3}[-.\s]?\d{3}/.test(signerName)) {
    throw new CrmError(400, 'waiver_required', 'Type a name on the waiver.');
  }
  return {
    documentCode: step.documentCode,
    title: step.title,
    mode: step.mode,
    signerName,
    accepted: true as const,
    source: step.source,
  };
}
