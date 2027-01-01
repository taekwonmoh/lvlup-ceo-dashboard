/**
 * Pin "today" for one test. Production code reads the clock through `new Date()` and
 * `chicagoToday()`, so a cash payment or a roster alert follows the day the suite runs
 * unless the test freezes it. The billing world's own clock is separate and stays put.
 */
export async function withChicagoDay<T>(day: string, work: () => Promise<T>): Promise<T> {
  const RealDate = Date;
  // Noon in Chicago, so the calendar day is the same in UTC and America/Chicago.
  const fixed = RealDate.parse(`${day}T18:00:00.000Z`);
  class FrozenDate extends RealDate {
    constructor(...args: [] | [string | number | Date] | [number, number, number?, number?, number?, number?, number?]) {
      if (args.length === 0) super(fixed);
      else super(...(args as [string | number | Date]));
    }
    static now() { return fixed; }
  }
  globalThis.Date = FrozenDate as DateConstructor;
  try {
    return await work();
  } finally {
    globalThis.Date = RealDate;
  }
}
