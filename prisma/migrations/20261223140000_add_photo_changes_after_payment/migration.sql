-- AlterTable
ALTER TABLE "order_sessions" ADD COLUMN     "photoChangesUsed" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "page_versions" ADD COLUMN     "photoVersion" INTEGER NOT NULL DEFAULT 0;
