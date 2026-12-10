/**
 * Dry-run counts per school. Prints totals only: no names, no member ids.
 */

export type SummaryEntity = 'payments' | 'balances' | 'attendance' | 'ranks';

export type SummaryRow = {
  school: string;
  entity: SummaryEntity;
  read: number;
  import: number;
  skip: number;
  reasons: Record<string, number>;
};

export function bump(reasons: Record<string, number>, reason: string, count = 1) {
  if (count <= 0 || !reason) return;
  reasons[reason] = (reasons[reason] || 0) + count;
}

export function summaryLines(rows: SummaryRow[]): string[] {
  return [...rows]
    .sort((a, b) => `${a.school}\0${a.entity}`.localeCompare(`${b.school}\0${b.entity}`))
    .map(row => {
      const reasons = Object.keys(row.reasons).sort().map(key => `${key}=${row.reasons[key]}`).join(',');
      const tail = reasons ? ` (${reasons})` : '';
      return `summary ${row.school || 'unknown'} ${row.entity} read=${row.read} import=${row.import} skip=${row.skip}${tail}`;
    });
}

export function blankSummary(school: string, entity: SummaryEntity): SummaryRow {
  return { school: school || 'unknown', entity, read: 0, import: 0, skip: 0, reasons: {} };
}
