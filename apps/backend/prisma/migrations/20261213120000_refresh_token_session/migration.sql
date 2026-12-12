-- Refresh tokens remember their sign-in session and when they were used up (IW-AUD-010, IW-AUD-011)
ALTER TABLE "refresh_tokens" ADD COLUMN "sessionId" TEXT;
ALTER TABLE "refresh_tokens" ADD COLUMN "revokedAt" TIMESTAMP(3);
CREATE INDEX "refresh_tokens_sessionId_idx" ON "refresh_tokens"("sessionId");
