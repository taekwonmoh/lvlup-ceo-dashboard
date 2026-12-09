/**
 * GymDesk belt-label map. The live list of non-canonical labels stays outside
 * git. This module reads a CSV and writes the approved rows through the caller.
 * It does not open a database and does not print label text.
 */
import { parseTable } from './gymdesk.ts';
import { aliasKey, rankById } from './ranks.ts';

export type RankMapRow = {
  program: string;
  rawLabel: string;
  canonicalId: string;
};

export type RankMapFailure = { row: number; reason: string };

export type RankLabelMap = {
  lookup(programRaw: string, label: string): { program: string; canonicalId: string } | null;
  rows: RankMapRow[];
};

type Queryable = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
};

function headerOf(cells: string[]): string[] {
  return cells.map((cell, index) => {
    const name = cell.trim().toLowerCase().replace(/^\uFEFF/, '');
    return index === 0 ? name.replace(/^\uFEFF/, '') : name;
  });
}

function cell(row: string[], header: string[], names: string[]): string {
  for (const name of names) {
    const index = header.indexOf(name);
    if (index < 0) continue;
    const value = (row[index] || '').trim();
    if (value) return value;
  }
  return '';
}

export function emptyRankLabelMap(): RankLabelMap {
  return { rows: [], lookup: () => null };
}

export function rankLabelMap(rows: RankMapRow[]): RankLabelMap {
  const byProgram = new Map<string, RankMapRow>();
  const anyProgram = new Map<string, RankMapRow>();
  for (const row of rows) {
    const key = aliasKey(row.rawLabel);
    if (row.program) byProgram.set(`${aliasKey(row.program)}\0${key}`, row);
    else anyProgram.set(key, row);
  }
  return {
    rows,
    lookup(programRaw: string, label: string) {
      const key = aliasKey(label);
      if (!key) return null;
      const specific = byProgram.get(`${aliasKey(programRaw)}\0${key}`);
      const hit = specific || anyProgram.get(key) || null;
      if (!hit) return null;
      return { program: hit.program, canonicalId: hit.canonicalId };
    },
  };
}

/** CSV columns: raw_label, canonical_rank_id, optional program. */
export function parseRankLabelMap(text: string): { map: RankLabelMap; failures: RankMapFailure[] } {
  const table = parseTable(text || '');
  if (!table.length) return { map: emptyRankLabelMap(), failures: [] };
  const header = headerOf(table[0]);
  const failures: RankMapFailure[] = [];
  const rows: RankMapRow[] = [];
  table.slice(1).forEach((row, index) => {
    const rowNumber = index + 2;
    if (row.every(value => !String(value || '').trim())) return;
    const rawLabel = cell(row, header, ['raw_label', 'label', 'rank', 'belt', 'gymdesk_label']);
    const canonicalId = cell(row, header, ['canonical_rank_id', 'canonical_id', 'canonical']);
    const program = cell(row, header, ['program', 'curriculum']).toLowerCase();
    if (!rawLabel) {
      failures.push({ row: rowNumber, reason: 'missing_label' });
      return;
    }
    if (aliasKey(rawLabel).length > 200) {
      failures.push({ row: rowNumber, reason: 'label_too_long' });
      return;
    }
    if (!canonicalId) {
      failures.push({ row: rowNumber, reason: 'missing_canonical' });
      return;
    }
    if (!rankById(canonicalId)) {
      failures.push({ row: rowNumber, reason: 'unknown_canonical' });
      return;
    }
    rows.push({ program, rawLabel, canonicalId });
  });
  if (failures.length) return { map: emptyRankLabelMap(), failures };
  return { map: rankLabelMap(rows), failures };
}

export async function saveRankLabelMap(client: Queryable, rows: RankMapRow[]): Promise<void> {
  for (const row of rows) {
    const key = aliasKey(row.rawLabel).slice(0, 200);
    if (!key) continue;
    await client.query(
      `insert into gymdesk_rank_label_map (program, raw_label, canonical_rank_id)
       values ($1, $2, $3)
       on conflict (program, raw_label) do update set
         canonical_rank_id = excluded.canonical_rank_id,
         updated_at = now()
       where gymdesk_rank_label_map.canonical_rank_id is distinct from excluded.canonical_rank_id`,
      [aliasKey(row.program).slice(0, 40), key, row.canonicalId],
    );
  }
}

export type UnmappedRank = {
  school: string;
  program: string;
  label: string;
  count: number;
};

export async function saveRankUnmapped(client: Queryable, rows: UnmappedRank[]): Promise<void> {
  for (const row of rows) {
    if (!row.school || row.school === 'unknown') continue;
    const key = aliasKey(row.label).slice(0, 200);
    const display = safeRankLabel(row.label);
    if (!key || !display || display === '[redacted]') continue;
    await client.query(
      `insert into gymdesk_rank_unmapped
         (location_id, program, raw_label, display_label, row_count)
       values ($1, $2, $3, $4, $5)
       on conflict (location_id, program, raw_label) do update set
         display_label = excluded.display_label,
         row_count = excluded.row_count,
         updated_at = now()`,
      [row.school, row.program.slice(0, 40), key, display, row.count],
    );
  }
}

/** Drop a label that would leak an email or a phone into the manifest. */
export function safeRankLabel(label: string): string {
  const text = String(label || '').trim().slice(0, 200);
  if (!text) return '';
  if (/@/.test(text)) return '[redacted]';
  if (/\d{3}[-.)]\s*\d{3}/.test(text)) return '[redacted]';
  return text;
}
