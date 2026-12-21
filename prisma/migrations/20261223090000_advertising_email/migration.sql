-- CreateEnum
CREATE TYPE "BroadcastSegment" AS ENUM ('CONFIRMED_SUBSCRIBERS', 'CUSTOMERS', 'PREVIEW_NOT_PAID', 'BOUGHT_COMIC', 'BIRTH_MONTH');

-- CreateEnum
CREATE TYPE "RecipientDelivery" AS ENUM ('DELAYED', 'DELIVERED', 'BOUNCED', 'COMPLAINED');

-- CreateEnum
CREATE TYPE "NewsletterSubscriberStatus" AS ENUM ('PENDING', 'CONFIRMED', 'UNSUBSCRIBED', 'SUPPRESSED');

-- CreateEnum
CREATE TYPE "SuppressionReason" AS ENUM ('HARD_BOUNCE', 'COMPLAINT');

-- AlterEnum
ALTER TYPE "BroadcastStatus" ADD VALUE 'SCHEDULED';

-- AlterTable
ALTER TABLE "broadcast_recipients" ADD COLUMN     "bouncedAt" TIMESTAMP(3),
ADD COLUMN     "clickCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "complainedAt" TIMESTAMP(3),
ADD COLUMN     "deliveredAt" TIMESTAMP(3),
ADD COLUMN     "deliveryStatus" "RecipientDelivery",
ADD COLUMN     "firstClickedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "broadcasts" ADD COLUMN     "blocks" JSONB,
ADD COLUMN     "headerImageUrl" TEXT,
ADD COLUMN     "preheader" TEXT,
ADD COLUMN     "scheduledAt" TIMESTAMP(3),
ADD COLUMN     "segment" "BroadcastSegment",
ADD COLUMN     "segmentComicId" TEXT,
ADD COLUMN     "slug" TEXT;

-- AlterTable
ALTER TABLE "email_opt_outs" ADD COLUMN     "reason" "SuppressionReason";

-- CreateTable
CREATE TABLE "newsletter_subscribers" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "firstName" TEXT,
    "ageBand" TEXT,
    "status" "NewsletterSubscriberStatus" NOT NULL DEFAULT 'PENDING',
    "sourcePage" TEXT NOT NULL,
    "wordingVersion" TEXT NOT NULL,
    "consentedAt" TIMESTAMP(3),
    "unsubscribedAt" TIMESTAMP(3),
    "suppressionReason" "SuppressionReason",
    "confirmTokenHash" TEXT,
    "confirmExpiresAt" TIMESTAMP(3),
    "confirmSentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "newsletter_subscribers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "email_links" (
    "token" TEXT NOT NULL,
    "broadcastId" TEXT NOT NULL,
    "recipientId" TEXT NOT NULL,
    "targetUrl" TEXT NOT NULL,
    "clickCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_links_pkey" PRIMARY KEY ("token")
);

-- CreateTable
CREATE TABLE "sender_settings" (
    "id" TEXT NOT NULL DEFAULT 'singleton',
    "fromAddress" TEXT NOT NULL,
    "fromName" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "sender_settings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "newsletter_subscribers_email_key" ON "newsletter_subscribers"("email");

-- CreateIndex
CREATE UNIQUE INDEX "newsletter_subscribers_confirmTokenHash_key" ON "newsletter_subscribers"("confirmTokenHash");

-- CreateIndex
CREATE INDEX "newsletter_subscribers_status_confirmExpiresAt_idx" ON "newsletter_subscribers"("status", "confirmExpiresAt");

-- CreateIndex
CREATE INDEX "email_links_broadcastId_idx" ON "email_links"("broadcastId");

-- CreateIndex
CREATE INDEX "email_links_recipientId_idx" ON "email_links"("recipientId");

-- CreateIndex
CREATE INDEX "broadcast_recipients_providerMessageId_idx" ON "broadcast_recipients"("providerMessageId");

-- CreateIndex
CREATE INDEX "broadcasts_status_scheduledAt_idx" ON "broadcasts"("status", "scheduledAt");

-- AddForeignKey
ALTER TABLE "email_links" ADD CONSTRAINT "email_links_broadcastId_fkey" FOREIGN KEY ("broadcastId") REFERENCES "broadcasts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "email_links" ADD CONSTRAINT "email_links_recipientId_fkey" FOREIGN KEY ("recipientId") REFERENCES "broadcast_recipients"("id") ON DELETE CASCADE ON UPDATE CASCADE;
