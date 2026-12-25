import type { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler.js";
import { ForbiddenError, ValidationError } from "../utils/errors.js";
import { sendSuccess } from "../utils/response.js";
import {
  listUserOrders,
  getUserOrder,
  getTrackingForUser,
  listAdminOrders,
  getAdminOrderDetail,
  setOrderSentToPrinter,
} from "../services/order.service.js";
import { listUserFreePreviews } from "../services/freePreviewList.service.js";
import { listAdminOrdersQuerySchema } from "../validators/order.schema.js";
import { pushDimensionsAssignAwbAndSchedulePickup, retryPhaseAForFailedOrder, getLabelForOrder, refreshTrackingForOrder} from "../services/shiprocket.service.js";
import { listOrdersNeedingAttention } from "../services/orderAttention.service.js";
import {
  retryPdfForOrder,
  rerunPaidStepsForOrder,
} from "../services/orderRetry.service.js";
import { cancelPaidOrder } from "../services/orderCancel.service.js";
import { closeFailedRefund, recordManualRefund, refundOrder } from "../services/refund.service.js";
import { listRefundAttention } from "../services/refundAttention.service.js";
import { listPaidPreviewAttention } from "../services/paidPreview.service.js";
import { buildBillOfSupplyPdf } from "../services/billOfSupply.service.js";
import {
  loadStoredBillOfSupply,
  orderHasBillingBill,
} from "../services/billing/billOfSupplyDocument.service.js";
import { buildAttachmentContentDisposition } from "../utils/pdfFilename.js";
import { z } from "zod";
import { maskEmail } from "../middlewares/staffActivityLog.js";
import { changeOrderNotificationEmail } from "../services/orderNotificationEmail.service.js";
import {
  editOrderAddress,
  syncOrderAddress,
  markOrderAddressSynced,
} from "../services/orderAddress.service.js";

export const listUserOrdersHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const userId = req.user!.id;

    const orders = await listUserOrders(userId);

    sendSuccess(res, 200, orders);
  }
);

export const listUserFreePreviewsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    sendSuccess(res, 200, await listUserFreePreviews(req.user!.id));
  }
);

export const getUserOrderHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const { id } = req.params;
    if (!id || typeof id !== "string") {
      throw new ValidationError("Order ID is required");
    }

    const userId = req.user!.id;

    const order = await getUserOrder(id, userId);

    sendSuccess(res, 200, order);
  }
);


// GET /api/user/orders/:orderId/tracking
// Auth: requireLoggedIn (applied at router mount in app.ts)
// Returns customer-facing shipment status. Raw Shiprocket text stays admin-only.

const trackingParamsSchema = z.object({
  orderId: z.string().uuid("Invalid order ID format"),
});

export const getUserOrderTrackingHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const parseResult = trackingParamsSchema.safeParse(req.params);
    if (!parseResult.success) {
      throw new ValidationError(
        parseResult.error.issues[0]?.message ?? "Invalid order ID"
      );
    }

    const userId = req.user!.id;
    const tracking = await getTrackingForUser(parseResult.data.orderId, userId);

    sendSuccess(res, 200, tracking);
  }


);

// GET /api/admin/orders
// Auth: requireStaff (router mount in app.ts; sub-admin ok)
// Paginated, searchable, filterable list of every order in the system.

export const listAdminOrdersHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const parseResult = listAdminOrdersQuerySchema.safeParse(req.query);
    if (!parseResult.success) {
      throw new ValidationError(
        parseResult.error.issues[0]?.message ?? "Invalid query parameters"
      );
    }

    const result = await listAdminOrders(parseResult.data);

    sendSuccess(res, 200, result);
  }
);


// GET /api/admin/orders/:orderId
// Auth: requireStaff (router mount in app.ts; sub-admin ok)
// Full order detail - customer, payment, shipping, shipment, webhook history.

const adminOrderDetailParamsSchema = z.object({
  orderId: z.string().uuid("Invalid order ID format"),
});

export const getAdminOrderDetailHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const parseResult = adminOrderDetailParamsSchema.safeParse(req.params);
    if (!parseResult.success) {
      throw new ValidationError(
        parseResult.error.issues[0]?.message ?? "Invalid order ID"
      );
    }

    const detail = await getAdminOrderDetail(
      parseResult.data.orderId,
      (req.user as { role?: string } | undefined)?.role === "SUB_ADMIN"
    );

    sendSuccess(res, 200, detail);
  }
);


// POST /api/admin/orders/:orderId/confirm-dimensions
// Auth: requireStaff (router mount in app.ts; sub-admin ok)
// Body: { length, breadth, height, weight } - validated via validateBody
//       middleware in the route file.
//
// This triggers Phase B of the Shiprocket flow inline (~3–5s):
//   updateOrder (push real dims) → assignAwb → generatePickup.
//
// Preconditions the service enforces (all throw ConflictError → 409):
//   - Order.status === "READY_TO_SHIP"
//   - Order.shiprocketOrderId AND shiprocketShipmentId set (Phase A ran)
//   - Order.awbNumber is null (Phase B has NOT already run)
//
// On success returns AWB, courier name, and pickup schedule so the admin
// panel can immediately show what happened.

const confirmDimensionsParamsSchema = z.object({
  orderId: z.string().uuid("Invalid order ID format"),
});

export const confirmDimensionsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const paramsResult = confirmDimensionsParamsSchema.safeParse(req.params);
    if (!paramsResult.success) {
      throw new ValidationError(
        paramsResult.error.issues[0]?.message ?? "Invalid order ID"
      );
    }

    // Body already validated by validateBody(confirmDimensionsBodySchema)
    // middleware - we can trust its shape here.
    const { length, breadth, height, weight } = req.body as {
      length: number;
      breadth: number;
      height: number;
      weight: number;
    };

    const result = await pushDimensionsAssignAwbAndSchedulePickup(
      paramsResult.data.orderId,
      { length, breadth, height, weight }
    );

    sendSuccess(res, 200, result, "Dimensions confirmed; AWB assigned and pickup scheduled");
  }
);


// POST /api/admin/orders/:orderId/retry-shiprocket
// Auth: requireStaff (router mount in app.ts; sub-admin ok)
//
// Retries Phase A for an order stuck at SHIPROCKET_FAILED. Handles both
// clean-retry (no Shiprocket IDs) and recovery (Shiprocket IDs present but
// DB stuck) paths - see retryPhaseAForFailedOrder for details.
//
// Response `recovered: true` means we skipped the Shiprocket call because
// the order already existed on their side - useful for admin logs.

const retryShiprocketParamsSchema = z.object({
  orderId: z.string().uuid("Invalid order ID format"),
});

export const retryShiprocketHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const parseResult = retryShiprocketParamsSchema.safeParse(req.params);
    if (!parseResult.success) {
      throw new ValidationError(
        parseResult.error.issues[0]?.message ?? "Invalid order ID"
      );
    }

    const result = await retryPhaseAForFailedOrder(parseResult.data.orderId);

    sendSuccess(
      res,
      200,
      result,
      result.recovered
        ? "Order recovered, Shiprocket already had this shipment, DB reconciled"
        : "Shiprocket retry succeeded, order is ready to ship"
    );
  }
);


// GET /api/admin/orders/attention
// Auth: requireStaff (router mount in app.ts; sub-admin ok)

export const listOrdersNeedingAttentionHandler = asyncHandler(
  async (_req: Request, res: Response) => {
    const [categories, refundCategories, paidPreviews] = await Promise.all([
      listOrdersNeedingAttention(),
      listRefundAttention(),
      // Kept apart from the categories: these rows have no order to link to.
      listPaidPreviewAttention(),
    ]);
    sendSuccess(res, 200, { categories, refundCategories, paidPreviews });
  }
);

// POST /api/admin/orders/:orderId/retry-pdf
// POST /api/admin/orders/:orderId/rerun-paid-steps
// Auth: requireStaff (router mount in app.ts; sub-admin ok)

export const retryPdfHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const parseResult = retryShiprocketParamsSchema.safeParse(req.params);
    if (!parseResult.success) {
      throw new ValidationError(
        parseResult.error.issues[0]?.message ?? "Invalid order ID"
      );
    }

    const result = await retryPdfForOrder(parseResult.data.orderId);

    sendSuccess(res, 200, result, "The print file is being built again");
  }
);

export const rerunPaidStepsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const parseResult = retryShiprocketParamsSchema.safeParse(req.params);
    if (!parseResult.success) {
      throw new ValidationError(
        parseResult.error.issues[0]?.message ?? "Invalid order ID"
      );
    }

    const result = await rerunPaidStepsForOrder(parseResult.data.orderId);

    sendSuccess(res, 200, result, "The book has been started again");
  }
);

// POST /api/admin/orders/:orderId/cancel
// POST /api/admin/orders/:orderId/refund
// Auth: Master admin only (both stay out of the sub-admin route list)

export const cancelOrderHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const parseResult = retryShiprocketParamsSchema.safeParse(req.params);
    if (!parseResult.success) {
      throw new ValidationError(
        parseResult.error.issues[0]?.message ?? "Invalid order ID"
      );
    }

    const result = await cancelPaidOrder(parseResult.data.orderId, req.body, req.user!.id);

    sendSuccess(res, 200, result, "The order is cancelled");
  }
);

export const refundOrderHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const parseResult = retryShiprocketParamsSchema.safeParse(req.params);
    if (!parseResult.success) {
      throw new ValidationError(
        parseResult.error.issues[0]?.message ?? "Invalid order ID"
      );
    }

    const result = await refundOrder(parseResult.data.orderId, req.body, req.user!.id);

    sendSuccess(res, 200, result, "The refund is recorded");
  }
);

// POST /api/admin/orders/:orderId/manual-refund (Master admin only)
export const manualRefundHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const parseResult = retryShiprocketParamsSchema.safeParse(req.params);
    if (!parseResult.success) {
      throw new ValidationError(
        parseResult.error.issues[0]?.message ?? "Invalid order ID"
      );
    }

    const result = await recordManualRefund(parseResult.data.orderId, req.body, req.user!.id);

    sendSuccess(res, 200, result, "The refund is recorded");
  }
);

// POST /api/admin/orders/:orderId/refunds/:refundId/close (Master admin only)
const closeRefundParamsSchema = z.object({
  orderId: z.string().uuid("Invalid order ID format"),
  refundId: z.string().uuid("Invalid refund ID format"),
});

export const closeRefundHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const parseResult = closeRefundParamsSchema.safeParse(req.params);
    if (!parseResult.success) {
      throw new ValidationError(
        parseResult.error.issues[0]?.message ?? "Invalid refund ID"
      );
    }

    const { orderId, refundId } = parseResult.data;
    const result = await closeFailedRefund(orderId, refundId, req.body.reason, req.user!.id);

    sendSuccess(res, 200, result, "The failed refund is closed");
  }
);

// GET /api/admin/orders/:orderId/label
// Auth: requireStaff (router mount in app.ts; sub-admin ok)
//
// Returns a FRESH label PDF URL from Shiprocket every call - never cached
// on our side per DECISIONS. Admin frontend either opens the URL in a new
// tab or triggers download.
//
// Preconditions enforced in the service (all 409):
//   status ∈ {READY_TO_SHIP, SHIPPED, DELIVERED}, shiprocketShipmentId
//   set, awbNumber set.

const labelParamsSchema = z.object({
  orderId: z.string().uuid("Invalid order ID format"),
});

export const getOrderLabelHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const parseResult = labelParamsSchema.safeParse(req.params);
    if (!parseResult.success) {
      throw new ValidationError(
        parseResult.error.issues[0]?.message ?? "Invalid order ID"
      );
    }

    const result = await getLabelForOrder(parseResult.data.orderId);

    sendSuccess(res, 200, result);
  }
);

// GET /api/admin/orders/:orderId/bill-of-supply
// Auth: requireStaff (router mount in app.ts; sub-admin ok, but 403 for a bill in the new numbering)
//
// Streams the order's Bill of Supply PDF as a download. A bill in the new
// numbering is the frozen file stored when it was issued; an older bill is
// built in memory on every call and never stored - not in the DB, not in R2.
//
// 409 when the order has no bill number (non-INR, or paid before billing).

export const getBillOfSupplyHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const parseResult = labelParamsSchema.safeParse(req.params);
    if (!parseResult.success) {
      throw new ValidationError(
        parseResult.error.issues[0]?.message ?? "Invalid order ID"
      );
    }

    // Billing documents are for the Master admin only: a sub-admin keeps the old bills and gets nothing of the new.
    if (
      (req.user as { role?: string } | undefined)?.role === "SUB_ADMIN" &&
      (await orderHasBillingBill(parseResult.data.orderId))
    ) {
      throw new ForbiddenError("Forbidden: Admin privileges required.");
    }

    const { bytes, fileName } =
      (await loadStoredBillOfSupply(parseResult.data.orderId)) ??
      (await buildBillOfSupplyPdf(parseResult.data.orderId));

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", buildAttachmentContentDisposition(fileName));
    // Customer name and address - never let a shared cache keep a copy.
    res.setHeader("Cache-Control", "no-store");
    res.status(200).send(Buffer.from(bytes));
  }
);

// PATCH /api/admin/orders/:orderId/sent-to-printer
// Auth: requireStaff (router mount in app.ts; sub-admin ok). Body { sent } is
// validated by validateBody in the route.
const setSentToPrinterParamsSchema = z.object({
  orderId: z.string().uuid("Invalid order ID format"),
});

export const setSentToPrinterHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const parseResult = setSentToPrinterParamsSchema.safeParse(req.params);
    if (!parseResult.success) {
      throw new ValidationError(
        parseResult.error.issues[0]?.message ?? "Invalid order ID"
      );
    }

    const result = await setOrderSentToPrinter(
      parseResult.data.orderId,
      req.body.sent,
      req.user!.id
    );

    sendSuccess(res, 200, result);
  }
);

// PATCH /api/admin/orders/:orderId/shipping-address
// Auth: requireStaff (router mount in app.ts; sub-admin ok)
//
// Changes the delivery address of an order (until its AWB exists), keeps the old
// value in the history, and pushes the new one to Shiprocket. Answers 200 with
// the sync state: a failed push does not undo the change, it is shown to the
// admin, who can retry it.

const orderAddressParamsSchema = z.object({
  orderId: z.string().uuid("Invalid order ID format"),
});

function parseAddressOrderId(params: unknown): string {
  const parseResult = orderAddressParamsSchema.safeParse(params);
  if (!parseResult.success) {
    throw new ValidationError(
      parseResult.error.issues[0]?.message ?? "Invalid order ID"
    );
  }
  return parseResult.data.orderId;
}

export const editOrderAddressHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const result = await editOrderAddress(
      parseAddressOrderId(req.params),
      req.body,
      { id: req.user!.id, email: req.user!.email }
    );

    sendSuccess(res, 200, result);
  }
);

// POST /api/admin/orders/:orderId/shipping-address/retry-sync
// Auth: requireStaff (router mount in app.ts; sub-admin ok)
export const retryAddressSyncHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const result = await syncOrderAddress(parseAddressOrderId(req.params), {
      id: req.user!.id,
      email: req.user!.email,
    });

    sendSuccess(res, 200, result);
  }
);

// POST /api/admin/orders/:orderId/shipping-address/mark-synced
// Auth: requireStaff (router mount in app.ts); Master only, see subAdminRoutes.ts
// For a Master admin who has checked the address in Shiprocket's own panel.
export const markAddressSyncedHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const result = await markOrderAddressSynced(
      parseAddressOrderId(req.params),
      { note: req.body.note, upToSeq: req.body.upToSeq },
      { id: req.user!.id, email: req.user!.email }
    );

    sendSuccess(res, 200, result);
  }
);

// POST /api/admin/orders/:orderId/refresh-tracking
// Auth: requireStaff (router mount in app.ts; sub-admin ok)
//
// Manual tracking refresh - hits Shiprocket's track-by-AWB endpoint and
// reconciles the fresh data into our DB (first-write-wins on lifecycle
// timestamps, forward-only on status transitions).
//
// Response includes the raw Shiprocket payload AND a summary of what
// actually changed in our DB, so admin can see both.

const refreshTrackingParamsSchema = z.object({
  orderId: z.string().uuid("Invalid order ID format"),
});

export const refreshTrackingHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const parseResult = refreshTrackingParamsSchema.safeParse(req.params);
    if (!parseResult.success) {
      throw new ValidationError(
        parseResult.error.issues[0]?.message ?? "Invalid order ID"
      );
    }

    const result = await refreshTrackingForOrder(parseResult.data.orderId);

    sendSuccess(res, 200, result);
  }
);
// PATCH /api/admin/orders/:orderId/notification-email
// Auth: requireStaff (router mount in app.ts; sub-admin ok, like the address change)
// Changes where the order's emails go, on the order and its session together. Refused for a cancelled order.
export const changeNotificationEmailHandler = asyncHandler(
  async (req: Request, res: Response) => {
    // The staff log keeps the old and new address masked, never in full.
    const result = await changeOrderNotificationEmail(
      parseAddressOrderId(req.params),
      req.body,
      (previous) => {
        res.locals.staffLogTargets = {
          oldEmailMasked: previous ? maskEmail(previous) : "",
          newEmailMasked: maskEmail(String(req.body.email)),
        };
      }
    );

    sendSuccess(res, 200, result);
  }
);
