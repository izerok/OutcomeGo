ALTER TABLE "outcomego_voice_settings"
ADD COLUMN IF NOT EXISTS "interaction" JSONB,
ADD COLUMN IF NOT EXISTS "routing" JSONB,
ADD COLUMN IF NOT EXISTS "encryptedSttKey" TEXT,
ADD COLUMN IF NOT EXISTS "encryptedTtsKey" TEXT;

ALTER TABLE "outcomego_voice_session"
ADD COLUMN IF NOT EXISTS "routeSummary" JSONB;
