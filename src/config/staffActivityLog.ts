// The staff activity log (middlewares/staffActivityLog.ts). Constants on purpose, like config/reminders.ts.

/** Changing requests are always recorded. */
export const LOGGED_METHODS = ["POST", "PUT", "PATCH", "DELETE"];

/**
 * Reading routes that are recorded too, because they hand out a customer's personal details in bulk or as a
 * document: the shipping label, the Bill of Supply, the customer list and its export, the account list.
 * Written as "GET " plus the route as written in the admin router. Every other read is left out: the order
 * and book screens are opened all day and would bury the changes.
 */
export const LOGGED_READ_ROUTES = [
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
