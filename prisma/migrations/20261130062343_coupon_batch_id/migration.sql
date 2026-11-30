-- AlterTable
ALTER TABLE "coupons" ADD COLUMN     "batchId" TEXT;

-- CreateIndex
CREATE INDEX "coupons_batchId_idx" ON "coupons"("batchId");

-- Backfill: codes created together in one bulk batch share a name, the exact
-- creation time (one insert) and the admin who made them. Each such group of two
-- or more single-use codes gets one batch id. A coupon made on its own keeps null.
-- MATERIALIZED makes the groups (and their random ids) be computed once; as a plain
-- subquery the planner may run it again for each row, giving one group several ids.
WITH g AS MATERIALIZED (
  SELECT "name", "createdAt", "createdById", gen_random_uuid()::text AS "batchId"
  FROM "coupons"
  WHERE "kind" = 'SINGLE_USE'
  GROUP BY "name", "createdAt", "createdById"
  HAVING COUNT(*) > 1
)
UPDATE "coupons" AS c
SET "batchId" = g."batchId"
FROM g
WHERE c."kind" = 'SINGLE_USE'
  AND c."batchId" IS NULL
  AND c."name" = g."name"
  AND c."createdAt" = g."createdAt"
  AND c."createdById" = g."createdById";
