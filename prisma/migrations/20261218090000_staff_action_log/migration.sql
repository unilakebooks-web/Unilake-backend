-- CreateTable
CREATE TABLE "staff_action_log" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "userId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "route" TEXT NOT NULL,
    "targets" JSONB,
    "status" INTEGER NOT NULL,
    "ip" TEXT,

    CONSTRAINT "staff_action_log_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "staff_action_log_createdAt_idx" ON "staff_action_log"("createdAt");

-- CreateIndex
CREATE INDEX "staff_action_log_userId_createdAt_idx" ON "staff_action_log"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "staff_action_log_route_createdAt_idx" ON "staff_action_log"("route", "createdAt");

