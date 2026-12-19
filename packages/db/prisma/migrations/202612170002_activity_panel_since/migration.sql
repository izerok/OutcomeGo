-- Spec 022: the activity panel lists no runs from before it first ran on this server
ALTER TABLE "outcomego_feature_settings"
  ADD COLUMN IF NOT EXISTS "activityPanelSince" TIMESTAMP(3);
