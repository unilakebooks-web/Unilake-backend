// Indian financial year (1 April to 31 March) and India calendar dates for billing. Everything is judged in
// IST (UTC+05:30, no daylight saving), never in the server's own time zone: at 00:15 on 1 April in India it is
// still 31 March in UTC, and that document belongs to the new year.

import { istToday } from "../../utils/statsWindow.js";
import { REPORTING_UTC_OFFSET } from "../../config/stats.js";

function assertValid(date: Date): void {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new RangeError("Invalid date for billing");
  }
}

/** The India calendar date of an instant as "YYYY-MM-DD". */
export function istDateString(date: Date): string {
  assertValid(date);
  return istToday(date);
}

/** The India calendar date of an instant as a date with no time, the form a Postgres DATE column stores. */
export function istDateOf(date: Date): Date {
  return new Date(`${istDateString(date)}T00:00:00.000Z`);
}

/** The last moment of the India day that contains this instant (23:59:59.999 IST). */
export function endOfIstDay(date: Date): Date {
  const start = new Date(
    `${istDateString(date)}T00:00:00${REPORTING_UTC_OFFSET}`
  );
  return new Date(start.getTime() + 24 * 60 * 60 * 1000 - 1);
}

/**
 * The year a financial year starts in, for the moment given: 15 Mar 2027 is 2026 (FY 2026-27), 1 Apr 2027
 * 00:15 IST is 2027 (FY 2027-28).
 */
export function financialYearOf(date: Date): number {
  const [year, month] = istDateString(date).split("-").map(Number) as [
    number,
    number,
  ];
  return month >= 4 ? year : year - 1;
}

/** "26-27" for the financial year that starts in 2026. */
export function fyLabel(financialYear: number): string {
  const yy = (n: number) => String(n % 100).padStart(2, "0");
  return `${yy(financialYear)}-${yy(financialYear + 1)}`;
}
