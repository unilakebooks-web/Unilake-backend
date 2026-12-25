// A calendar month in India time, as the monthly GST figures and the pack read it. "2026-12" is
// 1 December 2026 00:00 IST up to (not including) 1 January 2027 00:00 IST.
//
// Two forms of the same month, because the data has two kinds of date:
//   firstDay and nextFirstDay   India calendar dates (UTC midnight of the date, the form a Postgres DATE
//                               column is read in); billing documents carry the date they were issued on
//   since and until             the instants the month starts and ends at; payments and refunds carry
//                               a timestamp
import { REPORTING_UTC_OFFSET } from "../../config/stats.js";

export type ReportMonth = {
  /** "2026-12" */
  label: string;
  year: number;
  month: number;
  firstDay: Date;
  /** The first day of the next month, excluded. */
  nextFirstDay: Date;
  /** The last day of the month, included. */
  lastDay: Date;
  since: Date;
  /** The start of the next month, excluded. */
  until: Date;
};

const MONTH_PATTERN = /^(\d{4})-(0[1-9]|1[0-2])$/;

/** The month for "YYYY-MM", or null when the text is not a real month. */
export function parseReportMonth(label: string): ReportMonth | null {
  const match = MONTH_PATTERN.exec(label);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const two = (n: number) => String(n).padStart(2, "0");
  const first = `${year}-${two(month)}-01`;
  const next = `${nextYear}-${two(nextMonth)}-01`;
  const firstDay = new Date(`${first}T00:00:00.000Z`);
  const nextFirstDay = new Date(`${next}T00:00:00.000Z`);
  return {
    label,
    year,
    month,
    firstDay,
    nextFirstDay,
    lastDay: new Date(nextFirstDay.getTime() - 24 * 60 * 60 * 1000),
    since: new Date(`${first}T00:00:00${REPORTING_UTC_OFFSET}`),
    until: new Date(`${next}T00:00:00${REPORTING_UTC_OFFSET}`),
  };
}
