// Cuts a stored payment or courier message down to ids, amounts, statuses and times, for a person
// whose data is erased. An allow-list: a field a provider adds later is dropped, not kept. The paths
// the payment checks read (payload.payment.entity.order_id, payload.order.entity.id) stay.

const CONTAINERS = new Set(["payload", "payment", "order", "refund", "entity"]);

const VALUES = new Set([
  "entity",
  "event",
  "account_id",
  "id",
  "order_id",
  "payment_id",
  "amount",
  "amount_paid",
  "amount_due",
  "amount_refunded",
  "currency",
  "status",
  "method",
  "captured",
  "created_at",
  "awb",
  "current_status",
  "current_status_id",
  "current_timestamp",
  "shipment_status",
  "courier_name",
  "sr_order_id",
]);

export function scrubPaymentPayload(payload: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return out;
  }
  for (const [key, value] of Object.entries(payload)) {
    if (value !== null && typeof value === "object") {
      if (CONTAINERS.has(key) && !Array.isArray(value)) {
        out[key] = scrubPaymentPayload(value);
      }
    } else if (VALUES.has(key)) {
      out[key] = value;
    }
  }
  return out;
}
