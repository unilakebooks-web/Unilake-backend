// What is kept of a Razorpay payment message. The messages also carry the payer's email, phone, card,
// bank and UPI details and free-text notes; nothing here reads those, so they are not stored.
//
// An allow-list: a field that is not named below is dropped, including any Razorpay adds later.
// The stored paths payload.payment.entity.order_id and payload.order.entity.id are read by
// services/dataDeletionGuard.service.ts, so keep both.

import type { Prisma } from "../generated/prisma/client.js";

const MESSAGE_KEYS = [
  "entity",
  "account_id",
  "event",
  "contains",
  "created_at",
];

const SECTIONS = ["payment", "order", "refund", "dispute"];

const ENTITY_KEYS = [
  "id",
  "entity",
  "order_id",
  "payment_id",
  "receipt",
  "status",
  "amount",
  "amount_paid",
  "amount_due",
  "amount_refunded",
  "amount_deducted",
  "currency",
  "method",
  "captured",
  "international",
  "attempts",
  "refund_status",
  "speed_requested",
  "speed_processed",
  "fee",
  "tax",
  "error_code",
  "error_description",
  "error_source",
  "error_step",
  "error_reason",
  "phase",
  "reason_code",
  "respond_by",
  "created_at",
];

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

function pick(source: JsonObject, keys: string[]): JsonObject {
  const kept: JsonObject = {};
  for (const key of keys) {
    if (source[key] !== undefined) kept[key] = source[key];
  }
  return kept;
}

/** A copy of the message with only the allowed fields. The given object is not changed. */
export function minimisePaymentPayload(
  payload: unknown
): Prisma.InputJsonObject {
  const message = asObject(payload);
  if (!message) return {};

  const kept = pick(message, MESSAGE_KEYS);
  const sections = asObject(message.payload);
  if (sections) {
    const keptSections: JsonObject = {};
    for (const name of SECTIONS) {
      const entity = asObject(asObject(sections[name])?.entity);
      if (!entity) continue;
      const fields = pick(entity, ENTITY_KEYS);
      // Plain values only: a nested object could carry anything.
      for (const [key, value] of Object.entries(fields)) {
        if (value !== null && typeof value === "object") delete fields[key];
      }
      keptSections[name] = { entity: fields };
    }
    kept.payload = keptSections;
  }
  return kept as Prisma.InputJsonObject;
}
