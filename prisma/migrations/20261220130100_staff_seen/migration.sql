-- CreateTable
CREATE TABLE "staff_seen" (
    "userId" TEXT NOT NULL,
    "section" TEXT NOT NULL,
    "seenAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "staff_seen_pkey" PRIMARY KEY ("userId","section")
);
