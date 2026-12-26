// Shiprocket sends its times as India local time with no zone marker. India observes no daylight saving and
// has held UTC+05:30 since 1945, so a fixed offset is exact. Reading them as UTC instead stores every courier
// time 5.5 hours late. Kept apart from the reporting offset in config/stats.ts: that one follows the report
// time zone, this one follows Shiprocket.
const SHIPROCKET_UTC_OFFSET = "+05:30";

/**
 * Reads a Shiprocket "yyyy-MM-dd HH:mm:ss[.SSS]" time as India time. A date alone is midnight in India.
 * Returns null on malformed input rather than a NaN Date.
 */
export function parseShiprocketDate(s: string | undefined | null): Date | null {
  if (!s || typeof s !== "string") return null;
  let local = s.replace(" ", "T").replace(/\.\d+$/, "");
  if (/^\d{4}-\d{2}-\d{2}$/.test(local)) local += "T00:00:00";
  const d = new Date(local + SHIPROCKET_UTC_OFFSET);
  return Number.isFinite(d.getTime()) ? d : null;
}

/**
 * Parses Shiprocket's inconsistent webhook timestamp formats, both India time.
 * Handles both "yyyy-mm-dd HH:mm:ss" and "dd mm yyyy HH:mm:ss".
 * Returns null on unparseable input (caller falls back to now()).
 */
export function parseShiprocketWebhookTimestamp(s: unknown): Date | null {
  if (typeof s !== "string" || s.trim().length === 0) return null;
  const trimmed = s.trim();

  // Format A: "2021-07-02 16:41:59" (yyyy-mm-dd starts with 4 digits + dash)
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return parseShiprocketDate(trimmed);

  // Format B: "23 05 2023 11:43:52" (dd mm yyyy space-separated)
  const m = trimmed.match(/^(\d{2}) (\d{2}) (\d{4}) (\d{2}:\d{2}:\d{2})$/);
  if (m) return parseShiprocketDate(`${m[3]}-${m[2]}-${m[1]} ${m[4]}`);

  return null;
}
