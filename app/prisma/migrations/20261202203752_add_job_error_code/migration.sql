-- AlterTable
ALTER TABLE "jobs" ADD COLUMN "errorCode" TEXT;

-- Classify failures recorded before machine-readable error codes were introduced
UPDATE "jobs"
SET "errorCode" = 'SCAN_FAILED'
WHERE "status" = 'Failed' AND "errorCode" IS NULL;
