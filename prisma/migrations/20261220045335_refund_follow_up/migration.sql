-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "cancelNotifiedAt" TIMESTAMP(3),
ADD COLUMN     "courierCancelFailedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "order_refunds" ADD COLUMN     "closedAt" TIMESTAMP(3),
ADD COLUMN     "closedById" TEXT;

