ALTER TABLE "AdminSession" ADD COLUMN "authLevel" TEXT NOT NULL DEFAULT 'legacy';
DELETE FROM "AdminSession";

CREATE TABLE "AdminMfa" (
  "userId" UUID NOT NULL,
  "secret" TEXT,
  "backupHashes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "lastStep" INTEGER,
  "challengeHash" CHAR(64),
  "challengeExpires" TIMESTAMPTZ(3),
  "challengeContext" CHAR(64),
  "challengeStage" TEXT,
  "emailCodeHash" CHAR(64),
  "pendingSecret" TEXT,
  CONSTRAINT "AdminMfa_pkey" PRIMARY KEY ("userId"),
  CONSTRAINT "AdminMfa_userId_fkey" FOREIGN KEY ("userId") REFERENCES "AdminUser"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "AdminMfa_challengeHash_key" ON "AdminMfa"("challengeHash");
