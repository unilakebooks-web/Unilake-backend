import { Router } from "express";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import { 
  getPublicComicsHandler, 
  getPublicComicDetailsHandler 
} from "../controllers/comic.controller.js";
import { validateBody } from "../middlewares/validateBody.js";
import { requireLoggedIn } from "../middlewares/requireLoggedIn.js";
import { limitUsage } from "../middlewares/limitUsage.js";
import { guardForm } from "../middlewares/guardForm.js";
import { createSessionSchema, photoUploadUrlSchema, photoConfirmSchema, updateSessionSchema   } from "../validators/session.schema.js";
import { createPhotoUploadUrlHandler, createSessionHandler,getSessionHandler, updateSessionHandler, confirmSessionPhotoHandler, generateSessionHandler, regeneratePageHandler, attachUserHandler } from "../controllers/session.controller.js";
import { initiateCheckoutHandler } from "../controllers/checkout.controller.js";
import { confirmPaymentHandler } from "../controllers/paymentConfirmation.controller.js";
import { previewCouponHandler, listCouponOffersHandler } from "../controllers/couponCheckout.controller.js";
import { getAllThemesHandler } from "../controllers/theme.controller.js";
import { getActiveHeroImagesHandler } from "../controllers/heroImage.controller.js";
import { getActiveCustomerReviewsHandler } from "../controllers/customerReview.controller.js";
import { getActiveAnnouncementsHandler } from "../controllers/announcement.controller.js";
import { createFeedbackHandler } from "../controllers/feedback.controller.js";
import { createFeedbackSchema } from "../validators/feedback.schema.js";
import { createContactEnquiryHandler } from "../controllers/contactEnquiry.controller.js";
import { createContactEnquirySchema } from "../validators/contactEnquiry.schema.js";
import { getActiveTeamMembersHandler } from "../controllers/teamMember.controller.js";
import { getActiveCountriesHandler } from "../controllers/country.controller.js";
import { getPublicHowItWorksHandler } from "../controllers/howItWorks.controller.js";
import { getActiveFaqsHandler } from "../controllers/faq.controller.js";
import {
  getPublicBlogBySlugHandler,
  getPublicBlogsHandler,
} from "../controllers/blog.controller.js";
import { getPublicSitePageHandler } from "../controllers/sitePage.controller.js";
import { getPublicPageSeoHandler } from "../controllers/pageSeo.controller.js";
import { getActiveGoogleReviewsHandler, getComicGoogleReviewsHandler } from "../controllers/googleReview.controller.js";
import { getPublicSiteSettingHandler } from "../controllers/siteSetting.controller.js";
import { getPublicBuyOptionsHandler } from "../controllers/buyOption.controller.js";
import {
  createShareHandler,
  getShareStateHandler,
  getSharedBookHandler,
  getSharedCardHandler,
  getSharedImageHandler,
  revokeShareHandler,
  updateShareHandler,
} from "../controllers/share.controller.js";
import { createShareSchema, updateShareSchema } from "../validators/share.schema.js";
import {
  applyUnsubscribeHandler,
  getUnsubscribeInfoHandler,
} from "../controllers/emailPreferences.controller.js";
import {
  checkoutPaidPreviewHandler,
  confirmPaidPreviewHandler,
  getPublicPaidPreviewSettingsHandler,
  movePaidPreviewHandler,
} from "../controllers/paidPreview.controller.js";
import {
  clickRedirectHandler,
  confirmSubscriptionHandler,
  describeConfirmationHandler,
  subscribeHandler,
} from "../controllers/newsletter.controller.js";
import { subscribeSchema } from "../validators/newsletter.schema.js";
import { validateBodyReadable } from "../middlewares/validateBodyReadable.js";
import { reportPageViewHandler } from "../controllers/readerStats.controller.js";
import { readerPageViewSchema } from "../validators/readerStats.schema.js";
import { readerStatsDailyCap, readerStatsSwitch } from "../middlewares/guardReaderStats.js";
import { receiveCspReportHandler } from "../controllers/cspReport.controller.js";
import { TooManyRequestsError } from "../utils/errors.js";
import {
  getComicBookReviewsHandler,
  getReviewLinkHandler,
  submitBookReviewHandler,
} from "../controllers/bookReview.controller.js";
import { submitBookReviewSchema } from "../validators/bookReview.schema.js";
const router = Router();

// This will give the public comic
router.get("/comics", getPublicComicsHandler);
router.get("/comics/:comicId", getPublicComicDetailsHandler);// this will give details of a single comic
router.get("/comics/:comicId/google-reviews", getComicGoogleReviewsHandler); // the reviews the admin picked for this book
router.get("/comics/:comicId/book-reviews", getComicBookReviewsHandler); // approved buyer reviews of this book, from the minimum stars up


router.post( "/sessions", limitUsage("createSession"), validateBody(createSessionSchema), createSessionHandler);// this will initiate the session with just comic ID
router.patch('/sessions/:sessionId', validateBody(updateSessionSchema), updateSessionHandler);// this will add the child details to the 
router.get("/sessions/:sessionId", getSessionHandler);// This will give the live session for the user to comeback and look at the comic 
router.post('/sessions/:sessionId/photo/upload-url', limitUsage("uploadUrl"), validateBody(photoUploadUrlSchema), createPhotoUploadUrlHandler );// this will give the upload URL to add child's picture
router.post( '/sessions/:sessionId/photo/confirm', validateBody(photoConfirmSchema), confirmSessionPhotoHandler );// This will save the finalized photo sent by the frotend
router.post("/sessions/:sessionId/generate", limitUsage("generate"), generateSessionHandler);// This will generate the session 
router.patch("/sessions/:sessionId/attach-user", requireLoggedIn, attachUserHandler);// Attach logged-in user to anonymous session
// No per-address limit here: pages of a paid book are regenerated through this route too, and a free page is already bound by the daily cap and the variant limit.
router.post("/sessions/:sessionId/pages/:pageNumber/regenerate", regeneratePageHandler);// This endpoint will let the user generate a single photo
router.post("/sessions/:sessionId/checkout", initiateCheckoutHandler); // creates Razorpay order + Order row
router.post("/sessions/:sessionId/confirm-payment", confirmPaymentHandler); // asks Razorpay whether the payment was received, marks the order paid
router.post("/sessions/:sessionId/coupon-preview", requireLoggedIn, previewCouponHandler); // read-only: what would this coupon code take off
router.get("/sessions/:sessionId/coupon-offers", requireLoggedIn, listCouponOffersHandler); // read-only: the coupons that fit this order right now
router.get("/paid-preview/settings", getPublicPaidPreviewSettingsHandler); // the offer, texts filled in
router.post("/sessions/:sessionId/paid-preview/checkout", requireLoggedIn, checkoutPaidPreviewHandler); // Razorpay order for the preview fee
router.post("/sessions/:sessionId/paid-preview/confirm", requireLoggedIn, confirmPaidPreviewHandler); // was the fee received
router.post("/sessions/:sessionId/paid-preview/move", requireLoggedIn, movePaidPreviewHandler); // show an unused paid preview on a new photo of the same comic
router.get("/sessions/:sessionId/share", getShareStateHandler); // the Share button: is sharing possible, and is a link live
router.post("/sessions/:sessionId/share", validateBody(createShareSchema), createShareHandler); // create or return the view-only link
router.patch("/sessions/:sessionId/share", validateBody(updateShareSchema), updateShareHandler); // change only the name flag of a live link
router.delete("/sessions/:sessionId/share", revokeShareHandler); // stop sharing

// the view-only shared book: the share token is the only credential, and it is never the session id
router.get("/shares/:token", getSharedBookHandler);
router.get("/shares/:token/pages/:pageNumber/image", getSharedImageHandler);
router.get("/shares/:token/pages/:pageNumber/card.jpg", getSharedCardHandler);



// theme endpoint : 

router.get("/themes", getAllThemesHandler);

// announcement : 
router.get("/announcements", getActiveAnnouncementsHandler);

// hero-image
router.get("/hero-images", getActiveHeroImagesHandler);


// customer reviews get endpoint :
router.get("/customer-reviews", getActiveCustomerReviewsHandler);


// google reviews - active only, in the admin's order (newest first among equals)
router.get("/google-reviews", getActiveGoogleReviewsHandler);


// team meber
router.get("/team-members", getActiveTeamMembersHandler);


// how it works - homepage explainer
router.get("/how-it-works", getPublicHowItWorksHandler);


// faqs - ?placement=HOME|COMIC (required)
router.get("/faqs", getActiveFaqsHandler);


// blogs - published only; detail is looked up by slug, not id
router.get("/blogs", getPublicBlogsHandler);
router.get("/blogs/:slug", getPublicBlogBySlugHandler);


// countries - active only, for the shipping/pricing country picker
router.get("/countries", getActiveCountriesHandler);



// site pages - published only; 404 for an unpublished or never-saved page
router.get("/site-pages/:slug", getPublicSitePageHandler);


// page SEO - search and share text for the fixed pages; only pages the admin
// has saved are returned, the frontend keeps its own text for the rest.
router.get("/page-seo", getPublicPageSeoHandler);


// site settings - brand + contact details. Consumed by /contact AND the
// Footer, so this is hit on every page load; returns null until first saved.
router.get("/site-settings", getPublicSiteSettingHandler);

// buy options - the picture and wording of the three cards in the Buy window; only what the admin saved.
router.get("/buy-options", getPublicBuyOptionsHandler);


// feedback - anonymous book suggestions from the homepage block. No contact
// details by design; see contact-enquiries below for the /contact form.
router.post("/feedbacks", validateBody(createFeedbackSchema), guardForm("feedbackForm"), createFeedbackHandler);


// contact enquiries - the /contact form. Separate endpoint and separate table
// from feedback: this one carries a reply channel and is expected to be answered.
router.post(
  "/contact-enquiries",
  validateBody(createContactEnquirySchema),
  guardForm("contactForm"),
  createContactEnquiryHandler
);

// review link - the link in the review request email: the token is the only credential. GET only describes (the
// website's own server may read it, so no address limit); POST saves the review and uses the link up.
router.get("/review-link/:token", getReviewLinkHandler);
router.post("/review-link/:token", limitUsage("reviewLink"), validateBody(submitBookReviewSchema), submitBookReviewHandler);

// email unsubscribe - the link in a bulk email. GET only describes (so a mail scanner cannot unsubscribe
// anyone); POST does it, and is also the one-click POST named in the List-Unsubscribe header.
router.get("/email/unsubscribe/:token", getUnsubscribeInfoHandler);
router.post("/email/unsubscribe/:token", applyUnsubscribeHandler);

// newsletter signup (double opt-in): the form only asks for a confirmation mail and always answers the same; GET describes the
// confirm link, POST confirms. The click route is the redirect behind every button in a campaign mail.
// An anonymous count of one page looked at: comic and page number only, nothing about the reader. Answers 204 and counts nothing while READER_STATS_ON is off.
router.post("/reader-stats/page-view", readerStatsSwitch, limitUsage("readerStats"), validateBody(readerPageViewSchema), readerStatsDailyCap, reportPageViewHandler);
router.post("/newsletter/subscribe", validateBodyReadable(subscribeSchema), guardForm("newsletterForm"), subscribeHandler);
router.get("/newsletter/confirm/:token", describeConfirmationHandler);
router.post("/newsletter/confirm/:token", confirmSubscriptionHandler);
router.get("/email/click/:token", clickRedirectHandler);

// content policy reports: the browser posts here when the site's policy would block something (the page sends them
// without cookies, so no sign-in applies). The two report types are not plain JSON, so the body is read here with a small
// size cap. A refused, too large or unreadable report gets the same empty answer as an accepted one, and nothing is logged for it.
router.post(
  "/csp-report",
  limitUsage("cspReport"),
  express.json({ type: ["application/csp-report", "application/reports+json", "application/json"], limit: "8kb" }),
  receiveCspReportHandler,
  (err: unknown, _req: Request, res: Response, next: NextFunction) => {
    const bodyMistake = ["entity.parse.failed", "entity.too.large"].includes((err as { type?: string }).type ?? "");
    if (err instanceof TooManyRequestsError || bodyMistake) {
      res.status(204).end();
      return;
    }
    next(err);
  }
);

export default router;