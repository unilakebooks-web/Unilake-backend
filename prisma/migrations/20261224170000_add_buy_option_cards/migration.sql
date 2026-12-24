-- CreateEnum
CREATE TYPE "BuyOptionKey" AS ENUM ('PAID_PREVIEW', 'SOFTCOVER', 'HARDCOVER');

-- CreateTable
CREATE TABLE "buy_option_cards" (
    "key" "BuyOptionKey" NOT NULL,
    "title" TEXT,
    "text" TEXT,
    "imageUrl" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "buy_option_cards_pkey" PRIMARY KEY ("key")
);
