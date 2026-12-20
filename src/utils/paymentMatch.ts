import { toSmallestUnit } from "../lib/razorpay.js";

/** The fields of a Razorpay payment that decide whether it pays an order in full. */
export interface PaymentFields {
  amount?: unknown;
  currency?: unknown;
  amount_refunded?: unknown;
  /** When the payment was made, in seconds. */
  created_at?: unknown;
}

/** The fields of our order the payment is compared with. */
export interface OrderFields {
  amount: { toNumber(): number };
  currency: string;
}

/** A number, or a string holding one, as Razorpay may send either; anything else is NaN. */
function asNumber(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "") return Number(value);
  return NaN;
}

/**
 * True only when the payment is in the order's currency, is exactly the order's amount in the
 * smallest unit (the same conversion checkout and the customer-page confirmation use) and has
 * nothing refunded. A missing amount never matches; a missing refunded amount counts as none.
 * The customer-page confirmation in paymentConfirmation.service.ts applies the same rule inline:
 * when one changes, change the other.
 */
export function paymentMatchesOrder(
  payment: PaymentFields,
  order: OrderFields
): boolean {
  let expected: number;
  try {
    expected = toSmallestUnit(order.amount.toNumber(), order.currency);
  } catch {
    return false;
  }
  const refunded =
    payment.amount_refunded === undefined || payment.amount_refunded === null
      ? 0
      : asNumber(payment.amount_refunded);
  return (
    payment.currency === order.currency &&
    asNumber(payment.amount) === expected &&
    refunded === 0
  );
}

/** When Razorpay says the payment was made. Undefined when it does not say. Only for data that came from Razorpay. */
export function paymentMadeAt(payment: PaymentFields): Date | undefined {
  const seconds = payment.created_at;
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0
    ? new Date(seconds * 1000)
    : undefined;
}
