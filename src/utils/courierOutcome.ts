import type { OrderStatus } from "../generated/prisma/client.js";
import { toPublicStatus, type PublicOrderStatus } from "./orderStatusMapping.js";

/**
 * What the courier did to a parcel that ended the shipment early.
 *
 * Shiprocket's cancelled, returned (RTO) and lost statuses all flip the order
 * to SHIPROCKET_FAILED (see SHIPROCKET_STATUS_MAP in config/shipping.ts), the
 * same status a failed booking gets. The raw status text is always stored in
 * `trackingStatus`, so the difference is read from that text instead of a new
 * column or enum value: nothing to migrate, and an older backend reads the
 * same rows unchanged.
 *
 * Only the words SHIPROCKET_STATUS_MAP already turns into a failure are
 * recognised, plus later return scans (see below), so this cannot disagree with
 * the status the webhook set. Any other text gives null, which keeps today's
 * behaviour.
 */
export type CourierOutcome = "CANCELLED" | "RETURNING" | "RETURNED" | "LOST";

const OUTCOME_BY_WORD: Record<string, CourierOutcome> = {
  CANCELED: "CANCELLED",
  CANCELLED: "CANCELLED",
  RTO: "RETURNING",
  "RTO INITIATED": "RETURNING",
  "RTO DELIVERED": "RETURNED",
  LOST: "LOST",
};

/** One spelling for a courier status: upper case, "_" and "-" read as spaces. */
export const normaliseWord = (text: string) =>
  text.trim().replace(/[\s_-]+/g, " ").toUpperCase();

/**
 * Same casing tolerance as the webhook (trimmed and upper-cased), and "RTO_..."
 * or "RTO-..." spellings read the same as the spaced ones.
 *
 * Shiprocket keeps sending further return scans after the first one ("RTO IN
 * TRANSIT" and similar). Those are not in the failure map, but they replace the
 * stored text on an order that is already failed, so any text that starts with
 * RTO still counts as a return rather than silently becoming "unknown". Only a
 * scan that ends in "delivered", and not in "not delivered" or "undelivered",
 * means the parcel is back.
 */
export function courierOutcome(
  trackingStatus: string | null | undefined
): CourierOutcome | null {
  if (!trackingStatus) return null;
  const word = normaliseWord(trackingStatus);
  const exact = OUTCOME_BY_WORD[word];
  if (exact) return exact;
  if (word.startsWith("RTO ")) {
    const back = word.endsWith(" DELIVERED") && !word.endsWith(" NOT DELIVERED");
    return back ? "RETURNED" : "RETURNING";
  }
  return null;
}

/**
 * Whether a newer scan text should be left out, so the stored courier outcome
 * stays. Scans can arrive late or out of order: a stale "IN TRANSIT" (or a text
 * we do not know) must not wipe "cancelled" or "returned", and a parcel already
 * back with us is not "on its way back" again. A new outcome replaces the old
 * one, and so does "delivered", except for a parcel that is already back. An
 * order that already reads "delivered", whatever its status, keeps it too,
 * until a new outcome.
 */
export function keepsStoredOutcome(
  order: {
    status: OrderStatus;
    trackingStatus: string | null | undefined;
  },
  incoming: string
): boolean {
  const current = courierOutcomeForAdmin(order);
  const next = courierOutcome(incoming);
  if (!current) {
    // Delivered stays delivered: a late scan must not overwrite it.
    return normaliseWord(order.trackingStatus ?? "") === "DELIVERED" && !next;
  }
  if (next) return current === "RETURNED" && next === "RETURNING";
  return current === "RETURNED" || normaliseWord(incoming) !== "DELIVERED";
}

/**
 * The same for the admin screens, which also need to see where the parcel of a cancelled order
 * is (for example on its way back).
 */
export function courierOutcomeForAdmin(order: {
  status: OrderStatus;
  trackingStatus: string | null | undefined;
}): CourierOutcome | null {
  return order.status === "CANCELLED"
    ? courierOutcome(order.trackingStatus)
    : courierOutcomeOfOrder(order);
}

/**
 * The outcome for an order, or null. A courier word on an order that is not
 * SHIPROCKET_FAILED (for example a parcel that was cancelled and then
 * delivered) says nothing about the order, so the status is checked too.
 */
export function courierOutcomeOfOrder(order: {
  status: OrderStatus;
  trackingStatus: string | null | undefined;
}): CourierOutcome | null {
  return order.status === "SHIPROCKET_FAILED"
    ? courierOutcome(order.trackingStatus)
    : null;
}

/**
 * Whether a failed order's parcel got past booking, so retrying Shiprocket is no
 * use. An AWB counts as well as a recognised word: only a booking that never
 * reached Shiprocket fails before an AWB exists, so this holds even when the
 * latest scan text is one we do not recognise.
 */
export function courierEndedShipment(order: {
  status: OrderStatus;
  trackingStatus: string | null | undefined;
  awbNumber: string | null | undefined;
}): boolean {
  return (
    order.status === "SHIPROCKET_FAILED" &&
    (courierOutcome(order.trackingStatus) !== null || !!order.awbNumber)
  );
}

/**
 * A parcel the courier first reported as cancelled, returning or lost and then
 * delivered. The order stays SHIPROCKET_FAILED (no status change is allowed from
 * there), so screens read "delivered" from the courier text instead.
 */
export function deliveredAfterFailure(order: {
  status: OrderStatus;
  trackingStatus: string | null | undefined;
}): boolean {
  return (
    order.status === "SHIPROCKET_FAILED" &&
    normaliseWord(order.trackingStatus ?? "") === "DELIVERED"
  );
}

/** The customer-facing status, allowing for a delivery after a courier failure. */
export function publicStatusOfOrder(order: {
  status: OrderStatus;
  trackingStatus: string | null | undefined;
}): PublicOrderStatus {
  return toPublicStatus(
    deliveredAfterFailure(order) ? "DELIVERED" : order.status
  );
}

// Shown to the customer next to the order. The public status code is left
// alone on purpose: other screens switch on it, so the extra line is a
// separate, additive field.
const CUSTOMER_LABEL: Record<CourierOutcome, string> = {
  CANCELLED: "Delivery cancelled by the courier, we are in touch",
  RETURNING: "On its way back to us",
  RETURNED: "Returned to us",
  LOST: "Lost in transit, we are in touch",
};

export interface ShipmentIssue {
  code: CourierOutcome;
  label: string;
}

export function toShipmentIssue(order: {
  status: OrderStatus;
  trackingStatus: string | null | undefined;
}): ShipmentIssue | null {
  const code = courierOutcomeOfOrder(order);
  return code ? { code, label: CUSTOMER_LABEL[code] } : null;
}

/** A cancel refused because the booking is already cancelled is the result we wanted. */
export function saysAlreadyCancelled(error: unknown): boolean {
  return error instanceof Error && /already\s+(been\s+)?cancel/i.test(error.message);
}
