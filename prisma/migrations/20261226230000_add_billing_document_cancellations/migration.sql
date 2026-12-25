-- CreateTable
CREATE TABLE "billing_document_cancellations" (
    "documentId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "cancelledById" TEXT,
    "cancelledAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billing_document_cancellations_pkey" PRIMARY KEY ("documentId")
);
