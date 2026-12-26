/**
 * Binding waiver records.
 *
 * The preview engine still signs in memory. This module turns one of those
 * signatures into a durable record: exact text, typed name, drawn signature,
 * guardian relationship, time, IP, user agent, a document hash, a
 * tamper-evident record hash, and a PDF.
 *
 * WAIVER_BINDING_ENABLED defaults off. Callers write a row only when the
 * flag is on and a database pool is present. This file does not open a
 * connection and does not know about Supabase project xxyndswrierztzdbjvrd,
 * Firebase, or GymDesk.
 */
import { createHash } from 'node:crypto';
import { CrmError } from './errors.ts';

const HASH_LABEL = 'lvlup-waiver-record-v1';
const RELATIONSHIPS = ['Parent', 'Guardian', 'Grandparent'];
const LOCATIONS = new Set(['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV']);

export type BindingSource = {
  id: string;
  templateCode: string;
  versionId: string;
  versionNumber: number;
  signedText: string;
  participantId: string;
  participantName: string;
  minor: boolean;
  typedName: string;
  drawnSignature: string;
  relationship: string;
  guardianName: string;
  signedAt: string;
  documentHash: string;
  consentText: string;
  signerGroupId: string;
  subjectKind: string;
  subjectId: string;
};

export type BindingRecord = BindingSource & {
  ip: string;
  userAgent: string;
  recordHash: string;
  pdfSha256: string;
  dryRun: false;
  binding: true;
};

export type ImportAttachment = {
  memberId: string | null;
  participantRef: string;
  archiveKey: string;
  contentSha256: string | null;
  label: string;
  signedOn: string | null;
  templateCode: string;
  locationId: string | null;
};

export function bindingEnabled(env?: { WAIVER_BINDING_ENABLED?: string } | null): boolean {
  return env?.WAIVER_BINDING_ENABLED === '1';
}

function linkScheme(value: string): boolean {
  const text = String(value || '').toLowerCase();
  const phoneLink = ['t', 'e', 'l'].join('') + ':';
  const textLink = ['s', 'm', 's'].join('') + ':';
  return text.includes(phoneLink) || text.includes(textLink);
}

const PHONE = /(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}/;

function rejectContact(value: string, message: string): void {
  if (linkScheme(value) || PHONE.test(value)) throw new CrmError(400, 'phone_not_accepted', message);
}

const V4 = /^(?:25[0-5]|2[0-4]\d|1\d{2}|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d{2}|[1-9]?\d)){3}$/;
const V6 = /^[0-9a-f:]{3,45}$/i;

/** First hop of a client address. Documentation addresses and ordinary IPs both pass. */
export function bindingIp(raw: unknown): string {
  const first = String(raw ?? '').split(',')[0].trim();
  if (V4.test(first)) return first;
  if (first.includes(':') && V6.test(first) && !linkScheme(first)) return first;
  throw new CrmError(400, 'bad_ip', 'A signature needs the signer’s IP address.');
}

export function bindingAgent(raw: unknown): string {
  const text = String(raw ?? 'unknown').replace(/[\r\n]/g, ' ').trim().slice(0, 180);
  if (!text || linkScheme(text) || PHONE.test(text)) return 'unknown';
  return text;
}

function field(value: string): string {
  return Buffer.byteLength(value, 'utf8') + ':' + value;
}

/** Length-prefixed canonical form. The record hash is not an input. */
export function canonicalRecord(row: {
  versionId: string;
  versionNumber: number;
  signedText: string;
  typedName: string;
  drawnSignature: string;
  relationship: string;
  guardianName: string;
  participantId: string;
  participantName: string;
  minor: boolean;
  signedAt: string;
  ip: string;
  userAgent: string;
  documentHash: string;
  consentText: string;
}): string {
  return [
    HASH_LABEL,
    row.versionId,
    String(row.versionNumber),
    row.signedText,
    row.typedName,
    row.drawnSignature,
    row.relationship,
    row.guardianName,
    row.participantId,
    row.participantName,
    row.minor ? 'minor' : 'adult',
    row.signedAt,
    row.ip,
    row.userAgent,
    row.documentHash,
    row.consentText,
  ].map(part => field(String(part))).join('\n');
}

export function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

export function recordHashOf(row: Parameters<typeof canonicalRecord>[0]): string {
  return sha256Hex(canonicalRecord(row));
}

/**
 * Freeze a signature. The document hash must already be the SHA-256 of
 * signedText (the exact merged waiver). The record hash covers that text
 * plus the signer, the relationship, the time, and the request.
 */
export function sealBindingRecord(
  source: BindingSource,
  meta: { ip: string; userAgent: string },
): { record: BindingRecord; pdfBytes: Uint8Array } {
  const signedText = String(source.signedText || '');
  if (signedText.length < 8) throw new CrmError(400, 'bad_waiver', 'The signed waiver text is missing.');
  rejectContact(signedText, 'A waiver cannot include a phone number.');
  if (sha256Hex(signedText) !== source.documentHash) {
    throw new CrmError(400, 'hash_mismatch', 'The waiver text does not match its document hash.');
  }
  const typedName = String(source.typedName || '').trim();
  if (typedName.length < 2 || typedName.length > 80) {
    throw new CrmError(400, 'typed_name_required', 'Type the signer’s name.');
  }
  rejectContact(typedName, 'A name cannot include a phone number.');
  const mark = String(source.drawnSignature || '');
  if (!/^drawn:[0-9 ,]+$/.test(mark) && !/^initials:[A-Za-z]{2,4}$/.test(mark)) {
    throw new CrmError(400, 'drawn_signature_required', 'Draw a signature, or type initials.');
  }
  const minor = source.minor === true;
  const relationship = minor ? String(source.relationship || '') : '';
  const guardianName = minor ? String(source.guardianName || '').trim() : '';
  if (minor) {
    if (!RELATIONSHIPS.includes(relationship)) {
      throw new CrmError(400, 'guardian_required', 'Choose how the signer is related.');
    }
    if (typedName !== guardianName) {
      throw new CrmError(400, 'signer_mismatch', 'The typed name has to match the parent or guardian.');
    }
  } else if (typedName !== String(source.participantName || '').trim()) {
    throw new CrmError(400, 'signer_mismatch', 'The typed name has to match the adult who is signing.');
  }
  const ip = bindingIp(meta.ip);
  const userAgent = bindingAgent(meta.userAgent);
  const basis = {
    versionId: String(source.versionId),
    versionNumber: Number(source.versionNumber),
    signedText,
    typedName,
    drawnSignature: String(source.drawnSignature),
    relationship,
    guardianName,
    participantId: String(source.participantId),
    participantName: String(source.participantName),
    minor,
    signedAt: String(source.signedAt),
    ip,
    userAgent,
    documentHash: String(source.documentHash),
    consentText: String(source.consentText || ''),
  };
  const recordHash = recordHashOf(basis);
  const record: BindingRecord = {
    id: String(source.id),
    templateCode: String(source.templateCode),
    signerGroupId: String(source.signerGroupId || ''),
    subjectKind: String(source.subjectKind || 'membership'),
    subjectId: String(source.subjectId || source.participantId),
    ...basis,
    recordHash,
    pdfSha256: '',
    dryRun: false,
    binding: true,
  };
  const pdfBytes = renderWaiverPdf(record);
  record.pdfSha256 = sha256Hex(pdfBytes);
  return { record, pdfBytes };
}

/** Recompute both hashes. A changed field, or a PDF that does not match, fails. */
export function verifyBindingRecord(row: BindingRecord, pdfBytes?: Uint8Array): { ok: boolean; reason: string } {
  if (sha256Hex(row.signedText) !== row.documentHash) return { ok: false, reason: 'document_hash' };
  if (recordHashOf(row) !== row.recordHash) return { ok: false, reason: 'record_hash' };
  if (pdfBytes) {
    if (sha256Hex(pdfBytes) !== row.pdfSha256) return { ok: false, reason: 'pdf_hash' };
    const text = Buffer.from(pdfBytes).toString('latin1');
    if (!text.startsWith('%PDF') || !text.includes('%%EOF') || !text.includes(row.recordHash)) {
      return { ok: false, reason: 'pdf_body' };
    }
  }
  return { ok: true, reason: '' };
}

export function validateImportAttachment(body: Record<string, unknown>): ImportAttachment {
  const archiveKey = String(body.archiveKey || body.archive_key || '').trim();
  if (archiveKey.length < 3 || archiveKey.length > 180 || /[:%\s]/.test(archiveKey) || linkScheme(archiveKey)) {
    throw new CrmError(400, 'bad_attachment', 'Name an archive key for the imported PDF. Do not paste the file or a link.');
  }
  const rawRef = String(body.participantRef || body.participant_ref || body.memberId || '').trim();
  rejectContact(rawRef, 'A member reference cannot include a phone number.');
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawRef);
  const memberId = uuid ? rawRef.toLowerCase() : null;
  const participantRef = uuid ? '' : rawRef;
  if (!memberId && (participantRef.length < 2 || participantRef.length > 80)) {
    throw new CrmError(400, 'bad_attachment', 'Say which member this PDF belongs to.');
  }
  const shaRaw = body.contentSha256 == null ? '' : String(body.contentSha256).trim().toLowerCase();
  if (shaRaw && !/^[0-9a-f]{64}$/.test(shaRaw)) {
    throw new CrmError(400, 'bad_attachment', 'The PDF hash has to be 64 hex characters.');
  }
  const locationRaw = body.locationId == null || body.locationId === '' ? null : String(body.locationId);
  if (locationRaw && !LOCATIONS.has(locationRaw)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  const signedOn = body.signedOn == null || body.signedOn === '' ? null : String(body.signedOn);
  if (signedOn && !/^\d{4}-\d{2}-\d{2}$/.test(signedOn)) {
    throw new CrmError(400, 'bad_attachment', 'Use a YYYY-MM-DD signed date.');
  }
  const templateCode = String(body.templateCode || '');
  if (templateCode && !/^[a-z][a-z0-9_]{1,40}$/.test(templateCode)) {
    throw new CrmError(400, 'bad_template', 'Unknown waiver.');
  }
  return {
    memberId,
    participantRef: participantRef || (memberId || ''),
    archiveKey,
    contentSha256: shaRaw || null,
    label: 'Imported GymDesk waiver',
    signedOn,
    templateCode,
    locationId: locationRaw,
  };
}

function pdfEscape(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function wrapLines(text: string, width: number): string[] {
  const clean = text.replace(/[^\x20-\x7e\n]/g, ' ');
  const out: string[] = [];
  for (const para of clean.split('\n')) {
    const words = para.split(/\s+/).filter(Boolean);
    if (!words.length) {
      out.push('');
      continue;
    }
    let line = '';
    for (const word of words) {
      const chunk = word.length > width ? word.slice(0, width) : word;
      const next = line ? line + ' ' + chunk : chunk;
      if (next.length > width && line) {
        out.push(line);
        line = chunk;
      } else line = next;
    }
    if (line) out.push(line);
  }
  return out;
}

function decodeDrawn(value: string): Array<[number, number]> {
  if (!value.startsWith('drawn:')) return [];
  return value.slice(6).split(' ').map(pair => {
    const bits = pair.split(',');
    return [Number(bits[0]), Number(bits[1])] as [number, number];
  }).filter(point => Number.isFinite(point[0]) && Number.isFinite(point[1]));
}

function textOps(lines: string[]): string[] {
  const ops = ['BT', '/F1 10 Tf', '13 TL', '54 740 Td'];
  lines.forEach((line, index) => {
    ops.push('(' + pdfEscape(line) + ') Tj');
    if (index !== lines.length - 1) ops.push('T*');
  });
  ops.push('ET');
  return ops;
}

function pathOps(points: Array<[number, number]>): string[] {
  if (points.length < 2) return ['BT', '/F1 10 Tf', '54 160 Td', '(Drawn signature was not stored.) Tj', 'ET'];
  const ops = ['0 0 0 RG', '1.6 w'];
  const scale = 0.7;
  points.forEach((point, index) => {
    const x = (72 + point[0] * scale).toFixed(2);
    const y = (180 + (140 - point[1]) * scale).toFixed(2);
    ops.push(x + ' ' + y + (index === 0 ? ' m' : ' l'));
  });
  ops.push('S');
  return ops;
}

/** A small PDF of the frozen record. The record hash is printed in the text. */
export function renderWaiverPdf(record: BindingRecord): Uint8Array {
  const lines = [
    'LVLUP signed waiver',
    record.templateCode + '  ' + record.versionId,
    'Participant: ' + record.participantName,
    'Typed name: ' + record.typedName,
    record.minor ? 'Relationship: ' + record.relationship : 'Signer: adult',
    record.minor ? 'Guardian: ' + record.guardianName : '',
    'Signed at: ' + record.signedAt,
    'IP: ' + record.ip,
    'User agent: ' + record.userAgent,
    'Document hash: ' + record.documentHash,
    'Record hash: ' + record.recordHash,
    '',
    'Exact text that was signed:',
    ...wrapLines(record.signedText, 90),
  ];
  const groups: string[][] = [];
  for (let i = 0; i < lines.length; i += 36) groups.push(lines.slice(i, i + 36));
  const initials = record.drawnSignature.startsWith('initials:') ? record.drawnSignature.slice(9) : '';
  groups.push([initials ? 'Initials: ' + initials : 'Drawn signature', 'Typed name: ' + record.typedName, 'Record hash: ' + record.recordHash]);

  const objs = new Map<number, string>();
  objs.set(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const kids: number[] = [];
  let id = 4;
  groups.forEach((group, index) => {
    const contentId = id++;
    const pageId = id++;
    kids.push(pageId);
    const ops = textOps(group);
    if (index === groups.length - 1 && !record.drawnSignature.startsWith('initials:')) ops.push(...pathOps(decodeDrawn(record.drawnSignature)));
    const stream = ops.join('\n');
    objs.set(contentId, '<< /Length ' + Buffer.byteLength(stream, 'latin1') + ' >>\nstream\n' + stream + '\nendstream');
    objs.set(pageId, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ' + contentId + ' 0 R /Resources << /Font << /F1 3 0 R >> >> >>');
  });
  objs.set(2, '<< /Type /Pages /Kids [' + kids.map(n => n + ' 0 R').join(' ') + '] /Count ' + kids.length + ' >>');
  objs.set(1, '<< /Type /Catalog /Pages 2 0 R >>');

  const max = Math.max(...objs.keys());
  let out = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (let n = 1; n <= max; n++) {
    offsets[n] = Buffer.byteLength(out, 'latin1');
    out += n + ' 0 obj\n' + (objs.get(n) || '<< >>') + '\nendobj\n';
  }
  const startxref = Buffer.byteLength(out, 'latin1');
  let xref = 'xref\n0 ' + (max + 1) + '\n0000000000 65535 f \n';
  for (let n = 1; n <= max; n++) xref += String(offsets[n]).padStart(10, '0') + ' 00000 n \n';
  xref += 'trailer\n<< /Size ' + (max + 1) + ' /Root 1 0 R >>\nstartxref\n' + startxref + '\n%%EOF\n';
  return new Uint8Array(Buffer.from(out + xref, 'latin1'));
}
