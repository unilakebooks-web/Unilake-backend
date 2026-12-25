// The team's own alert mails (services/teamMail.service.ts). Constants on purpose, like config/stats.ts.
//
// The mail plan has a small daily limit that customers' order emails need too, so these mails are capped and
// only use what the day's email budget has left after the part kept for reminders. Each recipient is one mail.

/** All team mails in one India day. */
export const TEAM_MAIL_DAILY_CAP = 10;
/** Of those, the most for contact enquiries: the form is public, and a flood must not use up the order alerts. */
export const TEAM_ENQUIRY_MAIL_DAILY_CAP = 3;
/**
 * How many urgent sends (the low image generation balance) may go out above the daily cap and above what the
 * email budget has left, so that order alerts using up the day cannot hide a balance about to run out.
 */
export const TEAM_MAIL_URGENT_EXTRA_SENDS = 2;
/** A send still unanswered after this long is given up on, so it cannot stall the scheduled sweeps. */
export const TEAM_MAIL_SEND_TIMEOUT_MS = 8_000;
/**
 * The daily summary and the low balance mail go out on the first scheduled run at or after this hour in India.
 * It is the end of the quiet hours (2 am to 10 am), when no mail that can wait is sent.
 */
export const TEAM_SUMMARY_HOUR = 10;
/** How long the day counters are kept. */
export const TEAM_MAIL_COUNT_RETENTION_DAYS = 7;
