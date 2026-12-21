-- AlterTable
ALTER TABLE "broadcasts" ADD COLUMN     "approvedCount" INTEGER,
ADD COLUMN     "cancelReason" TEXT;

-- AlterTable
ALTER TABLE "newsletter_subscribers" ADD COLUMN     "confirmMailCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "confirmMailDay" TEXT;
