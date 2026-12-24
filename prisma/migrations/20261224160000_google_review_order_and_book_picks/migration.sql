-- AlterTable
ALTER TABLE "google_reviews" ADD COLUMN     "sortOrder" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "google_review_comics" (
    "googleReviewId" TEXT NOT NULL,
    "comicId" TEXT NOT NULL,

    CONSTRAINT "google_review_comics_pkey" PRIMARY KEY ("googleReviewId","comicId")
);

-- CreateIndex
CREATE INDEX "google_review_comics_comicId_idx" ON "google_review_comics"("comicId");

-- AddForeignKey
ALTER TABLE "google_review_comics" ADD CONSTRAINT "google_review_comics_googleReviewId_fkey" FOREIGN KEY ("googleReviewId") REFERENCES "google_reviews"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "google_review_comics" ADD CONSTRAINT "google_review_comics_comicId_fkey" FOREIGN KEY ("comicId") REFERENCES "comics"("id") ON DELETE CASCADE ON UPDATE CASCADE;

