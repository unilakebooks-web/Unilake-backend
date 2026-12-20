-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "replacedAwbNumbers" TEXT[] DEFAULT ARRAY[]::TEXT[];
