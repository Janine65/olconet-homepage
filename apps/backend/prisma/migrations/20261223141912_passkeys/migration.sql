CREATE TABLE "AdminPasskey" (
  "credentialId" TEXT NOT NULL,
  "userId" UUID NOT NULL,
  "publicKey" TEXT NOT NULL,
  "counter" BIGINT NOT NULL DEFAULT 0,
  "transports" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "deviceType" TEXT NOT NULL DEFAULT 'unknown',
  "backedUp" BOOLEAN NOT NULL DEFAULT false,
  "name" TEXT NOT NULL DEFAULT 'Passkey',
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastUsedAt" TIMESTAMP(3),
  CONSTRAINT "AdminPasskey_pkey" PRIMARY KEY ("credentialId")
);
CREATE INDEX "AdminPasskey_userId_idx" ON "AdminPasskey"("userId");
ALTER TABLE "AdminPasskey" ADD CONSTRAINT "AdminPasskey_userId_fkey" FOREIGN KEY ("userId") REFERENCES "AdminUser"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "PasskeyChallenge" (
  "challengeHash" CHAR(64) NOT NULL,
  "expiresAt" TIMESTAMPTZ(3) NOT NULL,
  "purpose" TEXT NOT NULL,
  "userId" UUID,
  CONSTRAINT "PasskeyChallenge_pkey" PRIMARY KEY ("challengeHash")
);
CREATE INDEX "PasskeyChallenge_expiresAt_idx" ON "PasskeyChallenge"("expiresAt");
