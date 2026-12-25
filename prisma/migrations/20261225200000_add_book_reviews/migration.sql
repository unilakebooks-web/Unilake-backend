-- CreateEnum
CREATE TYPE "BookReviewStatus" AS ENUM ('PENDING', 'PUBLISHED', 'HIDDEN');

-- CreateTable
CREATE TABLE "book_reviews" (
    "id" TEXT NOT NULL,
    "orderSessionId" TEXT NOT NULL,
    "comicId" TEXT NOT NULL,
    "rating" INTEGER NOT NULL,
    "text" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "status" "BookReviewStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMP(3),

    CONSTRAINT "book_reviews_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "book_review_links" (
    "id" TEXT NOT NULL,
    "orderSessionId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "book_review_links_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "book_reviews_orderSessionId_key" ON "book_reviews"("orderSessionId");

-- CreateIndex
CREATE INDEX "book_reviews_comicId_status_rating_publishedAt_idx" ON "book_reviews"("comicId", "status", "rating", "publishedAt");

-- CreateIndex
CREATE INDEX "book_reviews_status_createdAt_idx" ON "book_reviews"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "book_review_links_tokenHash_key" ON "book_review_links"("tokenHash");

-- CreateIndex
CREATE INDEX "book_review_links_orderSessionId_idx" ON "book_review_links"("orderSessionId");

-- CreateIndex
CREATE INDEX "book_review_links_expiresAt_idx" ON "book_review_links"("expiresAt");

-- AddForeignKey
ALTER TABLE "book_reviews" ADD CONSTRAINT "book_reviews_orderSessionId_fkey" FOREIGN KEY ("orderSessionId") REFERENCES "order_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "book_reviews" ADD CONSTRAINT "book_reviews_comicId_fkey" FOREIGN KEY ("comicId") REFERENCES "comics"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "book_review_links" ADD CONSTRAINT "book_review_links_orderSessionId_fkey" FOREIGN KEY ("orderSessionId") REFERENCES "order_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

