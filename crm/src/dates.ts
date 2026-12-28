/** Calendar dates in America/Chicago. */

export function chicagoToday(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

export function asDay(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const text = String(value);
  const iso = text.match(/^(\d{4}-\d{2}-\d{2})/);
  return iso ? iso[1] : null;
}

/** "Tue, Jun 16 at 5:00 PM" in Chicago, or '' when the value is not a time. */
export function chicagoWhen(value: unknown): string {
  const at = value instanceof Date ? value : new Date(String(value ?? ''));
  if (value == null || Number.isNaN(at.getTime())) return '';
  const part = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', ...options }).format(at);
  return `${part({ weekday: 'short', month: 'short', day: 'numeric' })} at ${part({ hour: 'numeric', minute: '2-digit' }).replace(/\u202f/g, ' ')}`;
}

/** "Mon, Jun 15" for a calendar day, or '' when it is not one. */
export function dayLabel(value: unknown): string {
  const day = asDay(value);
  if (!day) return '';
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' })
    .format(new Date(`${day}T00:00:00Z`));
}

const WALL = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
/** The moment of a time on the clock in Chicago, also around the nights the clocks change. */
export function chicagoInstant(day: string, time = '00:00'): Date {
  const wall = Date.parse(`${day}T${time}:00Z`);
  const ahead = (at: number) => Date.parse(`${WALL.format(at).replace(', ', 'T')}Z`) - at;
  return new Date(wall - ahead(wall - ahead(wall)));
}
