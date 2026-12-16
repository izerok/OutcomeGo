-- Spec 018: Personal workspace model usage analytics dimensions
ALTER TABLE "outcomego_model_usage_record"
  ADD COLUMN IF NOT EXISTS "providerId" TEXT,
  ADD COLUMN IF NOT EXISTS "modelId" TEXT,
  ADD COLUMN IF NOT EXISTS "taskType" TEXT;

CREATE INDEX IF NOT EXISTS "outcomego_model_usage_space_occurred_idx"
  ON "outcomego_model_usage_record" ("spaceMode", "spaceId", "occurredAt");

CREATE INDEX IF NOT EXISTS "outcomego_model_usage_space_task_occurred_idx"
  ON "outcomego_model_usage_record" ("spaceMode", "spaceId", "taskType", "occurredAt");
