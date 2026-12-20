// The staff activity log (middlewares/staffActivityLog.ts). Constants on purpose, like config/reminders.ts.

/** Changing requests are always recorded. */
export const LOGGED_METHODS = ["POST", "PUT", "PATCH", "DELETE"];

/** Changing requests that are not recorded: marking a list as seen changes no customer or shop data. */
export const UNLOGGED_ROUTES = [
  "POST /unread/orders/seen",
  "POST /unread/contact-enquiries/seen",
];

/**
 * Reading routes that are recorded too, because they hand out a customer's personal details in bulk or as a
 * document: the order detail, the shipping label, the Bill of Supply, the customer list and its export, the
 * account list. Written as "GET " plus the route as written in the admin router (a HEAD request counts as
 * a GET). Every other read is left out: the order list and the book screens are opened all day and would
 * bury the changes.
 */
export const LOGGED_READ_ROUTES = [
  "GET /orders/:orderId",
  "GET /orders/:orderId/label",
  "GET /orders/:orderId/bill-of-supply",
  "GET /customers",
  "GET /customers/export",
  "GET /users",
];

/** How long a row is kept before the purge sweep may delete it. */
export const STAFF_LOG_RETENTION_DAYS = 365;

/** The most rows one purge run deletes, so a long backlog never holds the database or the sweep. */
export const STAFF_LOG_PURGE_BATCH = 1000;
export const STAFF_LOG_PURGE_MAX_BATCHES = 5;

/** Longest stored route parameter value, address and number of parameters. */
export const MAX_TARGET_VALUE_LENGTH = 100;
export const MAX_TARGETS = 6;
export const MAX_IP_LENGTH = 64;

/** Stored as the status when the connection closed before the response was sent (the client gave up). */
export const STATUS_CLIENT_CLOSED = 499;

/** Stored for the old address when the order had none, so the row shows both sides of the change. */
export const NO_PREVIOUS_EMAIL = "(none)";

/** The most staff accounts the filter list offers. */
export const MAX_STAFF_FILTER = 200;

/**
 * Extra values a controller may add to a row through res.locals.staffLogTargets. Only these keys are
 * stored, each capped at MAX_TARGET_VALUE_LENGTH, and controllers pass masked addresses, never raw ones.
 */
export const LOGGED_EXTRA_TARGET_KEYS = [
  "oldEmailMasked",
  "newEmailMasked",
  "newRole",
];

/** The most pages the log page can be asked for. */
export const MAX_LOG_PAGE = 100000;

/** Staff work in India: a day in the log filter is an Indian day. */
export const LOG_DAY_UTC_OFFSET = "+05:30";
