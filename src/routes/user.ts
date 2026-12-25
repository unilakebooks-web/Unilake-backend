import { Router } from "express";
import { validateBody } from "../middlewares/validateBody.js";
import {
  createAddressSchema,
  updateAddressSchema,
} from "../validators/savedAddress.schema.js";
import {
  listAddressesHandler,
  createAddressHandler,
  updateAddressHandler,
  deleteAddressHandler,
  setDefaultAddressHandler,
} from "../controllers/savedAddress.controller.js";
import {
  listUserOrdersHandler,
  listUserFreePreviewsHandler,
  getUserOrderHandler,
  getUserOrderTrackingHandler,
} from "../controllers/order.controller.js";

import {
  sendToPrintHandler,
  createPhotoChangeUploadUrlHandler,
  changePhotoHandler,
} from "../controllers/session.controller.js";
import {
  photoUploadUrlSchema,
  photoConfirmSchema,
} from "../validators/session.schema.js";
import {
  getMarketingConsentHandler,
  setMarketingConsentHandler,
} from "../controllers/emailPreferences.controller.js";
import { marketingConsentSchema } from "../validators/marketingConsent.schema.js";
import {
  cancelOwnErasureHandler,
  exportOwnDataHandler,
  getOwnErasureHandler,
  requestOwnErasureHandler,
} from "../controllers/dataRequest.controller.js";
import { requestErasureSchema } from "../validators/dataRequest.schema.js";

import {
  getPaidPreviewInvoiceHandler,
  listUserPaidPreviewsHandler,
} from "../controllers/paidPreview.controller.js";
import {
  downloadMyBillingDocumentHandler,
  listMyBillingDocumentsHandler,
} from "../controllers/billingDocument.controller.js";

const router = Router();

// Marketing consent - the unticked "send me offers and news" box at checkout.
router.get("/marketing-consent", getMarketingConsentHandler);
router.put("/marketing-consent", validateBody(marketingConsentSchema), setMarketingConsentHandler);

// Saved addresses
router.get("/addresses", listAddressesHandler);
router.post("/addresses", validateBody(createAddressSchema), createAddressHandler);
router.patch("/addresses/:id", validateBody(updateAddressSchema), updateAddressHandler);
router.delete("/addresses/:id", deleteAddressHandler);
router.post("/addresses/:id/set-default", setDefaultAddressHandler);

// Orders - customer-facing view of their own orders
router.get("/orders", listUserOrdersHandler);
router.get("/orders/:id", getUserOrderHandler);
// The customer's free previews that have no order yet, so they can be turned into a paid preview or a book.
router.get("/free-previews", listUserFreePreviewsHandler);

// Section 6 - user tracking. Separate path (three segments) so no conflict
// with /orders/:id. Response shape lives in order.service.ts::UserOrderTracking.
router.get("/orders/:orderId/tracking", getUserOrderTrackingHandler);

router.get("/paid-previews", listUserPaidPreviewsHandler);
// The invoice of a preview fee whose book was not bought (owner or admin).
router.get("/paid-previews/:paidPreviewId/invoice", getPaidPreviewInvoiceHandler);

// The customer's tax documents (Receipt Voucher, Bill of Supply, Tax Invoice, and Refund Voucher or Credit Note once issued).
router.get("/billing-documents", listMyBillingDocumentsHandler);
router.get("/billing-documents/:id/download", downloadMyBillingDocumentHandler);

// Send-to-print - customer commits variant selections, session locks,
// PDF compilation kicks off. Idempotent: safe to re-hit.
router.post("/sessions/:sessionId/send-to-print", sendToPrintHandler);

// A paid book's photo may be replaced a few times until the book is sent to print.
router.post("/sessions/:sessionId/photo-change/upload-url", validateBody(photoUploadUrlSchema), createPhotoChangeUploadUrlHandler);
router.post("/sessions/:sessionId/photo-change", validateBody(photoConfirmSchema), changePhotoHandler);

// Your data - a copy of it, and asking for it to be deleted.
router.get("/data-export", exportOwnDataHandler);
router.get("/data-erasure", getOwnErasureHandler);
router.post("/data-erasure", validateBody(requestErasureSchema), requestOwnErasureHandler);
router.delete("/data-erasure", cancelOwnErasureHandler);

export default router;