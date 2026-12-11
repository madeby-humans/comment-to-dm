-- MBH-342: rotating DM text per campaign
ALTER TABLE "Automation" ADD COLUMN "dmMessages" TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE "DmLog" ADD COLUMN "dmVariant" INTEGER;

-- MBH-344: Meta data-deletion callback
CREATE TABLE "DataDeletionRequest" (
    "id" TEXT NOT NULL,
    "confirmationCode" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "dmLogsDeleted" INTEGER NOT NULL DEFAULT 0,
    "linkClicksDeleted" INTEGER NOT NULL DEFAULT 0,
    "accountsDeleted" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DataDeletionRequest_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "DataDeletionRequest_confirmationCode_key" ON "DataDeletionRequest"("confirmationCode");
CREATE INDEX "DataDeletionRequest_userId_idx" ON "DataDeletionRequest"("userId");
