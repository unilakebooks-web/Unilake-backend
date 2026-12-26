// src/routes/admin.ts
import { Router } from "express";
import {
  createComicHandler,
  reorderComicsHandler,
  deleteComicHandler,
  getAdminComicsHandler,
  getAdminComicDetailHandler,
  getComicPricingHandler,
  getLoraUploadUrlHandler,
  updateComicHandler,
  updateComicPricingHandler,
  updateComicStatusHandler,
  getThumbnailUploadUrlsBatchHandler,
  getComicVideoUploadUrlHandler,
  getComicOgImageUploadUrlHandler,
} from "../controllers/comic.controller.js";
import {
  createCountryHandler,
  deleteCountryHandler,
  getAllCountriesHandler,
  getFlagUploadUrlHandler,
  updateCountryHandler,
} from "../controllers/country.controller.js";
import { validateBody } from "../middlewares/validateBody.js";
import {
  createSampleHandler,
  discardSampleHandler,
  downloadSamplePdfHandler,
  listSamplesHandler,
} from "../controllers/sample.controller.js";
import {
  createSampleBodySchema,
  sampleSelectionsBodySchema,
} from "../validators/sample.schema.js";
import {
  createComicSchema,
  reorderComicsSchema,
  getComicVideoUploadUrlSchema,
  getComicOgImageUploadUrlSchema,
  getLoraUploadUrlSchema,
  updateComicPricingSchema,
  updateComicSchema,
  updateComicStatusSchema,
} from "../validators/comic.schema.js";
import {
  createPageSchema,
  getPageArtworkUploadUrlSchema,
  updatePageSchema,
  reorderPagesSchema,
  previewPageStampSchema
} from "../validators/page.schema.js";
import {
  createPageHandler,
  getPageArtworkUploadUrlHandler,
  listComicPagesHandler,
  updatePageHandler,
  deletePageHandler,
  reorderPagesHandler,
  previewPageStampHandler
} from "../controllers/page.controller.js";
import {
  createBubbleSchema,
  updateBubbleSchema,
} from "../validators/bubble.schema.js";
import {
  createBubbleHandler,
  listPageBubblesHandler,
  updateBubbleHandler,
  deleteBubbleHandler,
} from "../controllers/bubble.controller.js";
import {
  getFontUploadUrlHandler,
  createFontHandler,
  listComicFontsHandler,
  updateFontHandler,
  deleteFontHandler,
  getFontFileHandler,
} from "../controllers/font.controller.js";
import {
  getFontUploadUrlSchema,
  createFontSchema,
  updateFontSchema,
} from "../validators/font.schema.js";
import {
  createThemeSchema,
  updateThemeSchema,
} from "../validators/theme.schema.js";
import {
  createThemeHandler,
  deleteThemeHandler,
  updateThemeHandler,
} from "../controllers/theme.controller.js";
import {
  createAnnouncementSchema,
  reorderAnnouncementsSchema,
  updateAnnouncementSchema,
} from "../validators/announcement.schema.js";
import {
  createAnnouncementHandler,
  deleteAnnouncementHandler,
  listAnnouncementsHandler,
  reorderAnnouncementsHandler,
  toggleAnnouncementStatusHandler,
  updateAnnouncementHandler,
} from "../controllers/announcement.controller.js";
import {
  createHeroImageSchema,
  getHeroImageUploadUrlSchema,
  updateHeroImageSchema,
} from "../validators/heroImage.schema.js";
import {
  createHeroImageHandler,
  deleteHeroImageHandler,
  getAllHeroImagesHandler,
  getHeroImageUploadUrlHandler,
  toggleHeroImageStatusHandler,
  updateHeroImageHandler,
} from "../controllers/heroImage.controller.js";
import {
  createCustomerReviewSchema,
  getCustomerReviewUploadUrlSchema,
  reorderCustomerReviewsSchema,
  setCustomerReviewWaitScreenSchema,
} from "../validators/customerReview.schema.js";
import {
  createCustomerReviewHandler,
  deleteCustomerReviewHandler,
  getAllCustomerReviewsHandler,
  getCustomerReviewUploadUrlHandler,
  reorderCustomerReviewsHandler,
  setCustomerReviewWaitScreenHandler,
  toggleCustomerReviewStatusHandler,
} from "../controllers/customerReview.controller.js";
import {
  createTeamMemberSchema,
  getTeamMemberUploadUrlSchema,
  reorderTeamMembersSchema,
  updateTeamMemberSchema,
} from "../validators/teamMember.schema.js";
import {
  createTeamMemberHandler,
  deleteTeamMemberHandler,
  getActiveTeamMembersHandler,
  getAllTeamMembersHandler,
  getTeamMemberUploadUrlHandler,
  reorderTeamMembersHandler,
  toggleTeamMemberStatusHandler,
  updateTeamMemberHandler,
} from "../controllers/teamMember.controller.js";
import {
  deleteFeedbackHandler,
  getAllFeedbacksHandler,
  updateFeedbackStatusHandler,
} from "../controllers/feedback.controller.js";
import { updateFeedbackStatusSchema } from "../validators/feedback.schema.js";
import {
  deleteBookReviewHandler,
  listBookReviewsHandler,
  setBookReviewStatusHandler,
} from "../controllers/bookReview.controller.js";
import { updateBookReviewStatusSchema } from "../validators/bookReview.schema.js";
import {
  deleteContactEnquiryHandler,
  getAllContactEnquiriesHandler,
  updateContactEnquiryStatusHandler,
} from "../controllers/contactEnquiry.controller.js";
import { updateContactEnquiryStatusSchema } from "../validators/contactEnquiry.schema.js";
import {
  getUnreadCountsHandler,
  markContactEnquiriesSeenHandler,
  markOrdersSeenHandler,
} from "../controllers/unread.controller.js";
import {
  getHowItWorksUploadUrlSchema,
  updateHowItWorksSchema,
} from "../validators/howItWorks.schema.js";
import {
  getAdminHowItWorksHandler,
  getHowItWorksUploadUrlHandler,
  updateHowItWorksHandler,
} from "../controllers/howItWorks.controller.js";
import {
  createFaqSchema,
  reorderFaqsSchema,
  updateFaqSchema,
} from "../validators/faq.schema.js";
import {
  createFaqHandler,
  deleteFaqHandler,
  getAllFaqsHandler,
  reorderFaqsHandler,
  toggleFaqStatusHandler,
  updateFaqHandler,
} from "../controllers/faq.controller.js";
import {
  createBlogSchema,
  getBlogUploadUrlSchema,
  updateBlogSchema,
} from "../validators/blog.schema.js";
import {
  createBlogHandler,
  deleteBlogHandler,
  getAdminBlogByIdHandler,
  getAdminBlogsHandler,
  getBlogUploadUrlHandler,
  toggleBlogStatusHandler,
  updateBlogHandler,
} from "../controllers/blog.controller.js";
import { listAdminOrdersHandler, getAdminOrderDetailHandler, confirmDimensionsHandler, retryShiprocketHandler, getOrderLabelHandler, refreshTrackingHandler, getBillOfSupplyHandler, setSentToPrinterHandler, listOrdersNeedingAttentionHandler, retryPdfHandler, rerunPaidStepsHandler, cancelOrderHandler, refundOrderHandler, closeRefundHandler, manualRefundHandler } from "../controllers/order.controller.js";
import { confirmDimensionsBodySchema, setSentToPrinterBodySchema } from "../validators/order.schema.js";
import { cancelOrderBodySchema, refundOrderBodySchema, closeRefundBodySchema, manualRefundBodySchema } from "../validators/order.schema.js";
import { changeNotificationEmailHandler, editOrderAddressHandler, retryAddressSyncHandler, markAddressSyncedHandler } from "../controllers/order.controller.js";
import { changeNotificationEmailBodySchema, editOrderAddressBodySchema, markAddressSyncedBodySchema } from "../validators/order.schema.js";
import {
  getAdminSitePageHandler,
  getAdminSitePagesHandler,
  toggleSitePageStatusHandler,
  upsertSitePageHandler,
} from "../controllers/sitePage.controller.js";
import { upsertSitePageSchema } from "../validators/sitePage.schema.js";
import {
  getAdminPageSeoHandler,
  getPageSeoUploadUrlHandler,
  upsertPageSeoHandler,
} from "../controllers/pageSeo.controller.js";
import {
  getPageSeoUploadUrlSchema,
  upsertPageSeoSchema,
} from "../validators/pageSeo.schema.js";
import {
  getAdminSiteSettingHandler,
  updateSiteSettingHandler,
} from "../controllers/siteSetting.controller.js";
import {
  getReminderSettingsHandler,
  getReminderStatusHandler,
  updateReminderSettingsHandler,
} from "../controllers/reminder.controller.js";
import { updateReminderSettingsSchema } from "../validators/reminder.schema.js";
import {
  getDeletionOverviewHandler,
  releaseDeletionItemHandler,
  retryDeletionItemsHandler,
  runDeletionCanaryHandler,
  setDeletionModeHandler,
  undoGhostHandler,
} from "../controllers/dataDeletion.controller.js";
import {
  deletionItemActionSchema,
  retryDeletionSchema,
  setDeletionModeSchema,
  undoGhostSchema,
} from "../validators/dataDeletion.schema.js";
import {
  cancelBroadcastHandler,
  deleteBroadcastHandler,
  getAudienceCountsHandler,
  getBroadcastHandler,
  listBroadcastsHandler,
  previewBroadcastHandler,
  sendTestBroadcastHandler,
  startBroadcastHandler,
} from "../controllers/broadcast.controller.js";
import { startBroadcastSchema } from "../validators/broadcast.schema.js";
import {
  createBroadcastOrCampaignHandler,
  duplicateBroadcastHandler,
  getBroadcastAudienceHandler,
  getBroadcastStatsHandler,
  getSegmentCountsHandler,
  getSenderSettingsHandler,
  scheduleBroadcastHandler,
  updateBroadcastOrCampaignHandler,
  updateSenderSettingsHandler,
} from "../controllers/campaign.controller.js";
import {
  scheduleBroadcastSchema,
  validateCreateBroadcast,
  validateUpdateBroadcast,
} from "../validators/campaign.schema.js";
import { updateSenderSchema } from "../validators/sender.schema.js";
import { validateBodyReadable } from "../middlewares/validateBodyReadable.js";
import { updateSiteSettingSchema } from "../validators/siteSetting.schema.js";
import {
  getBuyOptionUploadUrlSchema,
  updateBuyOptionSchema,
} from "../validators/buyOption.schema.js";
import {
  getAdminBuyOptionsHandler,
  getBuyOptionUploadUrlHandler,
  updateBuyOptionHandler,
} from "../controllers/buyOption.controller.js";
import {
  createGoogleReviewHandler,
  deleteGoogleReviewHandler,
  getAllGoogleReviewsHandler,
  getGoogleReviewUploadUrlHandler,
  reorderGoogleReviewsHandler,
  setGoogleReviewWaitScreenHandler,
  toggleGoogleReviewStatusHandler,
  updateGoogleReviewHandler,
} from "../controllers/googleReview.controller.js";
import {
  createGoogleReviewSchema,
  getGoogleReviewUploadUrlSchema,
  reorderGoogleReviewsSchema,
  setGoogleReviewWaitScreenSchema,
  updateGoogleReviewSchema,
} from "../validators/googleReview.schema.js";
import {
  createComicFactHandler,
  deleteComicFactHandler,
  listComicFactsHandler,
  toggleComicFactStatusHandler,
  updateComicFactHandler,
} from "../controllers/comicFact.controller.js";
import {
  createComicFactSchema,
  updateComicFactSchema,
} from "../validators/comicFact.schema.js";
import {
  getContentHealthHandler,
  getStatsSummaryHandler,
  getStatsTimeseriesHandler,
} from "../controllers/stats.controller.js";
import { getFunnelStatsHandler } from "../controllers/funnel.controller.js";
import { getFunnelPagesHandler } from "../controllers/funnelPages.controller.js";
import { getReaderStopsHandler } from "../controllers/readerStats.controller.js";
import { listRevenueRecordsHandler } from "../controllers/revenueRecords.controller.js";
import {
  cancelBillingDocumentHandler,
  downloadAdminBillingDocumentHandler,
  issueCreditNoteHandler,
  issueRefundVoucherHandler,
  listAdminBillingDocumentsHandler,
  listOrderBillingDocumentsHandler,
} from "../controllers/billingDocument.controller.js";
import {
  downloadGstPackHandler,
  getGstSummaryHandler,
} from "../controllers/gstReports.controller.js";
import { cancelBillingDocumentSchema, refundDocumentSchema } from "../validators/billingDocument.schema.js";
import {
  listAdminUsersHandler,
  updateUserRoleHandler,
} from "../controllers/user.controller.js";
import { updateUserRoleSchema } from "../validators/user.schema.js";
import { listStaffActivityLogHandler } from "../controllers/staffActivityLog.controller.js";
import {
  exportAdminCustomersHandler,
  listAdminCustomersHandler,
} from "../controllers/customer.controller.js";
import {
  createBulkCouponsHandler,
  createCouponHandler,
  deleteCouponHandler,
  getAllCouponsHandler,
  getCouponBatchHandler,
  getCouponHandler,
  searchCouponCustomersHandler,
  setCouponBatchStatusHandler,
  toggleCouponStatusHandler,
  updateCouponHandler,
} from "../controllers/coupon.controller.js";
import {
  createBulkCouponsSchema,
  createCouponSchema,
  updateCouponSchema,
} from "../validators/coupon.schema.js";
import {
  getOrderPagesHandler,
  regenerateOrderPagesHandler,
} from "../controllers/pageRecovery.controller.js";

import {
  createDataRequestHandler,
  exportDataRequestHandler,
  listDataRequestsHandler,
  previewDataRequestHandler,
  refuseDataRequestHandler,
  runDataRequestHandler,
} from "../controllers/dataRequest.controller.js";
import {
  createDataRequestSchema,
  refuseDataRequestSchema,
  runErasureSchema,
} from "../validators/dataRequest.schema.js";

import {
  getAdminPaidPreviewSettingsHandler,
  exportPreviewTaxReportHandler,
  listPaidPreviewsHandler,
  refundPaidPreviewHandler,
  retryPreviewFeeRefundHandler,
  updatePaidPreviewSettingsHandler,
} from "../controllers/paidPreview.controller.js";
import { paidPreviewSettingsSchema } from "../validators/paidPreview.schema.js";

const router = Router();

// Placeholder endpoint to verify the guard is working
router.get("/status", (req, res) => {
  res.json({
    success: true,
    message: "Admin router is active and guarded.",
    adminEmail: req.user?.email,
  });
});

// OVERVIEW DASHBOARD STATS
// Three endpoints, loaded independently by the overview page so the triage
// band paints without waiting on the chart. All literal paths - no param route
// lives under /stats, so there is no ordering hazard here.
router.get("/stats/summary", getStatsSummaryHandler); // KPIs + pipeline + triage + recent + top comics
router.get("/stats/timeseries", getStatsTimeseriesHandler); // chart series, IST buckets, zero-filled
router.get("/stats/content-health", getContentHealthHandler); // storefront config state, no range
router.get("/stats/funnel", getFunnelStatsHandler); // books started and how far they got
router.get("/stats/funnel/pages", getFunnelPagesHandler); // one comic, page by page: how many books made each page
router.get("/stats/funnel/readers", getReaderStopsHandler); // one comic, page by page: how many times readers looked at each page
router.get("/stats/records", listRevenueRecordsHandler); // the records behind book and paid preview revenue and refunds

// comic routes
router.get("/comics", getAdminComicsHandler); // get the comic rotues
router.get("/comics/:comicId", getAdminComicDetailHandler); // single comic full detail
// router.post("/comics/thumbnail/upload-url", getThumbnailUploadUrlHandler); // For uploading the thumbnail of the Comic
router.post("/comics/thumbnails/upload-urls", getThumbnailUploadUrlsBatchHandler);
router.post("/comics", validateBody(createComicSchema), createComicHandler); // create comic
router.delete("/comics/:comicId", deleteComicHandler); // delete comic
// NOTE: /comics/reorder MUST stay above /comics/:comicId - both are PATCH with the
// same segment count, so Express matches whichever is registered first.
router.patch(
  "/comics/reorder",
  validateBody(reorderComicsSchema),
  reorderComicsHandler
);
router.patch(
  "/comics/:comicId",
  validateBody(updateComicSchema),
  updateComicHandler
); // update comic
router.get("/comics/:comicId/pricing", getComicPricingHandler); // Get comic pricing
router.put(
  "/comics/:comicId/pricing",
  validateBody(updateComicPricingSchema),
  updateComicPricingHandler
); // update comic pricing
router.patch(
  "/comics/:comicId/status",
  validateBody(updateComicStatusSchema),
  updateComicStatusHandler
); // Publishing the status of comic

// PAGES
router.get("/comics/:comicId/pages", listComicPagesHandler); // list all pages for a comic with nested bubbles
router.post(
  "/comics/:comicId/pages",
  validateBody(createPageSchema),
  createPageHandler
); // create a new page
router.post(
  "/comics/:comicId/pages/upload-url",
  validateBody(getPageArtworkUploadUrlSchema),
  getPageArtworkUploadUrlHandler
); // presigned upload URL for artwork/mask
router.patch(
  "/pages/:pageId",
  validateBody(updatePageSchema),
  updatePageHandler
); // update page config
router.delete("/pages/:pageId", deletePageHandler); // delete page (cascades bubbles)

// Bubble-mapping preview. Renders the page's text stamping with a supplied name
// and pronoun so the admin can see the real output while mapping - same
// renderer the generation pipeline uses, no face swap, nothing persisted.
// Bubbles travel in the body because the mapper holds unsaved edits locally.
router.post(
  "/pages/:pageId/preview-stamp",
  validateBody(previewPageStampSchema),
  previewPageStampHandler
);

router.patch(
  "/comics/:comicId/pages/reorder",
  validateBody(reorderPagesSchema),
  reorderPagesHandler
); // reorder pages - send ALL page IDs in desired order

// BUBBLES
router.get("/pages/:pageId/bubbles", listPageBubblesHandler); // list all bubbles for a page with font info
router.post("/pages/:pageId/bubbles", validateBody(createBubbleSchema), createBubbleHandler); // create a bubble on a page
router.patch("/bubbles/:bubbleId", validateBody(updateBubbleSchema), updateBubbleHandler); // update bubble coordinates, dialogue, font
router.delete("/bubbles/:bubbleId", deleteBubbleHandler); // delete a single bubble


// FONTS
router.get("/comics/:comicId/fonts", listComicFontsHandler); // list all fonts for a comic with bubble usage count
router.post(
  "/comics/:comicId/fonts/upload-url",
  validateBody(getFontUploadUrlSchema),
  getFontUploadUrlHandler
); // presigned upload URL for font file
router.post(
  "/comics/:comicId/fonts",
  validateBody(createFontSchema),
  createFontHandler
); // create a font for a comic
router.patch(
  "/fonts/:fontId",
  validateBody(updateFontSchema),
  updateFontHandler
); // update font name or file
router.delete("/fonts/:fontId", deleteFontHandler); // delete font (blocks if bubbles reference it)
// Raw font bytes for the bubble-mapper canvas. Binary response, not the JSON
// envelope. Three segments, so no clash with PATCH/DELETE /fonts/:fontId.
router.get("/fonts/:fontId/file", getFontFileHandler);

// COMIC FACTS (rotating lines on the generation screens)
// Create/list hang off the comic; edit/toggle/delete use a flat /facts/:factId,
// matching how pages, bubbles and fonts are addressed in this file.
// Purely decorative - nothing here affects publishing or generation.
router.get("/comics/:comicId/facts", listComicFactsHandler); // ?placement= optional, includes inactive
router.post(
  "/comics/:comicId/facts",
  validateBody(createComicFactSchema),
  createComicFactHandler
);
router.patch(
  "/facts/:factId",
  validateBody(updateComicFactSchema),
  updateComicFactHandler
);
router.patch("/facts/:factId/status", toggleComicFactStatusHandler);
router.delete("/facts/:factId", deleteComicFactHandler);

// COMIC PREVIEW VIDEO
// Literal 2nd segment, so it can never be captured by /comics/:comicId/* -
// those all require a literal 3rd segment (pages, fonts, pricing, status).
// The saved key travels back through the unified PATCH /comics/:comicId as
// `videoKey`; there is deliberately no separate save endpoint.
router.post(
  "/comics/video/upload-url",
  validateBody(getComicVideoUploadUrlSchema),
  getComicVideoUploadUrlHandler
); // presigned upload URL for the optional carousel promo video

// COMIC SHARE IMAGE
// Literal 2nd segment, same reason as the video route above. The saved key travels back through
// PATCH /comics/:comicId as `ogImageKey`.
router.post(
  "/comics/og-image/upload-url",
  validateBody(getComicOgImageUploadUrlSchema),
  getComicOgImageUploadUrlHandler
); // presigned upload URL for the share image

// LORA
router.post(
  "/comics/lora/upload-url",
  validateBody(getLoraUploadUrlSchema),
  getLoraUploadUrlHandler
); // presigned upload URL for LoRA file

// country routes
router.post("/countries/upload-url", getFlagUploadUrlHandler); // to upload the country flog image to the cloudflare
router.get("/countries", getAllCountriesHandler);
router.post("/countries", createCountryHandler); // to post the new country
router.put("/countries/:countryId", updateCountryHandler); // to update the existing country
router.delete("/countries/:countryId", deleteCountryHandler); // delete country (cascades its pricing rules away, no guard)

// theme routes :
router.post("/themes", validateBody(createThemeSchema), createThemeHandler); // create
router.patch(
  "/themes/:themeId",
  validateBody(updateThemeSchema),
  updateThemeHandler
); // update
router.delete("/themes/:themeId", deleteThemeHandler); // delete
// get route is in public folder

// announcement routes
router.post(
  "/announcements",
  validateBody(createAnnouncementSchema),
  createAnnouncementHandler
);
router.patch(
  "/announcements/reorder",
  validateBody(reorderAnnouncementsSchema),
  reorderAnnouncementsHandler
);
router.patch(
  "/announcements/:id",
  validateBody(updateAnnouncementSchema),
  updateAnnouncementHandler
);
router.get("/announcements", listAnnouncementsHandler);
router.patch("/announcements/:id/status", toggleAnnouncementStatusHandler);
router.delete("/announcements/:id", deleteAnnouncementHandler);

// hero images routes
router.post(
  "/hero-images/upload-url",
  validateBody(getHeroImageUploadUrlSchema),
  getHeroImageUploadUrlHandler
);
router.post(
  "/hero-images",
  validateBody(createHeroImageSchema),
  createHeroImageHandler
);
router.patch(
  "/hero-images/:id",
  validateBody(updateHeroImageSchema),
  updateHeroImageHandler
);
router.patch("/hero-images/:id/status", toggleHeroImageStatusHandler);
router.get("/hero-images", getAllHeroImagesHandler);
router.delete("/hero-images/:id", deleteHeroImageHandler);

// customer Reviews
router.post(
  "/customer-reviews/upload-url",
  validateBody(getCustomerReviewUploadUrlSchema),
  getCustomerReviewUploadUrlHandler
);
router.post(
  "/customer-reviews",
  validateBody(createCustomerReviewSchema),
  createCustomerReviewHandler
);
router.patch(
  "/customer-reviews/reorder",
  validateBody(reorderCustomerReviewsSchema),
  reorderCustomerReviewsHandler
);
router.patch("/customer-reviews/:id/status", toggleCustomerReviewStatusHandler);
router.patch(
  "/customer-reviews/:id/wait-screen",
  validateBody(setCustomerReviewWaitScreenSchema),
  setCustomerReviewWaitScreenHandler
); // on or off for the free preview wait screen
router.delete("/customer-reviews/:id", deleteCustomerReviewHandler);
router.get("/customer-reviews", getAllCustomerReviewsHandler);

// google reviews - homepage "What parents say" section
// /upload-url stays ABOVE /:id: both are POST-adjacent param routes and
// Express matches whichever is registered first.
router.post(
  "/google-reviews/upload-url",
  validateBody(getGoogleReviewUploadUrlSchema),
  getGoogleReviewUploadUrlHandler
);
router.get("/google-reviews", getAllGoogleReviewsHandler);
router.post(
  "/google-reviews",
  validateBody(createGoogleReviewSchema),
  createGoogleReviewHandler
);
// /reorder stays ABOVE /:id, or "reorder" would be taken for a review id.
router.patch(
  "/google-reviews/reorder",
  validateBody(reorderGoogleReviewsSchema),
  reorderGoogleReviewsHandler
);
router.patch(
  "/google-reviews/:id",
  validateBody(updateGoogleReviewSchema),
  updateGoogleReviewHandler
);
router.patch("/google-reviews/:id/status", toggleGoogleReviewStatusHandler);
router.patch(
  "/google-reviews/:id/wait-screen",
  validateBody(setGoogleReviewWaitScreenSchema),
  setGoogleReviewWaitScreenHandler
); // on or off for the free preview wait screen
router.delete("/google-reviews/:id", deleteGoogleReviewHandler);

// team member's
router.post(
  "/team-members/upload-url",
  validateBody(getTeamMemberUploadUrlSchema),
  getTeamMemberUploadUrlHandler
);
router.post(
  "/team-members",
  validateBody(createTeamMemberSchema),
  createTeamMemberHandler
);
// NOTE: /team-members/reorder MUST stay above /team-members/:id - both are PATCH
// with the same segment count, so Express matches whichever is registered first.
router.patch(
  "/team-members/reorder",
  validateBody(reorderTeamMembersSchema),
  reorderTeamMembersHandler
);
router.patch(
  "/team-members/:id",
  validateBody(updateTeamMemberSchema),
  updateTeamMemberHandler
);
router.patch("/team-members/:id/status", toggleTeamMemberStatusHandler);
router.delete("/team-members/:id", deleteTeamMemberHandler);
router.get("/team-members", getAllTeamMembersHandler);
// router.get("/team-members/active", getActiveTeamMembersHandler);

// how it works
router.get("/how-it-works", getAdminHowItWorksHandler);
router.post(
  "/how-it-works/upload-url",
  validateBody(getHowItWorksUploadUrlSchema),
  getHowItWorksUploadUrlHandler
);
router.patch(
  "/how-it-works",
  validateBody(updateHowItWorksSchema),
  updateHowItWorksHandler
);

// faqs
// NOTE: /faqs/reorder MUST stay above /faqs/:id - both are PATCH with the
// same segment count, so Express matches whichever is registered first.
router.get("/faqs", getAllFaqsHandler);
router.post("/faqs", validateBody(createFaqSchema), createFaqHandler);
router.patch(
  "/faqs/reorder",
  validateBody(reorderFaqsSchema),
  reorderFaqsHandler
);
router.patch("/faqs/:id", validateBody(updateFaqSchema), updateFaqHandler);
router.patch("/faqs/:id/status", toggleFaqStatusHandler);
router.delete("/faqs/:id", deleteFaqHandler);

// blogs
// /blogs/upload-url is a POST and /blogs/:id is GET/PATCH/DELETE, so there is
// no same-method collision here - but keep the literal path above the param
// one anyway, matching the rest of this file.
router.post(
  "/blogs/upload-url",
  validateBody(getBlogUploadUrlSchema),
  getBlogUploadUrlHandler
);
router.get("/blogs", getAdminBlogsHandler);
router.get("/blogs/:id", getAdminBlogByIdHandler);
router.post("/blogs", validateBody(createBlogSchema), createBlogHandler);
router.patch("/blogs/:id", validateBody(updateBlogSchema), updateBlogHandler);
router.patch("/blogs/:id/status", toggleBlogStatusHandler);
router.delete("/blogs/:id", deleteBlogHandler);


// ORDERS (Section 7 - Shiprocket admin)
// Route ordering note: literal paths (/orders/failed) will be registered
// ABOVE /orders/:orderId when we get to endpoint 8. Follow that rule.
router.get("/orders", listAdminOrdersHandler);
router.get("/orders/attention", listOrdersNeedingAttentionHandler); // above :orderId
router.get("/orders/:orderId", getAdminOrderDetailHandler);
router.get("/orders/:orderId/label", getOrderLabelHandler);
router.get("/orders/:orderId/bill-of-supply", getBillOfSupplyHandler); // Bill of Supply PDF, built on demand, never stored
router.post(
  "/orders/:orderId/confirm-dimensions",
  validateBody(confirmDimensionsBodySchema),
  confirmDimensionsHandler
);
router.post("/orders/:orderId/retry-shiprocket", retryShiprocketHandler);
router.post("/orders/:orderId/refresh-tracking", refreshTrackingHandler);
router.post("/orders/:orderId/retry-pdf", retryPdfHandler);
router.post("/orders/:orderId/rerun-paid-steps", rerunPaidStepsHandler);
// ⚠️ Cancel and refund move money: Master admin only, they stay out of the sub-admin route list.
router.post(
  "/orders/:orderId/cancel",
  validateBody(cancelOrderBodySchema),
  cancelOrderHandler
);
router.post(
  "/orders/:orderId/refund",
  validateBody(refundOrderBodySchema),
  refundOrderHandler
);
router.post(
  "/orders/:orderId/manual-refund",
  validateBody(manualRefundBodySchema),
  manualRefundHandler
);
router.post(
  "/orders/:orderId/refunds/:refundId/close",
  validateBody(closeRefundBodySchema),
  closeRefundHandler
);
router.patch(
  "/orders/:orderId/sent-to-printer",
  validateBody(setSentToPrinterBodySchema),
  setSentToPrinterHandler
);
router.patch(
  "/orders/:orderId/shipping-address",
  validateBody(editOrderAddressBodySchema),
  editOrderAddressHandler
);
router.post("/orders/:orderId/shipping-address/retry-sync", retryAddressSyncHandler);
router.patch(
  "/orders/:orderId/notification-email",
  validateBody(changeNotificationEmailBodySchema),
  changeNotificationEmailHandler
);
// ⚠️ mark-synced switches off the "Generate AWB" address check, so it is for a Master admin only:
// it must stay out of the sub-admin route list (src/config/subAdminRoutes.ts).
router.post(
  "/orders/:orderId/shipping-address/mark-synced",
  validateBody(markAddressSyncedBodySchema),
  markAddressSyncedHandler
);

// ORDER PAGES (restart stuck or failed pages of a paid book)
// Literal 3rd segments under /orders/:orderId, same as the orders block above: no ordering hazard.
router.get("/orders/:orderId/pages", getOrderPagesHandler);
router.post("/orders/:orderId/regenerate-pages", regenerateOrderPagesHandler);

// USERS (admin user management)
// List every account; promote/demote. No ordering hazard: the PATCH has a
// literal 3rd segment (/role) and there is no other /users/:userId route.
router.get("/users", listAdminUsersHandler);
router.patch(
  "/users/:userId/role",
  validateBody(updateUserRoleSchema),
  updateUserRoleHandler
);

// STAFF ACTIVITY LOG (Master only: not on the sub-admin list, and the handler checks the role again)
router.get("/activity-log", listStaffActivityLogHandler);

// CUSTOMERS (accounts with at least one paid order)
// Read-only. Both paths are literal - no /customers/:id route exists - so
// there is no ordering hazard. /export returns a CSV file, not JSON.
router.get("/customers", listAdminCustomersHandler);
router.get("/customers/export", exportAdminCustomersHandler);

// SITE PAGES (privacy / terms / refund)
// No create or delete: the slug set is fixed by the SitePageSlug enum, so the
// PUT upserts and that is the only way a row ever comes into existence.
// isActive is owned solely by the /status route - saving never publishes.
router.get("/site-pages", getAdminSitePagesHandler);
router.get("/site-pages/:slug", getAdminSitePageHandler);
router.put(
  "/site-pages/:slug",
  validateBody(upsertSitePageSchema),
  upsertSitePageHandler
);
router.patch("/site-pages/:slug/status", toggleSitePageStatusHandler);

// PAGE SEO: search and share text for the eleven fixed public pages.
// Same shape as site pages: no create or delete, the PUT upserts. The upload-url
// route is a POST and /page-seo/:slug is a PUT, so there is no ordering hazard.
router.post(
  "/page-seo/upload-url",
  validateBody(getPageSeoUploadUrlSchema),
  getPageSeoUploadUrlHandler
);
router.get("/page-seo", getAdminPageSeoHandler);
router.put(
  "/page-seo/:slug",
  validateBody(upsertPageSeoSchema),
  upsertPageSeoHandler
);

// SITE SETTINGS (brand + contact details - singleton)
// PATCH, not PUT: every field is optional and partial updates are the normal
// case, matching /how-it-works.
router.get("/site-settings", getAdminSiteSettingHandler);
router.patch(
  "/site-settings",
  validateBody(updateSiteSettingSchema),
  updateSiteSettingHandler
);

// BUY OPTIONS (picture and wording of the three cards in the Buy window)
router.get("/buy-options", getAdminBuyOptionsHandler);
router.post(
  "/buy-options/upload-url",
  validateBody(getBuyOptionUploadUrlSchema),
  getBuyOptionUploadUrlHandler
);
router.put(
  "/buy-options/:key",
  validateBody(updateBuyOptionSchema),
  updateBuyOptionHandler
);

// REMINDER EMAILS (settings are a singleton; status is read-only)
router.get("/reminders/settings", getReminderSettingsHandler);
router.patch(
  "/reminders/settings",
  validateBody(updateReminderSettingsSchema),
  updateReminderSettingsHandler
);
router.get("/reminders/status", getReminderStatusHandler);

// DATA DELETION (feature 6): Master only (not in the sub-admin list). /data-deletion/canary and the
// action routes are registered before /data-deletion/:group so they are not read as a group.
router.get("/data-deletion", getDeletionOverviewHandler);
router.post("/data-deletion/canary", runDeletionCanaryHandler);
router.post("/data-deletion/retry", validateBody(retryDeletionSchema), retryDeletionItemsHandler);
router.post("/data-deletion/release", validateBody(deletionItemActionSchema), releaseDeletionItemHandler);
router.post("/data-deletion/undo-ghost", validateBody(undoGhostSchema), undoGhostHandler);
router.patch("/data-deletion/:group", validateBody(setDeletionModeSchema), setDeletionModeHandler);

// BROADCAST EMAILS (admin writes one email and sends it to an audience)
// /broadcasts/audience is registered before /broadcasts/:id so it is not read as an id.
router.get("/broadcasts", listBroadcastsHandler);
router.get("/broadcasts/audience", getAudienceCountsHandler);
// Advertising email: segment counts and the sender are registered before /broadcasts/:id for the same reason.
router.get("/broadcasts/segments", getSegmentCountsHandler);
router.get("/broadcasts/sender", getSenderSettingsHandler);
router.put("/broadcasts/sender", validateBodyReadable(updateSenderSchema), updateSenderSettingsHandler);
router.post("/broadcasts", validateCreateBroadcast, createBroadcastOrCampaignHandler);
router.get("/broadcasts/:id", getBroadcastHandler);
router.patch("/broadcasts/:id", validateUpdateBroadcast, updateBroadcastOrCampaignHandler);
router.delete("/broadcasts/:id", deleteBroadcastHandler);
router.get("/broadcasts/:id/preview", previewBroadcastHandler);
router.post("/broadcasts/:id/test", sendTestBroadcastHandler);
router.post("/broadcasts/:id/test-send", sendTestBroadcastHandler);
router.get("/broadcasts/:id/audience", getBroadcastAudienceHandler);
router.get("/broadcasts/:id/stats", getBroadcastStatsHandler);
router.post("/broadcasts/:id/schedule", validateBodyReadable(scheduleBroadcastSchema), scheduleBroadcastHandler);
router.post("/broadcasts/:id/duplicate", duplicateBroadcastHandler);
router.post("/broadcasts/:id/send", validateBody(startBroadcastSchema), startBroadcastHandler);
router.post("/broadcasts/:id/cancel", cancelBroadcastHandler);

// feedback - anonymous book suggestions. Contact enquiries are a separate
// domain with its own table and routes; see below.
router.get("/feedbacks", getAllFeedbacksHandler);
router.patch(
  "/feedbacks/:id/status",
  validateBody(updateFeedbackStatusSchema),
  updateFeedbackStatusHandler
);
router.delete("/feedbacks/:id", deleteFeedbackHandler);


// contact enquiries - /contact form submissions. No create route: those come in
// through the public router. No ordering hazard with /:id, the segment counts differ.
router.get("/contact-enquiries", getAllContactEnquiriesHandler);
router.patch(
  "/contact-enquiries/:id/status",
  validateBody(updateContactEnquiryStatusSchema),
  updateContactEnquiryStatusHandler
);
router.delete("/contact-enquiries/:id", deleteContactEnquiryHandler);

// unread counts on the sidebar. Literal paths, so a sub-admin's list can open the orders one only.
router.get("/unread", getUnreadCountsHandler);
router.post("/unread/orders/seen", markOrdersSeenHandler);
router.post("/unread/contact-enquiries/seen", markContactEnquiriesSeenHandler);

// paid preview - Master admin only (not in subAdminRoutes.ts)
router.get("/paid-preview/settings", getAdminPaidPreviewSettingsHandler);
router.put(
  "/paid-preview/settings",
  validateBody(paidPreviewSettingsSchema),
  updatePaidPreviewSettingsHandler
);
router.get("/paid-preview", listPaidPreviewsHandler);
router.get("/paid-preview/tax-report", exportPreviewTaxReportHandler);
router.post("/paid-preview/:paidPreviewId/refund", refundPaidPreviewHandler);
router.post("/paid-preview/:paidPreviewId/retry-refund", retryPreviewFeeRefundHandler);

// coupons
// NOTE: GET /coupons/customers must stay above GET /coupons/:id, or "customers"
// would be read as a coupon id.
router.get("/coupons", getAllCouponsHandler);
router.post("/coupons", validateBody(createCouponSchema), createCouponHandler);
router.post("/coupons/bulk", validateBody(createBulkCouponsSchema), createBulkCouponsHandler);
router.get("/coupons/customers", searchCouponCustomersHandler);
router.get("/coupons/batches/:batchId", getCouponBatchHandler);
router.patch("/coupons/batches/:batchId/status", setCouponBatchStatusHandler);
router.get("/coupons/:id", getCouponHandler);
router.patch(
  "/coupons/:id",
  validateBody(updateCouponSchema),
  updateCouponHandler
);
router.patch("/coupons/:id/status", toggleCouponStatusHandler);
router.delete("/coupons/:id", deleteCouponHandler);


// sample books - an admin's try-out of a book, never paid for.
// Master admin only: requireStaff at the router mount in app.ts (not in subAdminRoutes.ts).
router.get("/samples", listSamplesHandler);
router.post("/samples", validateBody(createSampleBodySchema), createSampleHandler);
router.delete("/samples/:sessionId", discardSampleHandler);
router.post(
  "/samples/:sessionId/pdf",
  validateBody(sampleSelectionsBodySchema),
  downloadSamplePdfHandler
);

// customer data requests (export and erase): Master only (not in the sub-admin list).
router.get("/data-requests", listDataRequestsHandler);
router.post("/data-requests", validateBody(createDataRequestSchema), createDataRequestHandler);
router.get("/data-requests/:id/preview", previewDataRequestHandler);
router.get("/data-requests/:id/export", exportDataRequestHandler);
router.post("/data-requests/:id/run", validateBody(runErasureSchema), runDataRequestHandler);
router.post("/data-requests/:id/refuse", validateBody(refuseDataRequestSchema), refuseDataRequestHandler);

// GST billing documents and the monthly GST figures: Master only (not in the sub-admin list).
router.get("/billing-documents", listAdminBillingDocumentsHandler); // list and search
router.get("/billing-documents/:id/download", downloadAdminBillingDocumentHandler); // the stored PDF
router.post("/billing-documents/:id/cancel", validateBody(cancelBillingDocumentSchema), cancelBillingDocumentHandler); // never deletes; keeps the serial
router.post("/billing-documents/:id/credit-note", validateBody(refundDocumentSchema), issueCreditNoteHandler); // by hand, against a Bill of Supply; moves no money
router.post("/billing-documents/:id/refund-voucher", validateBody(refundDocumentSchema), issueRefundVoucherHandler); // by hand, against a Receipt Voucher; moves no money
router.get("/orders/:orderId/billing-documents", listOrderBillingDocumentsHandler); // the documents of one order and of its paid preview
router.get("/stats/gst-summary", getGstSummaryHandler); // the four cards and the self check for one month
router.get("/gst-pack", downloadGstPackHandler); // the monthly .xlsx for the accountant

// book reviews by buyers: Master only (not in the sub-admin list).
router.get("/book-reviews", listBookReviewsHandler);
router.patch("/book-reviews/:id/status", validateBody(updateBookReviewStatusSchema), setBookReviewStatusHandler);
router.delete("/book-reviews/:id", deleteBookReviewHandler);

export default router;
