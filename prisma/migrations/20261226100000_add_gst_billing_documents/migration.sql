-- CreateEnum
CREATE TYPE "BillingDocType" AS ENUM ('BOS', 'RV', 'INV', 'RFV', 'CN');

-- CreateEnum
CREATE TYPE "BillingDocStatus" AS ENUM ('ISSUED', 'CANCELLED');

-- AlterTable
ALTER TABLE "paid_preview_settings" ADD COLUMN     "validDays" INTEGER NOT NULL DEFAULT 30;

-- AlterTable
ALTER TABLE "paid_previews" ADD COLUMN     "placeOfSupplyState" TEXT,
ADD COLUMN     "placeOfSupplyStateCode" TEXT,
ADD COLUMN     "receiptDocumentId" TEXT,
ADD COLUMN     "snapGstRateBps" INTEGER,
ADD COLUMN     "snapGstin" TEXT,
ADD COLUMN     "snapSacCode" TEXT;

-- CreateTable
CREATE TABLE "document_counters" (
    "series" "BillingDocType" NOT NULL,
    "financialYear" INTEGER NOT NULL,
    "lastSeq" INTEGER NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "document_counters_pkey" PRIMARY KEY ("series","financialYear")
);

-- CreateTable
CREATE TABLE "billing_documents" (
    "id" TEXT NOT NULL,
    "docType" "BillingDocType" NOT NULL,
    "serial" TEXT NOT NULL,
    "financialYear" INTEGER NOT NULL,
    "seq" INTEGER NOT NULL,
    "status" "BillingDocStatus" NOT NULL DEFAULT 'ISSUED',
    "issueDate" TIMESTAMP(3) NOT NULL,
    "issueDateIst" DATE NOT NULL,
    "linkedDocumentId" TEXT,
    "orderId" TEXT,
    "paidPreviewId" TEXT,
    "orderSessionId" TEXT,
    "razorpayPaymentId" TEXT,
    "razorpayRefundId" TEXT,
    "customerName" TEXT NOT NULL,
    "contact" TEXT NOT NULL,
    "stateName" TEXT NOT NULL,
    "stateCode" TEXT NOT NULL,
    "buyerGstin" TEXT,
    "hsnSac" TEXT NOT NULL,
    "basePrice" DECIMAL(12,2) NOT NULL,
    "discount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "advanceAdjusted" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "balancePaid" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "taxableValue" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "cgst" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "sgst" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "igst" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "roundOff" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "grandTotal" DECIMAL(12,2) NOT NULL,
    "razorpayFee" DECIMAL(12,2),
    "razorpayFeeGst" DECIMAL(12,2),
    "pdfKey" TEXT,
    "pdfFilename" TEXT,
    "pdfSha256" TEXT,
    "emailedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billing_documents_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "billing_documents_serial_key" ON "billing_documents"("serial");

-- CreateIndex
CREATE INDEX "billing_documents_issueDateIst_idx" ON "billing_documents"("issueDateIst");

-- CreateIndex
CREATE INDEX "billing_documents_docType_status_issueDateIst_idx" ON "billing_documents"("docType", "status", "issueDateIst");

-- CreateIndex
CREATE UNIQUE INDEX "billing_documents_docType_financialYear_seq_key" ON "billing_documents"("docType", "financialYear", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "billing_documents_docType_orderId_key" ON "billing_documents"("docType", "orderId");

-- CreateIndex
CREATE UNIQUE INDEX "billing_documents_docType_paidPreviewId_key" ON "billing_documents"("docType", "paidPreviewId");

-- CreateIndex
CREATE UNIQUE INDEX "billing_documents_docType_razorpayPaymentId_key" ON "billing_documents"("docType", "razorpayPaymentId");

-- CreateIndex
CREATE UNIQUE INDEX "billing_documents_docType_linkedDocumentId_key" ON "billing_documents"("docType", "linkedDocumentId");

-- AddForeignKey
ALTER TABLE "billing_documents" ADD CONSTRAINT "billing_documents_linkedDocumentId_fkey" FOREIGN KEY ("linkedDocumentId") REFERENCES "billing_documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- A tax document is never deleted and its serial and amounts never change. Only the status (ISSUED to
-- CANCELLED, one way), the stored PDF details, the email time, Razorpay's fee figures and the customer's contact
-- details may be updated. Every other column, including any added later, is locked by default.
CREATE OR REPLACE FUNCTION "billing_documents_guard"() RETURNS trigger AS $$
DECLARE
  mutable_columns text[] := ARRAY[
    'status', 'pdfKey', 'pdfFilename', 'pdfSha256', 'emailedAt',
    'razorpayFee', 'razorpayFeeGst', 'customerName', 'contact', 'stateName'
  ];
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'billing_documents rows can never be deleted';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'billing_documents rows can never be deleted (serial %)', OLD."serial";
  END IF;
  IF OLD."status" = 'CANCELLED' AND NEW."status" IS DISTINCT FROM OLD."status" THEN
    RAISE EXCEPTION 'a cancelled billing document cannot be reissued (serial %)', OLD."serial";
  END IF;
  IF (to_jsonb(NEW) - mutable_columns) IS DISTINCT FROM (to_jsonb(OLD) - mutable_columns) THEN
    RAISE EXCEPTION 'billing_documents serial and amounts cannot be changed (serial %)', OLD."serial";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "billing_documents_no_update_delete"
BEFORE UPDATE OR DELETE ON "billing_documents"
FOR EACH ROW EXECUTE FUNCTION "billing_documents_guard"();

CREATE TRIGGER "billing_documents_no_truncate"
BEFORE TRUNCATE ON "billing_documents"
FOR EACH STATEMENT EXECUTE FUNCTION "billing_documents_guard"();
