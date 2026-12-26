-- AlterTable
ALTER TABLE "customer_reviews" ADD COLUMN     "showOnWaitScreen" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "google_reviews" ADD COLUMN     "showOnWaitScreen" BOOLEAN NOT NULL DEFAULT true;

