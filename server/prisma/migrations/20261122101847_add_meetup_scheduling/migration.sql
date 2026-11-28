-- AlterTable
ALTER TABLE "claims" ADD COLUMN     "meeting_location" TEXT,
ADD COLUMN     "meeting_time" TIMESTAMP(3),
ADD COLUMN     "meeting_notes" TEXT;
