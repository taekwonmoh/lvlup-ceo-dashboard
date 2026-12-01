/**
 * Party host and guest waivers.
 * This calls the shared library in crm/ui/waivers.js. It does not keep a
 * second template or a signature pad.
 */
import '../ui/waivers.js';
import { CrmError } from './errors.ts';

export type PartyWaiverContext = {
  audience: 'guest' | 'host';
  brand: 'lvlup' | 'goninja';
  locationId: string;
  partyId?: string;
  childName?: string;
  childAge?: string | number;
};

export type PartyWaiverStep = {
  documentCode: 'birthday_waiver_guest' | 'birthday_waiver_host';
  title: string;
  templateCode: string;
  versionId: string;
  versionNumber: number;
  mode: 'sign';
  source: 'requiredWaivers';
};

type WaiverEngine = {
  requiredWaivers: (context: Record<string, unknown>) => {
    required: Array<{ templateCode: string; title: string; versionId: string; versionNumber: number; documentCodes?: string[] }>;
  };
  templateByCode: (code: string) => { versions?: Array<{ sections?: Array<{ id: string; mark: string }> }> } | null;
  currentVersion: (template: { versions?: Array<{ sections?: Array<{ id: string; mark: string }> }> }) => { sections?: Array<{ id: string; mark: string }> } | null;
  signGroup: (input: Record<string, unknown>) => { records: Array<Record<string, unknown>> };
};

function engine(): WaiverEngine {
  const root = globalThis as typeof globalThis & { CrmWaivers?: WaiverEngine };
  if (!root.CrmWaivers) throw new CrmError(500, 'waivers_missing', 'Waiver library did not load.');
  return root.CrmWaivers;
}

function partyContext(context: PartyWaiverContext, name = 'Guest Sample', age = 9) {
  return {
    kind: 'party' as const,
    partyRole: context.audience === 'host' ? 'host' : 'guest',
    brand: context.brand,
    locationId: context.locationId,
    subjectKind: 'party' as const,
    subjectId: context.partyId || 'party',
    participant: {
      id: (context.audience || 'guest') + '-' + (context.partyId || 'party'),
      name,
      age,
      minor: age < 18,
    },
  };
}

export function requiredPartyWaivers(context: PartyWaiverContext): PartyWaiverStep[] {
  const pack = engine().requiredWaivers(partyContext(context, context.childName, Number(context.childAge) || 9));
  const documentCode = context.audience === 'host' ? 'birthday_waiver_host' : 'birthday_waiver_guest';
  return pack.required.map(row => ({
    documentCode,
    title: row.title,
    templateCode: row.templateCode,
    versionId: row.versionId,
    versionNumber: row.versionNumber,
    mode: 'sign' as const,
    source: 'requiredWaivers' as const,
  }));
}

function cleanSigner(value: unknown) {
  const signerName = String(value || '').trim().replace(/\s+/g, ' ');
  if (signerName.length < 2 || signerName.length > 80) {
    throw new CrmError(400, 'waiver_required', 'Type the name of the person agreeing to the waiver.');
  }
  if (/@/.test(signerName) || /\d{3}[-.\s]?\d{3}/.test(signerName) || /tel:|sms:/i.test(signerName)) {
    throw new CrmError(400, 'waiver_required', 'Type a name on the waiver.');
  }
  return signerName;
}

function marksFor(templateCode: string, signerName: string, body: { initials?: unknown; checks?: unknown }) {
  const template = engine().templateByCode(templateCode);
  const version = template ? engine().currentVersion(template) : null;
  const sections = version?.sections || [];
  const letters = signerName.split(' ').map(part => part[0] || '').join('').slice(0, 4).toUpperCase() || 'JS';
  const initials: Record<string, string> = {};
  const checks: Record<string, boolean> = {};
  const givenInitials = body.initials && typeof body.initials === 'object' ? body.initials as Record<string, unknown> : null;
  const givenChecks = body.checks && typeof body.checks === 'object' ? body.checks as Record<string, unknown> : null;
  for (const section of sections) {
    if (section.mark === 'initials') initials[section.id] = String(givenInitials?.[section.id] || letters);
    if (section.mark === 'checkbox') checks[section.id] = givenChecks ? givenChecks[section.id] === true : true;
  }
  return { initials, checks };
}

export function acceptPartyWaiver(context: PartyWaiverContext, body: {
  signerName?: unknown;
  accepted?: unknown;
  waiverAccepted?: unknown;
  consent?: unknown;
  signature?: unknown;
  guardianName?: unknown;
  relationship?: unknown;
  method?: unknown;
  points?: unknown;
  signatureImage?: unknown;
  initials?: unknown;
  checks?: unknown;
  childName?: unknown;
  childAge?: unknown;
  signedAt?: unknown;
}) {
  const steps = requiredPartyWaivers(context);
  const step = steps[0];
  if (!step) throw new CrmError(400, 'waiver_required', 'This party does not have a waiver attached.');
  const accepted = body.accepted === true || body.consent === true || body.waiverAccepted === true;
  if (!accepted) throw new CrmError(400, 'waiver_required', 'Check the waiver to continue.');
  const signerName = cleanSigner(body.signerName || body.signature || body.guardianName);
  const childName = cleanSigner(body.childName || 'Guest Sample');
  const age = Number(body.childAge || context.childAge || 9);
  const marks = marksFor(step.templateCode, signerName, body);
  try {
    const signed = engine().signGroup({
      guardianName: String(body.guardianName || signerName),
      relationship: body.relationship || 'Parent',
      method: body.method === 'drawn' ? 'drawn' : 'typed',
      signature: body.signature || signerName,
      points: body.points,
      signatureImage: body.signatureImage,
      consent: true,
      signedAt: typeof body.signedAt === 'string' ? body.signedAt : new Date().toISOString(),
      ip: 'sample',
      userAgent: 'sample',
      children: [{
        participant: { id: partyContext(context).participant.id, name: childName, age, minor: age < 18 },
        templateCode: step.templateCode,
        initials: marks.initials,
        checks: marks.checks,
        locationId: context.locationId,
        brand: context.brand,
        subjectKind: 'party',
        subjectId: context.partyId || 'party',
      }],
    });
    const record = signed.records[0];
    return {
      documentCode: step.documentCode,
      title: step.title,
      templateCode: step.templateCode,
      versionId: String(record.versionId || step.versionId),
      documentHash: String(record.documentHash || ''),
      signerGroupId: String(record.signerGroupId || ''),
      signatureImage: String(record.signatureImage || ''),
      mode: 'sign' as const,
      signerName,
      accepted: true as const,
      source: 'requiredWaivers' as const,
    };
  } catch (err) {
    if (err instanceof CrmError) throw err;
    const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: string }).code || '') : '';
    const message = err instanceof Error ? err.message : 'Check the waiver to continue.';
    throw new CrmError(400, code === 'phone_not_accepted' ? 'waiver_required' : 'waiver_required', message);
  }
}
