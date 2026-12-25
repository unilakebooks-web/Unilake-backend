import { declaredValue } from "../utils/paidPreview.js";
import { stateForShiprocket } from "../config/gstStates.js";
import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import { AppError, NotFoundError, ConflictError } from "../utils/errors.js";
import {
  createOrder as shiprocketCreateOrder,
  updateOrder as shiprocketUpdateOrder,
  cancelOrder as shiprocketCancelOrder,
  assignAwb as shiprocketAssignAwb,
  generatePickup as shiprocketGeneratePickup,
  generateLabel as shiprocketGenerateLabel,
  trackByAwb as shiprocketTrackByAwb,
  getShipmentAwb as shiprocketGetShipmentAwb,
  type CreateOrderParams,
  type TrackByAwbResult,
} from "../lib/shiprocket.js";
import {
  DEFAULT_PACKAGE_LENGTH_CM,
  DEFAULT_PACKAGE_BREADTH_CM,
  DEFAULT_PACKAGE_HEIGHT_CM,
  DEFAULT_PACKAGE_WEIGHT_KG,
  MIN_DIMENSION_CM,
  MAX_DIMENSION_CM,
  MIN_WEIGHT_KG,
  MAX_WEIGHT_KG,
  SHIPROCKET_STATUS_MAP,
} from "../config/shipping.js";
import type { CoverType, OrderStatus, Prisma } from "../generated/prisma/client.js";
import { isCancelLocked } from "../utils/refundState.js";
import { notifyAwbGenerated, notifyOrderDelivered } from "./notification.service.js";
import {
  courierEndedShipment,
  courierOutcome,
  saysAlreadyCancelled,
  keepsStoredOutcome,
  normaliseWord,
} from "../utils/courierOutcome.js";
import {
  assertAddressSyncedForAwb,
  assertNoAddressChangeSince,
  closeAddressChangesAfterAwb,
  getLatestAddressSeq,
} from "./orderAddress.service.js";

/**
 * Shiprocket's public tracking page for an AWB. Works from the moment the AWB
 * is assigned (shows "awaiting pickup" until the first scan).
 *
 * ⚠️ Built from Shiprocket's standard public pattern, not returned by their
 * API at this stage. Once a real shipment is scanned, compare this against the
 * track_url that refresh-tracking stores and adjust here if they differ.
 */
export function buildShiprocketTrackingUrl(awbCode: string): string {
  return `https://shiprocket.co/tracking/${encodeURIComponent(awbCode)}`;
}

/**
 * Product name sent to Shiprocket as order_items[0].name - shows on the
 * shipping label so the packer can match the right box to the right order.
 *
 * Format: `[Child Name]_[HARDCOVER|SOFTCOVER]_[Book Title]`, e.g.
 * "Aarav_HARDCOVER_The Magic Treehouse". Spaces inside the name and title are
 * kept as-is; coverType is the raw enum value.
 *
 * Shared by Phase A (createOrder) and Phase B (updateOrder) so the two calls
 * always send the same name. Phase B re-sends it, so an order created under an
 * older format is renamed to this one when the admin confirms dimensions.
 *
 * childName is required before generation, so it should always be present by
 * this stage. If it is ever missing, the segment is dropped rather than
 * failing the shipment: "HARDCOVER_The Magic Treehouse".
 */
function buildShiprocketProductName(
  childName: string | null,
  coverType: CoverType,
  comicTitle: string
): string {
  const trimmedChildName = childName?.trim();
  return [trimmedChildName, coverType, comicTitle]
    .filter((segment): segment is string => Boolean(segment))
    .join("_");
}

// ============================================================
// SHIPROCKET SERVICE - Phase A & Phase B business logic
// ============================================================
//
// Sits between the raw Shiprocket client (src/lib/shiprocket.ts) and the
// two callers: the BullMQ worker (Phase A) and the admin endpoint
// (Phase B - Section 7). Neither caller should ever import from
// src/lib/shiprocket.ts directly.
//
// Two-stage flow:
//   Phase A (auto, worker-driven)
//     PDF is compiled → session flips to SHIPMENT_QUEUED → worker fires.
//     We call Shiprocket createOrder with PLACEHOLDER dimensions from
//     shipping.ts. Real dimensions come from the admin later. Result:
//     Order.status = READY_TO_SHIP, OrderSession.status = COMPLETED.
//
//   Phase B (admin, HTTP-driven)
//     Admin packs the book, measures/weighs, submits real dimensions via
//     the admin endpoint. We push those to Shiprocket via updateOrder,
//     then assign the AWB, then schedule pickup. Order.status stays at
//     READY_TO_SHIP - the webhook flips it to SHIPPED when the courier
//     first scans the AWB.

// ============================================================
// PHASE A
// ============================================================

/**
 * Runs the Phase A "create Shiprocket order" flow for a session.
 *
 * Idempotency:
 *   - If Order.shiprocketOrderId is already set AND Order.status has moved
 *     past CONFIRMED (READY_TO_SHIP / SHIPPED / DELIVERED / SHIPROCKET_FAILED),
 *     this is a no-op - worker retry after a successful prior run.
 *   - If shiprocketOrderId is set but status is still early, someone reset
 *     the status manually. Log and no-op; needs admin attention.
 *   - Otherwise, call Shiprocket createOrder, save IDs, flip status.
 *
 * Failures propagate: the worker catches them, BullMQ retries per policy,
 * final failure flips Order.status = SHIPROCKET_FAILED and
 * OrderSession.status = SHIPMENT_FAILED (handled in the worker's
 * `failed` listener, not here).
 */
export async function createShipmentForSession(
  orderSessionId: string
): Promise<
  { shiprocketOrderId: string; shipmentId: string } | { skipped: true }
> {
  logger.info(
    { orderSessionId },
    "[Shiprocket Service] Phase A: createShipmentForSession start"
  );

  // Load session + order + comic (need title for the shipping label).
  const session = await prisma.orderSession.findUnique({
    where: { id: orderSessionId },
    include: {
      order: true,
      comic: { select: { id: true, title: true } },
    },
  });

  if (!session) {
    throw new NotFoundError(
      `OrderSession ${orderSessionId} not found in createShipmentForSession`
    );
  }
  if (!session.order) {
    throw new ConflictError(
      `OrderSession ${orderSessionId} has no Order, cannot create shipment`
    );
  }

  const order = session.order;

  // A late job of a cancelled order must not book a courier.
  if (isCancelLocked(order)) {
    logger.info(
      { orderSessionId, orderId: order.id },
      "[Shiprocket Service] Order cancelled or being cancelled, no shipment created"
    );
    return { skipped: true };
  }

  // Idempotency check #1: already created and moved on
  if (
    order.shiprocketOrderId &&
    ["READY_TO_SHIP", "SHIPPED", "DELIVERED", "SHIPROCKET_FAILED"].includes(
      order.status
    )
  ) {
    logger.info(
      {
        orderSessionId,
        orderId: order.id,
        shiprocketOrderId: order.shiprocketOrderId,
        orderStatus: order.status,
      },
      "[Shiprocket Service] Shipment already created, skipping"
    );
    return { skipped: true };
  }

  // Idempotency check #2: ID exists but status is inconsistent
  if (order.shiprocketOrderId) {
    logger.warn(
      {
        orderSessionId,
        orderId: order.id,
        shiprocketOrderId: order.shiprocketOrderId,
        orderStatus: order.status,
      },
      "[Shiprocket Service] shiprocketOrderId is set but status is inconsistent, no-op, needs admin attention"
    );
    return { skipped: true };
  }

  // Validate the shipping snapshot on Order. These were copied from
  // OrderSession at order creation; if any critical field is null the
  // order should never have reached this stage.
  const missing: string[] = [];
  if (!order.shippingName) missing.push("shippingName");
  if (!order.shippingLine1) missing.push("shippingLine1");
  if (!order.shippingCity) missing.push("shippingCity");
  if (!order.shippingState) missing.push("shippingState");
  if (!order.shippingZip) missing.push("shippingZip");
  if (!order.shippingCountry) missing.push("shippingCountry");
  if (!order.shippingPhone) missing.push("shippingPhone");
  if (missing.length > 0) {
    throw new ConflictError(
      `Order ${order.id} missing shipping fields: ${missing.join(", ")}`
    );
  }

  // Split the shipping name into first/last. If only one word, Shiprocket
  // still accepts empty last name.
  const nameParts = order.shippingName!.trim().split(/\s+/);
  const firstName = nameParts[0]!;
  const lastName = nameParts.slice(1).join(" ") || undefined;

  const params: CreateOrderParams = {
    ourOrderId: order.id,
    billing: {
      firstName,
      lastName,
      address1: order.shippingLine1!,
      address2: order.shippingLine2 ?? undefined,
      city: order.shippingCity!,
      pincode: order.shippingZip!,
      state: stateForShiprocket(order.shippingState!),
      country: order.shippingCountry!,
      email: order.notificationEmail ?? session.notificationEmail ?? "",
      phone: order.shippingPhone!,
    },
    item: {
      name: buildShiprocketProductName(
        session.childName,
        order.coverType,
        session.comic.title
      ),
      sku: session.comic.id,
      units: 1,
      // amount is Decimal; toNumber() is safe here - INR max ~10^4 for a single book.
      sellingPrice: declaredValue(order),
    },
    paymentMethod: "Prepaid",
    subTotal: declaredValue(order),
    dimensions: {
      length: DEFAULT_PACKAGE_LENGTH_CM,
      breadth: DEFAULT_PACKAGE_BREADTH_CM,
      height: DEFAULT_PACKAGE_HEIGHT_CM,
      weight: DEFAULT_PACKAGE_WEIGHT_KG,
    },
  };

  logger.debug(
    { orderSessionId, orderId: order.id, productName: params.item.name },
    "[Shiprocket Service] Phase A: product name being sent to Shiprocket"
  );

  const result = await shiprocketCreateOrder(params);

  // Save IDs and flip status. Both flips are guarded so a concurrent status
  // change (extremely unlikely at this stage) is safe.
  await prisma.$transaction(async (tx) => {
    await tx.order.update({
      where: { id: order.id },
      data: {
        shiprocketOrderId: result.shiprocketOrderId,
        shiprocketShipmentId: result.shipmentId,
      },
    });

    // Order.status: allow flip from GENERATED or CONFIRMED (whichever the
    // upstream flow currently uses). If Order.status is already past this
    // point, don't overwrite.
    await tx.order.updateMany({
      where: {
        id: order.id,
        status: { in: ["GENERATED", "CONFIRMED"] },
        cancelRequestedAt: null,
      },
      data: { status: "READY_TO_SHIP" },
    });

    // Session flip: SHIPMENT_QUEUED → COMPLETED. User's journey is done.
    await tx.orderSession.updateMany({
      where: { id: orderSessionId, status: "SHIPMENT_QUEUED" },
      data: { status: "COMPLETED" },
    });
  });

  await cancelBookingOfCancelledOrder(order.id, result.shiprocketOrderId);

  logger.info(
    {
      orderSessionId,
      orderId: order.id,
      shiprocketOrderId: result.shiprocketOrderId,
      shipmentId: result.shipmentId,
    },
    "[Shiprocket Service] Phase A complete, order = READY_TO_SHIP, session = COMPLETED"
  );

  return {
    shiprocketOrderId: result.shiprocketOrderId,
    shipmentId: result.shipmentId,
  };
}

/**
 * A cancellation started while the AWB was being assigned: take the booking back. If that
 * fails the AWB is recorded, so the cancellation asks for it to be cancelled in the panel.
 */
async function cancelBookingAfterAssign(
  orderId: string,
  shiprocketOrderId: string,
  awbNumber: string
): Promise<void> {
  try {
    await shiprocketCancelOrder({ shiprocketOrderIds: [shiprocketOrderId] });
  } catch (err) {
    if (saysAlreadyCancelled(err)) return;
    logger.error(
      { err, orderId, shiprocketOrderId, awbNumber },
      "[Shiprocket Service] A booking of a cancelled order may still be live, cancel it in the Shiprocket panel"
    );
    await prisma.order.update({
      where: { id: orderId },
      data: { awbNumber, courierCancelFailedAt: new Date() },
    });
  }
}

/**
 * The order was cancelled while the courier was booking it: take the booking back. Never
 * fails the job; a failure is logged for the team.
 */
async function cancelBookingOfCancelledOrder(
  orderId: string,
  shiprocketOrderId: string
): Promise<void> {
  try {
    const current = await prisma.order.findUnique({
      where: { id: orderId },
      select: { status: true },
    });
    if (current?.status !== "CANCELLED") return;
    await shiprocketCancelOrder({ shiprocketOrderIds: [shiprocketOrderId] });
  } catch (err) {
    if (saysAlreadyCancelled(err)) return;
    logger.error(
      { err, orderId, shiprocketOrderId },
      "[Shiprocket Service] A booking of a cancelled order may still be live, cancel it in the Shiprocket panel"
    );
    // Puts it on the admin attention list. A raw statement leaves updatedAt alone.
    await prisma.$executeRaw`UPDATE "orders" SET "courierCancelFailedAt" = ${new Date()} WHERE "id" = ${orderId}`;
  }
}

/**
 * Admin-triggered retry for an order stuck at SHIPROCKET_FAILED.
 * Section 7 - endpoint 4 of 8.
 *
 * Two paths:
 *
 *   CLEAN RETRY (order.shiprocketOrderId is null)
 *     First Phase A attempt failed before Shiprocket accepted the order.
 *     Call createShipmentForSession, then flip Order.status and
 *     OrderSession.status ourselves - createShipmentForSession's internal
 *     transaction only flips from GENERATED/CONFIRMED, not from
 *     SHIPROCKET_FAILED.
 *
 *   RECOVERY (order.shiprocketOrderId is set)
 *     Shiprocket accepted the order previously; only our DB write failed
 *     after. Do NOT re-call createOrder - Shiprocket would 422 on duplicate
 *     order_id. Just reconcile our DB.
 *
 * Only valid when Order.status === "SHIPROCKET_FAILED". Any other status
 * throws 409 - retrying a healthy order would be destructive.
 *
 * Shiprocket-side failures on the clean-retry path propagate as-is; the
 * order stays SHIPROCKET_FAILED and admin can try again once the
 * underlying issue is fixed.
 */
export async function retryPhaseAForFailedOrder(orderId: string): Promise<{
  shiprocketOrderId: string;
  shiprocketShipmentId: string;
  status: "READY_TO_SHIP";
  recovered: boolean; // true if we skipped the Shiprocket call (recovery path)
}> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      status: true,
      shiprocketOrderId: true,
      shiprocketShipmentId: true,
      orderSessionId: true,
      trackingStatus: true,
      awbNumber: true,
      cancelRequestedAt: true,
    },
  });

  if (!order) {
    throw new NotFoundError(`Order ${orderId} not found`);
  }

  if (order.cancelRequestedAt) {
    throw new ConflictError(`Order ${orderId} is cancelled or being cancelled`);
  }

  if (order.status !== "SHIPROCKET_FAILED") {
    throw new ConflictError(
      `Order ${orderId} is ${order.status}, retry is only allowed on SHIPROCKET_FAILED`
    );
  }

  // The courier cancelled, returned or lost the parcel: Shiprocket already has
  // the order, so the recovery path below would flip it back to READY_TO_SHIP
  // and the book would look ready to go while it is coming back. Nothing here
  // can fix that; the admin decides what to do with the order.
  if (courierEndedShipment(order)) {
    throw new ConflictError(
      "This parcel is already with the courier. Retrying Shiprocket would mark it ready to ship again. Check its tracking, then contact Shiprocket or refund the customer."
    );
  }

  // -- Recovery path ------------------------------------------
  // Shiprocket-side call succeeded previously; reconcile DB only.
  if (order.shiprocketOrderId && order.shiprocketShipmentId) {
    logger.info(
      {
        orderId,
        shiprocketOrderId: order.shiprocketOrderId,
        shiprocketShipmentId: order.shiprocketShipmentId,
      },
      "[Shiprocket Service] Retry: recovery path (Shiprocket IDs present, DB reconcile only)"
    );

    await prisma.$transaction(async (tx) => {
      await markReadyToShip(tx, orderId);
      await tx.orderSession.update({
        where: { id: order.orderSessionId },
        data: { status: "COMPLETED" },
      });
    });

    return {
      shiprocketOrderId: order.shiprocketOrderId,
      shiprocketShipmentId: order.shiprocketShipmentId,
      status: "READY_TO_SHIP",
      recovered: true,
    };
  }

  // -- Clean retry path ---------------------------------------
  // No Shiprocket IDs yet - re-run Phase A.
  logger.info(
    { orderId, orderSessionId: order.orderSessionId },
    "[Shiprocket Service] Retry: clean path (no Shiprocket IDs, calling createShipmentForSession)"
  );

  const result = await createShipmentForSession(order.orderSessionId);

  // createShipmentForSession returns { skipped: true } only when
  // shiprocketOrderId is already set. We just verified it's null, so this
  // branch would indicate a race we did not design for.
  if ("skipped" in result) {
    throw new AppError(
      `Retry for order ${orderId} returned skipped unexpectedly, possible race condition`,
      500,
      "RETRY_INCONSISTENT_STATE"
    );
  }

  // createShipmentForSession saved shiprocketOrderId/shipmentId but its
  // status-flip guard is ["GENERATED", "CONFIRMED"] - SHIPROCKET_FAILED
  // falls through. Flip both statuses here.
  await prisma.$transaction(async (tx) => {
    await markReadyToShip(tx, orderId);
    await tx.orderSession.update({
      where: { id: order.orderSessionId },
      data: { status: "COMPLETED" },
    });
  });

  logger.info(
    {
      orderId,
      shiprocketOrderId: result.shiprocketOrderId,
      shipmentId: result.shipmentId,
    },
    "[Shiprocket Service] Retry complete, order = READY_TO_SHIP"
  );

  return {
    shiprocketOrderId: result.shiprocketOrderId,
    shiprocketShipmentId: result.shipmentId,
    status: "READY_TO_SHIP",
    recovered: false,
  };
}

/** The retry's flip back to ready. Refused when a cancellation started meanwhile. */
async function markReadyToShip(
  tx: Prisma.TransactionClient,
  orderId: string
): Promise<void> {
  const { count } = await tx.order.updateMany({
    where: { id: orderId, status: "SHIPROCKET_FAILED", cancelRequestedAt: null },
    data: { status: "READY_TO_SHIP" },
  });
  if (count !== 1) {
    throw new ConflictError(`Order ${orderId} changed, reload the page`);
  }
}

// ============================================================
// PHASE B
// ============================================================

export type FinalDimensions = {
  length: number;
  breadth: number;
  height: number;
  weight: number;
};

/**
 * Validates admin-entered final dimensions against the bounds in shipping.ts.
 * Throws ValidationError with a clear message so the admin endpoint can
 * return a 400 with the actual bad field name.
 */
function validateFinalDimensions(d: FinalDimensions): void {
  const check = (n: number, min: number, max: number, name: string) => {
    if (!Number.isFinite(n) || n < min || n > max) {
      throw new AppError(
        `Invalid ${name}: must be between ${min} and ${max}, got ${n}`,
        400,
        "SHIPROCKET_INVALID_DIMENSIONS"
      );
    }
  };
  check(d.length, MIN_DIMENSION_CM, MAX_DIMENSION_CM, "length");
  check(d.breadth, MIN_DIMENSION_CM, MAX_DIMENSION_CM, "breadth");
  check(d.height, MIN_DIMENSION_CM, MAX_DIMENSION_CM, "height");
  check(d.weight, MIN_WEIGHT_KG, MAX_WEIGHT_KG, "weight");
}

/**
 * Runs Phase B for an order: push real dimensions → assign AWB → schedule pickup.
 *
 * Called inline from the admin "confirm dimensions" endpoint (Section 7).
 * NOT idempotent as a whole - but each sub-step guards itself:
 *   - updateOrder is safe to re-send
 *   - assignAwb refuses a second call once AWB exists
 *   - generatePickup refuses if pickup already generated
 *
 * If assignAwb or generatePickup has already run, callers should not invoke
 * this function again - enforced via the awbNumber / pickupGeneratedAt
 * checks below.
 *
 * On success, Order gets: finalLength/Breadth/Height/Weight, awbNumber,
 * courierId, courierName, awbGeneratedAt, pickupScheduledDate,
 * pickupGeneratedAt. Order.status stays at READY_TO_SHIP - the Shiprocket
 * webhook flips it to SHIPPED when the courier first scans.
 */
export async function pushDimensionsAssignAwbAndSchedulePickup(
  orderId: string,
  dimensions: FinalDimensions
): Promise<{
  awbCode: string;
  courierName: string;
  pickupScheduledDate: Date | null;
}> {
  validateFinalDimensions(dimensions);

  logger.info(
    { orderId, dimensions },
    "[Shiprocket Service] Phase B: pushDimensionsAssignAwbAndSchedulePickup start"
  );

  // An admin may have changed the delivery address. While Shiprocket might still
  // hold the old one, booking the AWB would send the parcel there, so refuse.
  // This comes BEFORE the order is read, and the latest change number is read before
  // the check: a change committed after this point is caught by the second check,
  // just before the AWB is booked (which also covers the address read below); one
  // committed in between shows up as unsynced in the check itself.
  const addressSeqAtStart = await getLatestAddressSeq(orderId);
  await assertAddressSyncedForAwb(orderId);

  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      orderSession: {
        include: { comic: { select: { id: true, title: true } } },
      },
    },
  });

  if (!order) {
    throw new NotFoundError(`Order ${orderId} not found in Phase B`);
  }
  if (order.status !== "READY_TO_SHIP") {
    throw new ConflictError(
      `Order ${orderId} is ${order.status}, must be READY_TO_SHIP for Phase B`
    );
  }
  if (order.cancelRequestedAt) {
    throw new ConflictError(`Order ${orderId} is cancelled or being cancelled`);
  }
  if (!order.shiprocketOrderId || !order.shiprocketShipmentId) {
    throw new ConflictError(
      `Order ${orderId} missing shiprocketOrderId / shipmentId, Phase A did not run`
    );
  }
  if (order.awbNumber) {
    throw new ConflictError(
      `Order ${orderId} already has an AWB (${order.awbNumber}), Phase B already ran`
    );
  }

  // 1. Save final dimensions locally BEFORE the Shiprocket calls. If any
  // downstream call fails, at least the DB reflects what the admin entered
  // and they can see what they typed.
  await prisma.order.update({
    where: { id: orderId },
    data: {
      finalLength: dimensions.length,
      finalBreadth: dimensions.breadth,
      finalHeight: dimensions.height,
      finalWeight: dimensions.weight,
    },
  });

  // 2. Rebuild the same params shape used for createOrder, with the real
  // dimensions swapped in. Shiprocket's update endpoint accepts the full
  // payload and only mutates dimensions + items.
  const nameParts = order.shippingName!.trim().split(/\s+/);
  const firstName = nameParts[0]!;
  const lastName = nameParts.slice(1).join(" ") || undefined;

  const params: CreateOrderParams = {
    ourOrderId: order.id,
    billing: {
      firstName,
      lastName,
      address1: order.shippingLine1!,
      address2: order.shippingLine2 ?? undefined,
      city: order.shippingCity!,
      pincode: order.shippingZip!,
      state: stateForShiprocket(order.shippingState!),
      country: order.shippingCountry!,
      email:
        order.notificationEmail ?? order.orderSession.notificationEmail ?? "",
      phone: order.shippingPhone!,
    },
    item: {
      name: buildShiprocketProductName(
        order.orderSession.childName,
        order.coverType,
        order.orderSession.comic.title
      ),
      sku: order.orderSession.comic.id,
      units: 1,
      sellingPrice: declaredValue(order),
    },
    paymentMethod: "Prepaid",
    subTotal: declaredValue(order),
    dimensions,
  };

  logger.debug(
    { orderId, productName: params.item.name },
    "[Shiprocket Service] Phase B: product name being sent to Shiprocket"
  );

  await shiprocketUpdateOrder(params);
  logger.info({ orderId }, "[Shiprocket Service] Phase B: updateOrder done");

  // The address must not have been changed since this function began (see above).
  await assertNoAddressChangeSince(orderId, addressSeqAtStart);

  // A cancellation may have started during the call above.
  const current = await prisma.order.findUnique({
    where: { id: orderId },
    select: { cancelRequestedAt: true },
  });
  if (current?.cancelRequestedAt) {
    throw new ConflictError(`Order ${orderId} is cancelled or being cancelled`);
  }

  // 3. Assign AWB
  const awbResult = await shiprocketAssignAwb({
    shipmentId: order.shiprocketShipmentId,
  });

  // Guarded: a cancellation started while the courier was assigning the AWB wins.
  const written = await prisma.order.updateMany({
    where: { id: orderId, cancelRequestedAt: null },
    data: {
      awbNumber: awbResult.awbCode,
      courierId: awbResult.courierId,
      courierName: awbResult.courierName,
      awbGeneratedAt: awbResult.awbGeneratedAt,
      // Shiprocket's track API returns no URL until the courier's first scan,
      // so the public link is built from the AWB now - the customer email
      // below and the admin panel then show the same link immediately. A later
      // refresh-tracking overwrites it with Shiprocket's own track_url.
      trackingUrl: buildShiprocketTrackingUrl(awbResult.awbCode),
    },
  });
  if (written.count !== 1) {
    await cancelBookingAfterAssign(orderId, order.shiprocketOrderId, awbResult.awbCode);
    throw new ConflictError(
      `Order ${orderId} is cancelled or being cancelled, the booking was taken back`
    );
  }

  logger.info(
    { orderId, awbCode: awbResult.awbCode, courierName: awbResult.courierName },
    "[Shiprocket Service] Phase B: assignAwb done"
  );

  // An address edit that committed during the assignAwb call above cannot be sent in time:
  // close it with a "check the label" message instead of leaving it waiting.
  await closeAddressChangesAfterAwb(orderId, addressSeqAtStart).catch((err) => {
    logger.error(
      { err, orderId },
      "[Shiprocket Service] closing address changes after the AWB failed (swallowed)"
    );
  });

  // Packed-and-ready email - exactly once: Phase B refuses to run again once
  // awbNumber is set (guard above). Sent here, after the AWB rather than after
  // pickup, because the AWB is the admin action this email announces; a
  // pickup-scheduling failure below is an ops problem and the tracking link is
  // valid regardless. Fire-and-forget - never blocks the admin response.
  notifyAwbGenerated(orderId).catch((err) => {
    logger.error(
      { orderId, err },
      "[Shiprocket Service] notifyAwbGenerated failed (swallowed)"
    );
  });

  // 4. Generate pickup
  const pickupResult = await shiprocketGeneratePickup({
    shipmentId: order.shiprocketShipmentId,
  });

  await prisma.order.update({
    where: { id: orderId },
    data: {
      pickupScheduledDate: pickupResult.pickupScheduledDate,
      pickupGeneratedAt: pickupResult.pickupGeneratedAt,
    },
  });

  logger.info(
    {
      orderId,
      pickupScheduledDate:
        pickupResult.pickupScheduledDate?.toISOString() ?? null,
    },
    "[Shiprocket Service] Phase B: generatePickup done"
  );

  return {
    awbCode: awbResult.awbCode,
    courierName: awbResult.courierName,
    pickupScheduledDate: pickupResult.pickupScheduledDate,
  };
}

// ============================================================
// WEBHOOK STATUS UPDATE
// ============================================================
//
// Called from webhook.service.ts::handleShiprocketWebhook after the
// WebhookEvent row has been created (dedup gate passed).
//
// Responsibilities:
//   - Look up our Order by AWB, or by Shiprocket's order id when the courier was changed
//   - Always update trackingStatus + trackingUpdatedAt (raw audit trail)
//   - Optionally flip Order.status if the raw status maps to a target
//     enum AND the current status permits that transition
//   - Set shippedAt / deliveredAt on the first transition into those states
//   - Trigger notifyUser on shipped/delivered (TODO stub for now)
//
// Idempotent: repeat webhooks for the same status re-write the same values
// and never move Order.status backwards.

/**
 * Which source statuses may transition to a given target on webhook.
 * Anything not listed is a no-op status flip (raw tracking still updates).
 *
 * DELIVERED and CANCELLED are terminal - never overwritten by webhook.
 * SHIPPED allows self-transition so timestamps refresh cleanly on repeats.
 */
const WEBHOOK_ALLOWED_TRANSITIONS: Partial<Record<OrderStatus, OrderStatus[]>> =
  {
    SHIPPED: ["READY_TO_SHIP", "SHIPPED"],
    DELIVERED: ["READY_TO_SHIP", "SHIPPED"],
    SHIPROCKET_FAILED: ["READY_TO_SHIP", "SHIPPED"],
  };

/**
 * Parses Shiprocket's inconsistent webhook timestamp formats.
 * Handles both "yyyy-mm-dd HH:mm:ss" and "dd mm yyyy HH:mm:ss".
 * Returns null on unparseable input (caller falls back to now()).
 */
function parseShiprocketWebhookTimestamp(s: unknown): Date | null {
  if (typeof s !== "string" || s.trim().length === 0) return null;
  const trimmed = s.trim();

  // Format A: "2021-07-02 16:41:59" (yyyy-mm-dd starts with 4 digits + dash)
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    const iso = trimmed.replace(" ", "T") + "Z";
    const d = new Date(iso);
    return Number.isFinite(d.getTime()) ? d : null;
  }

  // Format B: "23 05 2023 11:43:52" (dd mm yyyy space-separated)
  const m = trimmed.match(/^(\d{2}) (\d{2}) (\d{4}) (\d{2}:\d{2}:\d{2})$/);
  if (m) {
    const iso = `${m[3]}-${m[2]}-${m[1]}T${m[4]}Z`;
    const d = new Date(iso);
    return Number.isFinite(d.getTime()) ? d : null;
  }

  return null;
}

// ============================================================
// COURIER CHANGE
// ============================================================
//
// Changing the courier in Shiprocket gives the same order a new AWB. Shiprocket's order and shipment
// ids stay, so they are how the new AWB is tied back to our order.

type AwbHolder = {
  id: string;
  status: OrderStatus;
  awbNumber: string | null;
  trackingStatus: string | null;
  shippedAt: Date | null;
  cancelRequestedAt: Date | null;
  awbGeneratedAt?: Date | null;
  replacedAwbNumbers?: string[];
};

/**
 * Stores a new AWB on an order and remembers the old one. Returns false, changing nothing, unless the
 * order has an AWB to change from and can still be shipped. An order that failed only because the old
 * booking was cancelled before pickup goes back to READY_TO_SHIP.
 *
 * An order with no AWB is left alone: the webhook can arrive before our own "assign AWB" has saved its
 * answer, and that is not a courier change.
 *
 * `fromShipment` means Shiprocket was just asked which AWB the shipment has now, so it may also be one
 * the order had before. A webhook can be late, so it may not.
 */
async function adoptNewAwb(
  order: AwbHolder,
  next: {
    awb: string;
    courierName: string;
    rawStatus: string;
    assignedAt?: Date | null;
    fromShipment?: boolean;
  }
): Promise<boolean> {
  const revive =
    order.status === "SHIPROCKET_FAILED" &&
    !order.shippedAt &&
    courierOutcome(order.trackingStatus) === "CANCELLED";
  const replaced = order.replacedAwbNumbers ?? [];
  // A late scan of an AWB we never saw: it was assigned before the one we have.
  const older =
    !!next.assignedAt &&
    !!order.awbGeneratedAt &&
    next.assignedAt < order.awbGeneratedAt;

  if (
    !order.awbNumber ||
    order.cancelRequestedAt ||
    order.awbNumber === next.awb ||
    (!next.fromShipment && (replaced.includes(next.awb) || older)) ||
    // A cancelled booking is never the one to move to.
    normaliseWord(next.rawStatus).includes("CANCEL") ||
    !(revive || order.status === "READY_TO_SHIP" || order.status === "SHIPPED")
  ) {
    return false;
  }

  const { count } = await prisma.order.updateMany({
    where: {
      id: order.id,
      status: order.status,
      awbNumber: order.awbNumber,
      cancelRequestedAt: null,
    },
    data: {
      awbNumber: next.awb,
      replacedAwbNumbers: [
        ...replaced.filter((awb) => awb !== next.awb),
        order.awbNumber,
      ],
      ...(next.assignedAt && { awbGeneratedAt: next.assignedAt }),
      courierName: next.courierName || null,
      courierId: null,
      trackingUrl: buildShiprocketTrackingUrl(next.awb),
      // Both belong to the old courier.
      trackingStatus: null,
      pickupScheduledDate: null,
      ...(revive && { status: "READY_TO_SHIP" }),
    },
  });
  if (count !== 1) return false;

  logger.info(
    { orderId: order.id, oldAwb: order.awbNumber, awb: next.awb },
    "[Shiprocket Service] Courier changed, order now follows the new AWB"
  );
  return true;
}

/**
 * The order a webhook with an unknown AWB belongs to, after moving it to that AWB. Shiprocket's order
 * id must be the one we stored, and the channel order id, when sent, must be our own order id (with or
 * without a numeric suffix). A return pickup is a different shipment and never matches.
 */
async function findOrderOfNewAwb(p: {
  awb: string;
  rawStatus: string;
  courierName?: string;
  srOrderId?: string | number;
  channelOrderId?: string | number;
  isReturn?: string | number;
  assignedDate?: string;
}) {
  if (!p.srOrderId || Number(p.isReturn) === 1) return null;

  const order = await prisma.order.findFirst({
    where: { shiprocketOrderId: String(p.srOrderId) },
  });
  if (!order) return null;

  const channelId = String(p.channelOrderId ?? "").trim();
  if (channelId && channelId !== order.id && !channelId.startsWith(`${order.id}_`)) {
    logger.warn(
      { orderId: order.id, awb: p.awb },
      "[Shiprocket Webhook] Order ids disagree, ignoring"
    );
    return null;
  }

  await adoptNewAwb(order, {
    awb: p.awb,
    courierName: p.courierName ?? "",
    rawStatus: p.rawStatus,
    assignedAt: parseShiprocketWebhookTimestamp(p.assignedDate),
  });
  // Read again: a parallel event may have stored the same AWB first.
  return prisma.order.findFirst({ where: { awbNumber: p.awb } });
}

export type ShiprocketWebhookResult =
  | { orderId: string; statusFlipped: boolean }
  | { orderId: null; reason: "no_awb" | "no_order" };

export async function processShiprocketStatusUpdate(
  payload: unknown
): Promise<ShiprocketWebhookResult> {
  // Payload is `unknown` - Shiprocket's shape is loose, narrow defensively.
  const p = payload as {
    awb?: string | number;
    current_status?: string;
    current_status_id?: number;
    current_timestamp?: string;
    courier_name?: string;
    order_id?: string | number;
    sr_order_id?: string | number;
    is_return?: string | number;
    awb_assigned_date?: string;
  };

  // AWB can arrive as string or number - normalise to string for lookup.
  const awb =
    typeof p.awb === "number" ? String(p.awb) : p.awb?.toString().trim();

  if (!awb) {
    logger.warn(
      { payload: p },
      "[Shiprocket Webhook] Missing AWB in payload, cannot look up order"
    );
    return { orderId: null, reason: "no_awb" };
  }

  const rawStatus = (p.current_status ?? "").trim();
  const normalized = normaliseWord(rawStatus);
  const mappedStatus: OrderStatus | undefined =
    SHIPROCKET_STATUS_MAP[normalized];
  const eventTimestamp =
    parseShiprocketWebhookTimestamp(p.current_timestamp) ?? new Date();

  let order = await prisma.order.findFirst({
    where: { awbNumber: awb },
  });

  if (!order) {
    const replaced = await prisma.order.findFirst({
      where: { replacedAwbNumbers: { has: awb } },
    });
    if (replaced) {
      logger.info(
        { orderId: replaced.id, awb, rawStatus },
        "[Shiprocket Webhook] Scan of a replaced AWB, nothing changed"
      );
      return { orderId: replaced.id, statusFlipped: false };
    }
    order = await findOrderOfNewAwb({
      awb,
      rawStatus,
      courierName: p.courier_name,
      srOrderId: p.sr_order_id,
      channelOrderId: p.order_id,
      isReturn: p.is_return,
      assignedDate: p.awb_assigned_date,
    });
  }

  if (!order) {
    logger.warn(
      { awb, rawStatus, normalized, courierName: p.courier_name },
      "[Shiprocket Webhook] No Order found for AWB, orphan webhook, needs admin follow-up"
    );
    return { orderId: null, reason: "no_order" };
  }

  // Step 1: always update raw tracking fields. This runs on EVERY webhook,
  // regardless of whether we can map the status or flip Order.status.
  // Admin sees the raw text in the admin panel; user sees only Order.status.
  // Every write below also names the AWB: the courier may have been changed since the order was read.
  const stored = await prisma.order.updateMany({
    where: { id: order.id, awbNumber: awb },
    data: {
      // A late scan does not wipe what the courier already did to the parcel.
      trackingStatus: keepsStoredOutcome(order, rawStatus)
        ? order.trackingStatus
        : rawStatus,
      trackingUpdatedAt: eventTimestamp,
      ...(p.courier_name && { courierName: p.courier_name }),
    },
  });
  if (stored.count === 0) {
    return { orderId: order.id, statusFlipped: false };
  }

  // Step 2: attempt Order.status transition if we have a mapping.
  let statusFlipped = false;

  if (mappedStatus) {
    const allowedSources = WEBHOOK_ALLOWED_TRANSITIONS[mappedStatus] ?? [];

    if (allowedSources.length === 0) {
      logger.warn(
        { awb, mappedStatus, currentStatus: order.status },
        "[Shiprocket Webhook] No allowed transitions defined for target status"
      );
    } else {
      const flipData: {
        status: OrderStatus;
        shippedAt?: Date;
        deliveredAt?: Date;
      } = { status: mappedStatus };

      // Set shippedAt on first transition into SHIPPED, not on repeats.
      if (mappedStatus === "SHIPPED" && !order.shippedAt) {
        flipData.shippedAt = eventTimestamp;
      }
      // Same for deliveredAt.
      if (mappedStatus === "DELIVERED" && !order.deliveredAt) {
        flipData.deliveredAt = eventTimestamp;
      }

      const result = await prisma.order.updateMany({
        where: { id: order.id, awbNumber: awb, status: { in: allowedSources } },
        data: flipData,
      });

      statusFlipped = result.count > 0;

      if (statusFlipped) {
        logger.info(
          {
            orderId: order.id,
            awb,
            fromStatus: order.status,
            toStatus: mappedStatus,
            rawStatus,
          },
          "[Shiprocket Webhook] Order.status flipped"
        );

        // Delivered is the only customer email from this webhook. There is
        // deliberately no "shipped" email: the AWB email (Phase B) already
        // carries the tracking link, so a second one at first scan would be
        // redundant. Fire-and-forget: email failure must never fail the webhook.
        if (mappedStatus === "DELIVERED") {
          notifyOrderDelivered(order.id).catch((err) => {
            logger.error(
              { orderId: order.id, err },
              "[Shiprocket Webhook] notifyOrderDelivered failed (swallowed)"
            );
          });
        }
        if (mappedStatus === "SHIPROCKET_FAILED") {
          // TODO: notifyAdmin - internal alert for manual recovery
          // Not part of Layer 3 scope. Wire when admin-notification path is designed.
        }
      } else {
        logger.info(
          {
            orderId: order.id,
            awb,
            currentStatus: order.status,
            attemptedTarget: mappedStatus,
          },
          "[Shiprocket Webhook] Status transition not applied, current status not in allowed sources (terminal or already progressed)"
        );
      }
    }
  } else {
    logger.debug(
      { awb, rawStatus, normalized },
      "[Shiprocket Webhook] Raw status has no mapping, trackingStatus updated, Order.status unchanged"
    );
  }

  return { orderId: order.id, statusFlipped };
}

// ============================================================
// LABEL (Section 7 - endpoint 5 of 8)
// ============================================================
//
// Fetches a fresh label PDF URL from Shiprocket. Per DECISIONS, we never
// cache the URL on our side - Shiprocket may rotate its storage backing
// and a stored URL can silently become a dead link. Every admin click
// hits Shiprocket.
//
// The Order.labelGeneratedAt timestamp is an audit signal ("we ever
// successfully generated a label at least once") - it's set only on the
// first successful fetch, so reprints don't overwrite the signal.
//
// Preconditions (all throw 409 ConflictError):
//   - Order.status ∈ {READY_TO_SHIP, SHIPPED, DELIVERED}
//     - earlier states have no Shiprocket shipment yet
//     - SHIPROCKET_FAILED means Phase A failed, no shipment to label
//   - Order.shiprocketShipmentId is set
//   - Order.awbNumber is set (Shiprocket refuses to generate a label
//     without an AWB - its soft-fail path)

const LABEL_VALID_STATUSES: OrderStatus[] = [
  "READY_TO_SHIP",
  "SHIPPED",
  "DELIVERED",
];

export async function getLabelForOrder(orderId: string): Promise<{
  labelUrl: string;
  message: string;
}> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      status: true,
      shiprocketShipmentId: true,
      awbNumber: true,
      labelGeneratedAt: true,
    },
  });

  if (!order) {
    throw new NotFoundError(`Order ${orderId} not found`);
  }

  if (!LABEL_VALID_STATUSES.includes(order.status)) {
    throw new ConflictError(
      `Order ${orderId} is ${order.status}, label can only be generated for ` +
        `orders in ${LABEL_VALID_STATUSES.join(", ")}`
    );
  }

  if (!order.shiprocketShipmentId) {
    throw new ConflictError(
      `Order ${orderId} has no shiprocketShipmentId, Phase A never completed`
    );
  }

  if (!order.awbNumber) {
    throw new ConflictError(
      `Order ${orderId} has no AWB, Phase B (dimensions/AWB assignment) has not run yet`
    );
  }

  logger.info(
    {
      orderId,
      shiprocketShipmentId: order.shiprocketShipmentId,
      firstFetch: order.labelGeneratedAt === null,
    },
    "[Shiprocket Service] Generating label"
  );

  // Raw client throws AppError on Shiprocket-side failures (missing AWB
  // soft-fail, HTTP errors, etc.). Let those propagate - the global error
  // handler maps them.
  const result = await shiprocketGenerateLabel({
    shipmentIds: [order.shiprocketShipmentId],
  });

  // Set labelGeneratedAt only on the FIRST successful fetch. The
  // updateMany guard ensures reprints leave the audit signal intact.
  await prisma.order.updateMany({
    where: { id: orderId, labelGeneratedAt: null },
    data: { labelGeneratedAt: new Date() },
  });

  return {
    labelUrl: result.labelUrl,
    message: result.message,
  };
}

// ============================================================
// REFRESH TRACKING (Section 7 - endpoint 6 of 8)
// ============================================================
//
// Fallback path when a Shiprocket webhook is missed, delayed, or the admin
// wants a manual re-check. The webhook is the primary tracking mechanism;
// this endpoint exists so admin isn't blocked by a stale webhook.
//
// Behaviour:
//   - Always fetches fresh from Shiprocket via trackByAwb.
//   - Always updates trackingUpdatedAt (so admin sees "we checked").
//   - Only updates trackingStatus / courierName if we're in the "tracked"
//     state (Shiprocket has real data). "Pending" means AWB assigned but
//     courier hasn't scanned yet - normal early state, no fields to fill.
//   - Applies SHIPROCKET_STATUS_MAP to currentStatus (uppercased) and flips
//     Order.status IF the mapped status is a valid forward transition.
//     Never regresses from a further state (e.g. Shiprocket saying
//     IN_TRANSIT while our DB says DELIVERED is noise - ignore).
//   - Writes shippedAt / deliveredAt only if currently null. Webhook is
//     primary and probably wrote them first with the correct timestamp;
//     refresh-tracking is fallback and shouldn't overwrite.
//   - Unmapped Shiprocket statuses log a warning but don't fail - same
//     safe-default policy as the webhook handler and SHIPROCKET_STATUS_MAP.
//
// Preconditions (409):
//   - Order.awbNumber must be set (trackByAwb takes AWB, not order id).
//     Orders before Phase B have no AWB, so refresh isn't meaningful.

// Order statuses from which each mapped status is a valid FORWARD transition.
// If Order.status is not in the allowed set, the flip is skipped (regression
// or already-past).
const TRACKING_FORWARD_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  CREATED: [],
  PAID: [],
  GENERATED: [],
  CONFIRMED: [],
  READY_TO_SHIP: [],
  // Same sources as the webhook, so a return or cancellation whose webhook
  // never arrived is caught when an admin refreshes tracking.
  SHIPROCKET_FAILED: ["READY_TO_SHIP", "SHIPPED"],
  SHIPPED: ["READY_TO_SHIP"], // can only advance to SHIPPED from READY_TO_SHIP
  DELIVERED: ["READY_TO_SHIP", "SHIPPED"], // can advance to DELIVERED from either
  CANCELLED: [],
};

export type RefreshTrackingResult = {
  /** What we got back from Shiprocket. Full payload for admin visibility. */
  shiprocket: TrackByAwbResult;
  /** What actually changed in our DB. Empty if only trackingUpdatedAt moved. */
  updated: {
    orderStatus: OrderStatus | null; // new status if we flipped, else null
    trackingStatus: string | null; // new raw status if we wrote it, else null
    trackingUrl: string | null; // NEW
    courierName: string | null;
    shippedAt: Date | null; // filled only if this call wrote it (was null before)
    deliveredAt: Date | null; // same
  };
};

/** Moves the order to the shipment's current AWB if the courier was changed and no webhook said so. */
async function followShipmentAwb(order: AwbHolder, shipmentId: string): Promise<void> {
  try {
    const live = await shiprocketGetShipmentAwb(shipmentId);
    if (!live) return;
    await adoptNewAwb(order, {
      awb: live.awbCode,
      courierName: live.courierName,
      rawStatus: live.currentStatus,
      fromShipment: true,
    });
  } catch (err) {
    // Tracking by the stored AWB still works without this.
    logger.warn(
      { err, orderId: order.id },
      "[Shiprocket Service] Could not check the shipment for a new AWB"
    );
  }
}

export async function refreshTrackingForOrder(
  orderId: string
): Promise<RefreshTrackingResult> {
  const select = {
    id: true,
    status: true,
    awbNumber: true,
    trackingStatus: true,
    shippedAt: true,
    deliveredAt: true,
    cancelRequestedAt: true,
    shiprocketShipmentId: true,
    awbGeneratedAt: true,
    replacedAwbNumbers: true,
  } as const;
  let order = await prisma.order.findUnique({
    where: { id: orderId },
    select,
  });

  if (!order) {
    throw new NotFoundError(`Order ${orderId} not found`);
  }

  if (!order.awbNumber) {
    throw new ConflictError(
      `Order ${orderId} has no AWB, refresh tracking is only valid after Phase B has run`
    );
  }

  if (order.shiprocketShipmentId) {
    await followShipmentAwb(order, order.shiprocketShipmentId);
    // Read again whatever it answered: a webhook may have changed the order during the call.
    order = await prisma.order.findUnique({ where: { id: orderId }, select });
    if (!order?.awbNumber) {
      throw new ConflictError(`Order ${orderId} changed, reload the page`);
    }
  }
  const awbNumber = order.awbNumber!;

  logger.info(
    { orderId, awbNumber },
    "[Shiprocket Service] Refresh tracking: calling trackByAwb"
  );

  const shiprocket = await shiprocketTrackByAwb({ awbCode: awbNumber });

  const now = new Date();
  const updated: RefreshTrackingResult["updated"] = {
    orderStatus: null,
    trackingStatus: null,
    trackingUrl: null,
    courierName: null,
    shippedAt: null,
    deliveredAt: null,
  };

  // Pending state: AWB assigned, no scans yet. Update trackingUpdatedAt only.
  if (shiprocket.state === "pending") {
    await prisma.order.updateMany({
      where: { id: orderId, awbNumber },
      data: { trackingUpdatedAt: now },
    });

    logger.info(
      { orderId, awbNumber: order.awbNumber },
      "[Shiprocket Service] Refresh tracking: pending state, only trackingUpdatedAt updated"
    );

    return { shiprocket, updated };
  }

  // Tracked state: real data. Figure out what to write.
  const rawStatus = shiprocket.currentStatus;
  const mappedStatus = SHIPROCKET_STATUS_MAP[normaliseWord(rawStatus)] ?? null;

  if (rawStatus && mappedStatus === null) {
    logger.warn(
      { orderId, awbNumber: order.awbNumber, rawStatus },
      "[Shiprocket Service] Refresh tracking: Shiprocket status not in map, Order.status left unchanged"
    );
  }

  // Same rule as the webhook: an older scan leaves the courier outcome in place.
  const storedStatus = keepsStoredOutcome(order, rawStatus)
    ? order.trackingStatus
    : rawStatus || null;

  // Determine whether the mapped status is a valid forward transition.
  const canFlipStatus =
    mappedStatus !== null &&
    TRACKING_FORWARD_TRANSITIONS[mappedStatus].includes(order.status);

  await prisma.$transaction(async (tx) => {
    // Always: raw tracking fields + trackingUpdatedAt.
    const stored = await tx.order.updateMany({
      where: { id: orderId, awbNumber },
      data: {
        trackingStatus: storedStatus,
        courierName: shiprocket.courierName || null,
        trackingUrl: shiprocket.trackUrl || null,
        trackingUpdatedAt: now,
      },
    });
    // The courier was changed while Shiprocket was answering: this reply is about the old AWB.
    if (stored.count === 0) {
      throw new ConflictError(`Order ${orderId} changed, reload the page`);
    }
    updated.trackingStatus = storedStatus;
    updated.courierName = shiprocket.courierName || null;
    updated.trackingUrl = shiprocket.trackUrl || null;

    // Conditional: status flip. updateMany guarded against regression.
    if (canFlipStatus && mappedStatus !== null) {
      const flip = await tx.order.updateMany({
        where: {
          id: orderId,
          awbNumber,
          status: { in: TRACKING_FORWARD_TRANSITIONS[mappedStatus] },
        },
        data: { status: mappedStatus },
      });
      if (flip.count > 0) {
        updated.orderStatus = mappedStatus;
      }
    }

    // Conditional: shippedAt (only if currently null AND Shiprocket has it).
    // A booking cancelled before it left has a planned pickup date but was never shipped.
    const neverLeft =
      courierOutcome(rawStatus) === "CANCELLED" &&
      (order.status === "READY_TO_SHIP" || order.status === "SHIPROCKET_FAILED");
    if (order.shippedAt === null && shiprocket.pickupDate !== null && !neverLeft) {
      const flip = await tx.order.updateMany({
        where: { id: orderId, awbNumber, shippedAt: null },
        data: { shippedAt: shiprocket.pickupDate },
      });
      if (flip.count > 0) {
        updated.shippedAt = shiprocket.pickupDate;
      }
    }

    // Conditional: deliveredAt (same first-write-wins pattern).
    if (order.deliveredAt === null && shiprocket.deliveredDate !== null) {
      const flip = await tx.order.updateMany({
        where: { id: orderId, awbNumber, deliveredAt: null },
        data: { deliveredAt: shiprocket.deliveredDate },
      });
      if (flip.count > 0) {
        updated.deliveredAt = shiprocket.deliveredDate;
      }
    }
  });

  logger.info(
    {
      orderId,
      awbNumber: order.awbNumber,
      rawStatus,
      mappedStatus,
      flippedTo: updated.orderStatus,
      wroteShippedAt: updated.shippedAt !== null,
      wroteDeliveredAt: updated.deliveredAt !== null,
    },
    "[Shiprocket Service] Refresh tracking: complete"
  );

  return { shiprocket, updated };
}
