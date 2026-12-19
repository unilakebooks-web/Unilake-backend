-- CreateEnum
CREATE TYPE "DataRequestType" AS ENUM ('EXPORT', 'ERASE');

-- CreateEnum
CREATE TYPE "DataRequestStatus" AS ENUM ('SCHEDULED', 'WAITING', 'RUNNING', 'DONE', 'FAILED', 'REFUSED', 'CANCELLED');

-- CreateTable
CREATE TABLE "data_requests" (
    "id" TEXT NOT NULL,
    "userId" TEXT,
    "emailAtRequest" TEXT NOT NULL,
    "emailConfirmed" BOOLEAN NOT NULL DEFAULT false,
    "type" "DataRequestType" NOT NULL,
    "status" "DataRequestStatus" NOT NULL DEFAULT 'SCHEDULED',
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dueAt" TIMESTAMP(3) NOT NULL,
    "runAfter" TIMESTAMP(3),
    "runStartedAt" TIMESTAMP(3),
    "filesStartedAt" TIMESTAMP(3),
    "doneAt" TIMESTAMP(3),
    "resultJson" JSONB,
    "waitReason" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "handledBy" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "data_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "data_requests_type_status_runAfter_idx" ON "data_requests"("type", "status", "runAfter");

-- CreateIndex
CREATE INDEX "data_requests_userId_type_idx" ON "data_requests"("userId", "type");
