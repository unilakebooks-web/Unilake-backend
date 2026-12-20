-- CreateEnum
CREATE TYPE "PaidPreviewStatus" AS ENUM ('PENDING', 'PAID', 'APPLIED', 'LAPSED', 'REFUNDED');

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "paidPreviewId" TEXT,
ADD COLUMN     "previewAdvance" DECIMAL(10,2) NOT NULL DEFAULT 0,
ADD COLUMN     "previewDiscount" DECIMAL(10,2) NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "page_versions" ADD COLUMN     "previewImageUrl" TEXT;

-- CreateTable
CREATE TABLE "paid_preview_settings" (
    "id" TEXT NOT NULL DEFAULT 'singleton',
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "fee" DECIMAL(10,2) NOT NULL,
    "softcoverAdjustment" DECIMAL(10,2) NOT NULL,
    "hardcoverAdjustment" DECIMAL(10,2) NOT NULL,
    "previewPercent" INTEGER NOT NULL,
    "heading" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "buttonLabel" TEXT NOT NULL,
    "termsText" TEXT NOT NULL,
    "gstin" TEXT,
    "sacCode" TEXT,
    "gstRatePercent" DECIMAL(5,2),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "paid_preview_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "paid_previews" (
    "id" TEXT NOT NULL,
    "orderSessionId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "comicId" TEXT NOT NULL,
    "status" "PaidPreviewStatus" NOT NULL DEFAULT 'PENDING',
    "fee" DECIMAL(10,2) NOT NULL,
    "softcoverAdjustment" DECIMAL(10,2) NOT NULL,
    "hardcoverAdjustment" DECIMAL(10,2) NOT NULL,
    "pageIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "razorpayOrderId" TEXT NOT NULL,
    "supersededRazorpayOrderIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "razorpayPaymentId" TEXT,
    "notificationEmail" TEXT,
    "paidAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "heldOrderId" TEXT,
    "heldAt" TIMESTAMP(3),
    "reminderDay" INTEGER NOT NULL DEFAULT 0,
    "staffAlertedAt" TIMESTAMP(3),
    "refundedAt" TIMESTAMP(3),
    "lapsedAt" TIMESTAMP(3),
    "invoiceNumber" TEXT,
    "invoiceIssuedAt" TIMESTAMP(3),
    "invoiceGstin" TEXT,
    "invoiceSacCode" TEXT,
    "invoiceGstRate" DECIMAL(5,2),
    "buyerName" TEXT,
    "buyerState" TEXT,
    "invoiceEmailedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "paid_previews_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "paid_preview_refunds" (
    "id" TEXT NOT NULL,
    "paidPreviewId" TEXT NOT NULL,
    "razorpayPaymentId" TEXT NOT NULL,
    "razorpayOrderId" TEXT NOT NULL,
    "razorpayRefundId" TEXT,
    "amount" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
    "status" "RefundStatus" NOT NULL DEFAULT 'REQUESTED',
    "failureReason" TEXT,
    "notifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "paid_preview_refunds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "preview_invoice_counters" (
    "financialYear" INTEGER NOT NULL,
    "lastSerial" INTEGER NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "preview_invoice_counters_pkey" PRIMARY KEY ("financialYear")
);

-- CreateIndex
CREATE UNIQUE INDEX "paid_previews_orderSessionId_key" ON "paid_previews"("orderSessionId");

-- CreateIndex
CREATE UNIQUE INDEX "paid_previews_razorpayOrderId_key" ON "paid_previews"("razorpayOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "paid_previews_razorpayPaymentId_key" ON "paid_previews"("razorpayPaymentId");

-- CreateIndex
CREATE UNIQUE INDEX "paid_previews_heldOrderId_key" ON "paid_previews"("heldOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "paid_previews_invoiceNumber_key" ON "paid_previews"("invoiceNumber");

-- CreateIndex
CREATE INDEX "paid_previews_userId_comicId_status_idx" ON "paid_previews"("userId", "comicId", "status");

-- CreateIndex
CREATE INDEX "paid_previews_status_expiresAt_idx" ON "paid_previews"("status", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "paid_preview_refunds_razorpayPaymentId_key" ON "paid_preview_refunds"("razorpayPaymentId");

-- CreateIndex
CREATE UNIQUE INDEX "paid_preview_refunds_razorpayRefundId_key" ON "paid_preview_refunds"("razorpayRefundId");

-- CreateIndex
CREATE INDEX "paid_preview_refunds_paidPreviewId_idx" ON "paid_preview_refunds"("paidPreviewId");

-- CreateIndex
CREATE INDEX "paid_preview_refunds_status_updatedAt_idx" ON "paid_preview_refunds"("status", "updatedAt");

-- AddForeignKey
ALTER TABLE "paid_previews" ADD CONSTRAINT "paid_previews_orderSessionId_fkey" FOREIGN KEY ("orderSessionId") REFERENCES "order_sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "paid_preview_refunds" ADD CONSTRAINT "paid_preview_refunds_paidPreviewId_fkey" FOREIGN KEY ("paidPreviewId") REFERENCES "paid_previews"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
