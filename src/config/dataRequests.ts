// Customer data requests (export and erase). Constants on purpose: a promise made to customers must
// not differ between environments.

import { DAY_MS } from "./dataDeletion.js";

/** Every request is answered within this long (the Privacy Policy promise). */
export const DATA_REQUEST_DUE_MS = 30 * DAY_MS;
/** An erasure waits this long after the request, so it can be cancelled. */
export const ERASURE_COOLING_OFF_MS = 7 * DAY_MS;
/** A customer can download their data once in this long. */
export const EXPORT_INTERVAL_MS = DAY_MS;
/** How long a photo link in an export works. */
export const EXPORT_LINK_SECONDS = 15 * 60;
/** A run that has not finished after this long is taken as dead and may be started again. */
export const ERASURE_STALE_RUN_MS = 10 * 60 * 1000;
/** Erasures one scheduled run works on. */
export const ERASURE_SWEEP_BATCH = 3;

export const ERASED_NAME = "Deleted customer";
/** The address an erased account is left with. The domain is reserved and never receives mail. */
export const erasedEmail = (id: string): string =>
  `deleted-${id}@invalid.example`;
