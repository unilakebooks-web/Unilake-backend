-- AlterTable
ALTER TABLE "paid_previews" ADD COLUMN     "movedAt" TIMESTAMP(3),
ADD COLUMN     "movedFromSessionId" TEXT;

-- CreateIndex
CREATE INDEX "paid_previews_movedFromSessionId_idx" ON "paid_previews"("movedFromSessionId");
