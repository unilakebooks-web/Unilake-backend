-- AlterTable
ALTER TABLE "paid_previews" ADD COLUMN     "validDays" INTEGER;

-- AlterTable
ALTER TABLE "billing_documents" ADD COLUMN     "pdfInput" JSONB;
