import { getObjectInfo, getSignedDownloadUrl } from "../lib/r2.js";
import { logger } from "../lib/logger.js";

/** How long a download link for a print-ready PDF works. A new one is made on every page load. */
export const PRINT_PDF_LINK_SECONDS = 60 * 60;

/**
 * The expiring download link for an order's print-ready PDF. Call it only after the caller has been
 * checked (staff, or the account that owns the order). The file lives in the private bucket. One built
 * before that may still be in the public bucket until it is moved, so it is signed where it is.
 */
export async function printPdfLink(order: {
  pdfUrl: string | null;
  pdfDeletedAt: Date | null;
}): Promise<{ pdfDownloadUrl: string | null; pdfDownloadExpiry: Date | null }> {
  if (!order.pdfUrl || order.pdfDeletedAt) {
    return { pdfDownloadUrl: null, pdfDownloadExpiry: null };
  }

  let bucket: "public" | "private" = "private";
  try {
    if (!(await getObjectInfo("private", order.pdfUrl))) bucket = "public";
  } catch (err) {
    // A storage hiccup must not take the whole order page down.
    logger.warn(
      { err, key: order.pdfUrl },
      "Could not check where the print PDF is"
    );
  }

  const expiry = new Date(Date.now() + PRINT_PDF_LINK_SECONDS * 1000);
  return {
    pdfDownloadUrl: await getSignedDownloadUrl(
      order.pdfUrl,
      PRINT_PDF_LINK_SECONDS,
      bucket
    ),
    pdfDownloadExpiry: expiry,
  };
}
