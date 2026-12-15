/**
 * GymDesk Members export, Ranks column.
 *
 * A line is "<belt> - <program> (Ages x-y) [M/D/YYYY]". The belt can itself
 * contain " - " ("Green - Decided", "Level 1 - Connector"). The program is a
 * known suffix, not "whatever follows the first dash". Lines with no ages
 * clause are kept (Go Ninja, MPK, Legacy, Instructor). A bracket date is
 * required. This module does not open a network connection or a database.
 */
function awardDate(raw: string): string | null {
  const us = String(raw || '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!us) return null;
  return `${us[3]}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}`;
}

export type RankProgramSuffix = {
  label: string;
  code: string;
  /** No ladder. Counted, not resolved, and not a stop. */
  recordOnly?: boolean;
};

/** Longest label first so "Mini Tigers" wins over "Tigers". */
export const RANK_PROGRAM_SUFFIXES: RankProgramSuffix[] = [
  { label: 'athlete development program', code: 'adp' },
  { label: 'ata instructor certification', code: 'ata_instructor' },
  { label: 'tiger leadership team', code: 'tiger_leaders', recordOnly: true },
  { label: 'go ninja movement academy', code: 'goninja' },
  { label: 'movement academy', code: 'goninja' },
  { label: 'mini tigers', code: 'mini_tiger' },
  { label: 'mini-tigers', code: 'mini_tiger' },
  { label: 'lvlup legacy', code: 'legacy' },
  { label: 'lvlup ranks', code: 'songahm' },
  { label: 'mpk ranks', code: 'mpk' },
  { label: 'tae kwon do', code: 'songahm' },
  { label: 'taekwondo', code: 'songahm' },
  { label: 'tigers', code: 'tiger' },
  { label: 'go ninja', code: 'goninja' },
  { label: 'songahm', code: 'songahm' },
  { label: 'legacy', code: 'legacy' },
  { label: 'mpk', code: 'mpk' },
];

export type ParsedRankLine =
  | {
    ok: true;
    belt: string;
    programLabel: string;
    programCode: string;
    recordOnly: boolean;
    awardedOn: string;
  }
  | {
    ok: false;
    reason: 'empty' | 'missing_date' | 'unrecognized_program';
    belt: string;
    programLabel: string;
  };

export function parseGymdeskRankLine(line: string): ParsedRankLine {
  const trimmed = String(line || '').trim();
  if (!trimmed) return { ok: false, reason: 'empty', belt: '', programLabel: '' };
  const dated = trimmed.match(/^(.*?)\[(\d{1,2}\/\d{1,2}\/\d{4})\]\s*$/);
  if (!dated) return { ok: false, reason: 'missing_date', belt: '', programLabel: '' };
  const awardedOn = awardDate(dated[2]);
  if (!awardedOn) return { ok: false, reason: 'missing_date', belt: '', programLabel: '' };
  const body = dated[1].replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  const lower = body.toLowerCase();
  for (const prog of RANK_PROGRAM_SUFFIXES) {
    const needle = ' - ' + prog.label;
    if (!lower.endsWith(needle) || lower.length <= needle.length) continue;
    const belt = body.slice(0, body.length - needle.length).trim();
    if (!belt) continue;
    return {
      ok: true,
      belt,
      programLabel: prog.label,
      programCode: prog.code,
      recordOnly: prog.recordOnly === true,
      awardedOn,
    };
  }
  const parts = body.split(' - ').map(part => part.trim()).filter(Boolean);
  if (parts.length >= 2) {
    return {
      ok: false,
      reason: 'unrecognized_program',
      belt: parts.slice(0, -1).join(' - '),
      programLabel: parts[parts.length - 1],
    };
  }
  return { ok: false, reason: 'unrecognized_program', belt: body, programLabel: '' };
}
