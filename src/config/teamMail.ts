// The team's own alert mails (services/teamMail.service.ts). Constants on purpose, like config/stats.ts.
//
// The mail plan has a small daily limit that customers' order emails need too, so these mails are capped.
// Each recipient is one mail.

/** All team mails in one India day. */
export const TEAM_MAIL_DAILY_CAP = 40;
/** Of those, the most for contact enquiries: the form is public, and a flood must not use up the order alerts. */
export const TEAM_ENQUIRY_MAIL_DAILY_CAP = 10;
/** The daily summary goes out on the first scheduled run at or after this hour in India. */
export const TEAM_SUMMARY_HOUR = 9;
/** How long the day counters are kept. */
export const TEAM_MAIL_COUNT_RETENTION_DAYS = 7;
