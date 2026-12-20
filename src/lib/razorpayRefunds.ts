// Refund calls made directly over HTTPS. The Razorpay SDK drops per-request headers
// (node_modules/razorpay/dist/api.js keeps only two), so it cannot send the refund
// idempotency key, and it has no time limit.

import { config } from "../config/env.js";
import { RAZORPAY_REFUND_TIMEOUT_MS } from "../config/refunds.js";

const BASE_URL = "https://api.razorpay.com/v1";

/** The fields of a Razorpay refund that are read. */
export type RazorpayRefund = {
  id: string;
  payment_id?: string;
  amount: number;
  currency?: string;
  receipt?: string | null;
  status?: string;
};

export type CreateRefundResult =
  | { kind: "accepted"; refund: RazorpayRefund }
  /** Razorpay answered 400: it did not make this refund. */
  | { kind: "rejected"; reason: string }
  /** No usable answer. The refund may or may not exist, so it must not be treated as failed. */
  | { kind: "unknown"; reason: string };

function headers(extra: Record<string, string> = {}) {
  const { razorpayKeyId, razorpayKeySecret } = config.razorpay;
  const token = Buffer.from(`${razorpayKeyId}:${razorpayKeySecret}`).toString(
    "base64"
  );
  return { Authorization: `Basic ${token}`, ...extra };
}

const paymentUrl = (paymentId: string) =>
  `${BASE_URL}/payments/${encodeURIComponent(paymentId)}`;

/** The refunds Razorpay already holds for a payment. Throws when that cannot be known. */
export async function listPaymentRefunds(
  paymentId: string
): Promise<RazorpayRefund[]> {
  const res = await fetch(`${paymentUrl(paymentId)}/refunds?count=100`, {
    headers: headers(),
    signal: AbortSignal.timeout(RAZORPAY_REFUND_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Razorpay refund list answered ${res.status}`);
  const body = (await res.json()) as { items?: unknown };
  if (!Array.isArray(body.items))
    throw new Error("Razorpay refund list had no items");
  return body.items as RazorpayRefund[];
}

/**
 * Asks for a refund. The same key and receipt must always carry the same body, or
 * Razorpay refuses the repeat.
 */
export async function createRazorpayRefund(
  paymentId: string,
  body: {
    amount: number;
    speed: "normal";
    receipt: string;
    notes: Record<string, string>;
  },
  idempotencyKey: string
): Promise<CreateRefundResult> {
  try {
    const res = await fetch(`${paymentUrl(paymentId)}/refund`, {
      method: "POST",
      headers: headers({
        "Content-Type": "application/json",
        "X-Refund-Idempotency": idempotencyKey,
      }),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(RAZORPAY_REFUND_TIMEOUT_MS),
    });
    const answer = (await res.json().catch(() => null)) as
      | (RazorpayRefund & { error?: { description?: string } })
      | null;
    if (res.ok && answer?.id) return { kind: "accepted", refund: answer };
    const description =
      answer?.error?.description ?? `Razorpay answered ${res.status}`;
    // A 400 about a repeat or another operation in progress says nothing about this refund.
    if (
      res.status === 400 &&
      !/duplicate receipt|in progress/i.test(description)
    ) {
      return { kind: "rejected", reason: description };
    }
    return { kind: "unknown", reason: description };
  } catch (err) {
    return {
      kind: "unknown",
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}
