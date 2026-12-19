-- Spec 017.7.1: Managed Enterprise Skill Installations & Read-Only Enterprise Knowledge Mounts

ALTER TABLE "outcomego_saved_skill"
  ADD COLUMN IF NOT EXISTS "enterpriseAssetId" TEXT,
  ADD COLUMN IF NOT EXISTS "managedByEnterprise" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS "outcomego_saved_skill_enterprise_asset_idx"
  ON "outcomego_saved_skill"("enterpriseAssetId");

CREATE TABLE IF NOT EXISTS "outcomego_enterprise_skill_installation" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "enterpriseId" TEXT NOT NULL,
  "ownerUserId" TEXT NOT NULL,
  "assetId" TEXT NOT NULL,
  "assetKey" TEXT NOT NULL,
  "assetName" TEXT NOT NULL,
  "assetVersion" TEXT NOT NULL,
  "scopeType" TEXT NOT NULL,
  "botId" UUID,
  "savedSkillSlug" TEXT NOT NULL,
  "contentSha256" TEXT NOT NULL,
  "policyStatus" TEXT NOT NULL DEFAULT 'active',
  "suspendedReason" TEXT,
  "lastPolicyVersion" TEXT NOT NULL DEFAULT '1',
  "installedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "outcomego_enterprise_skill_installation_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "outcomego_enterprise_skill_installation_savedSkillSlug_key" UNIQUE ("savedSkillSlug")
);

CREATE INDEX IF NOT EXISTS "outcomego_ent_skill_inst_ent_status_idx"
  ON "outcomego_enterprise_skill_installation"("enterpriseId", "policyStatus");
CREATE INDEX IF NOT EXISTS "outcomego_ent_skill_inst_ent_asset_idx"
  ON "outcomego_enterprise_skill_installation"("enterpriseId", "assetId");
CREATE INDEX IF NOT EXISTS "outcomego_ent_skill_inst_ent_key_idx"
  ON "outcomego_enterprise_skill_installation"("enterpriseId", "assetKey");
CREATE INDEX IF NOT EXISTS "outcomego_ent_skill_inst_bot_idx"
  ON "outcomego_enterprise_skill_installation"("botId");

CREATE TABLE IF NOT EXISTS "outcomego_enterprise_knowledge_mount" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "enterpriseId" TEXT NOT NULL,
  "botId" UUID NOT NULL,
  "assetId" TEXT,
  "assetKey" TEXT,
  "fileId" TEXT NOT NULL,
  "originalFilename" TEXT NOT NULL,
  "normalizedFilename" TEXT NOT NULL,
  "normalizedFormat" TEXT NOT NULL DEFAULT 'md',
  "localRelPath" TEXT NOT NULL,
  "sha256" TEXT NOT NULL,
  "policyStatus" TEXT NOT NULL DEFAULT 'active',
  "suspendedReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "outcomego_enterprise_knowledge_mount_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "outcomego_ent_knowledge_mount_bot_status_idx"
  ON "outcomego_enterprise_knowledge_mount"("enterpriseId", "botId", "policyStatus");
CREATE INDEX IF NOT EXISTS "outcomego_ent_knowledge_mount_asset_idx"
  ON "outcomego_enterprise_knowledge_mount"("enterpriseId", "assetId");
CREATE INDEX IF NOT EXISTS "outcomego_ent_knowledge_mount_key_idx"
  ON "outcomego_enterprise_knowledge_mount"("enterpriseId", "assetKey");
CREATE INDEX IF NOT EXISTS "outcomego_ent_knowledge_mount_file_idx"
  ON "outcomego_enterprise_knowledge_mount"("enterpriseId", "fileId");
