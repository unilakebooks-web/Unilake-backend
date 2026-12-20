-- CreateTable
CREATE TABLE "extra_payment_refunds" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "razorpayPaymentId" TEXT NOT NULL,
    "razorpayOrderId" TEXT NOT NULL,
    "razorpayRefundId" TEXT,
    "amount" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
    "status" "RefundStatus" NOT NULL DEFAULT 'REQUESTED',
    "failureReason" TEXT,
    "notifiedAt" TIMESTAMP(3),
    "delayedNotifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "extra_payment_refunds_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "extra_payment_refunds_razorpayPaymentId_key" ON "extra_payment_refunds"("razorpayPaymentId");

-- CreateIndex
CREATE UNIQUE INDEX "extra_payment_refunds_razorpayRefundId_key" ON "extra_payment_refunds"("razorpayRefundId");

-- CreateIndex
CREATE INDEX "extra_payment_refunds_orderId_idx" ON "extra_payment_refunds"("orderId");

-- CreateIndex
CREATE INDEX "extra_payment_refunds_status_updatedAt_idx" ON "extra_payment_refunds"("status", "updatedAt");

