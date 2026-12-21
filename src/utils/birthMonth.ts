// The child's birth month is stored as the English month name (validators/session.schema.ts BIRTH_MONTHS).
// "This month" is the month in India, the same clock the send window uses (utils/reminderTime.ts).

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export const BIRTH_MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

export function currentBirthMonthName(now: Date): string {
  return BIRTH_MONTH_NAMES[
    new Date(now.getTime() + IST_OFFSET_MS).getUTCMonth()
  ]!;
}
