// Stored payment messages (services/paymentMessagePurge.service.ts).

/** Days a message stored whole keeps the payer's personal details, unless the setting says otherwise. */
export const DEFAULT_PAYMENT_MESSAGE_RETENTION_DAYS = 400;

/** One run rewrites at most this many batches of rows, so it ends well inside the sweep timeout. */
export const PAYMENT_MESSAGE_PURGE_BATCH = 500;
export const PAYMENT_MESSAGE_PURGE_MAX_BATCHES = 4;
