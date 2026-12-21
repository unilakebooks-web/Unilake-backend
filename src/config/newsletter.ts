// Newsletter signup and advertising campaigns. Constants on purpose (see config/reminders.ts): a value that can be
// misconfigured in one environment gives behaviour that is wrong but never errors.
//
// ⚠️ The signup form's wording and the age bands are repeated in the frontend (the newsletter form component).
// Change the text and NEWSLETTER_WORDING_VERSION together, or a consent record names wording that was never shown.

import { DAY_MS } from "./reminders.js";

/** Tag stored with a confirmed signup: which text the visitor saw next to the form. */
export const NEWSLETTER_WORDING_VERSION = "newsletter-v1";

/** The child's age bands a visitor may pick (optional). */
export const NEWSLETTER_AGE_BANDS = [
  "0-2",
  "3-5",
  "6-8",
  "9-12",
  "13+",
] as const;

/** An unconfirmed signup is deleted after this long and is never mailed a promotion. */
export const NEWSLETTER_CONFIRM_EXPIRY_DAYS = 7;
export const NEWSLETTER_CONFIRM_EXPIRY_MS =
  NEWSLETTER_CONFIRM_EXPIRY_DAYS * DAY_MS;

/** The same address gets a new confirmation mail at most this often, so a form cannot be used to mail someone over and over. */
export const NEWSLETTER_CONFIRM_RESEND_GAP_MS = 10 * 60 * 1000;

/** One address gets at most this many confirmation mails (tries) in an India day, besides the gap above. */
export const NEWSLETTER_CONFIRM_PER_ADDRESS_DAILY = 3;

/**
 * Signups the broadcast sweep mails a missing confirmation to in one run, oldest first. Confirmation mails are
 * sent from the order sender and are counted in the same daily budget as reminders and broadcasts, but only
 * from what the budget has left after the reminder reserve (like the team's mails), so they never starve either.
 */
export const NEWSLETTER_CONFIRM_SWEEP_BATCH = 10;

/**
 * Confirmation mails may use at most this share of what the day's allowance has left after the reminder
 * reserve, and never more than the ceiling in a day, so signups (a public form) can never drain what campaigns
 * need. Campaigns are served first in every sweep.
 */
export const NEWSLETTER_CONFIRM_SPARE_SHARE = 0.3;
export const NEWSLETTER_CONFIRM_DAILY_CEILING = 25;

/** The confirmation loop of one sweep stops starting new sends after this long (the sweep itself times out at 120 s). */
export const NEWSLETTER_CONFIRM_RUN_BUDGET_MS = 25_000;

/** A scheduled broadcast whose audience grew by more than this share since the admin approved it is cancelled, not sent. */
export const SCHEDULE_MAX_GROWTH = 0.25;
export const NEWSLETTER_CONFIRM_KEY_PREFIX = "newsletter_confirm_count:";

/** Domains whose mail we have verified with the email provider: a campaign may only be sent from one of these. */
export const VERIFIED_SENDER_DOMAINS = [
  "news.unilakekids.com",
  "unilakekids.com",
];

/** Used until an admin saves a sender. Promotions go from the news subdomain; orders and reminders stay on the order sender. */
export const DEFAULT_SENDER = {
  fromAddress: "hello@news.unilakekids.com",
  fromName: "UniLake Kids",
};

/** The email plan we are on today (Resend Free). Shown in the capacity warning; buying a larger plan is the owner's step. */
export const EMAIL_PLAN = {
  name: "Resend Free",
  dailyLimit: 100,
  monthlyLimit: 3000,
};

/** Content limits of a campaign. */
export const MAX_CAMPAIGN_BLOCKS = 30;
export const MAX_CAMPAIGN_TEXT_CHARS = 12000;
export const PREHEADER_MAX_CHARS = 110;

/** A scheduled start must be at least this far ahead and at most this far ahead. */
export const SCHEDULE_MIN_LEAD_MS = 10 * 60 * 1000;
export const SCHEDULE_MAX_LEAD_MS = 30 * DAY_MS;

/** Link tags added to links on our own site in every campaign. */
export const UTM_SOURCE = "email";
export const UTM_MEDIUM = "broadcast";
