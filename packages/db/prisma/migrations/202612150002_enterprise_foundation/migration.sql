-- Enterprise foundation migration (specs/017.1 - 017.7)
-- Additive and lossless for existing personal deployments.

ALTER TYPE "outcomego_channel_kind" ADD VALUE IF NOT EXISTS 'enterprise_channel';
ALTER TYPE "outcomego_outcome_work_item_executor_type" ADD VALUE IF NOT EXISTS 'remote_delegation';

DO $$ BEGIN
  CREATE TYPE "outcomego_workspace_space_type" AS ENUM ('personal', 'enterprise');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "outcomego_enterprise_bot_lifecycle_status" AS ENUM ('active', 'frozen', 'handover_pending', 'transferred');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "outcomego_memory_visibility_class" AS ENUM ('personal_private', 'business_approved');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "outcomego_computer_role" AS ENUM ('default', 'dedicated', 'ephemeral');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "outcomego_computer_lifecycle_state" AS ENUM ('provisioning', 'ready', 'degraded', 'draining', 'frozen', 'revoked', 'reclaimed');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "outcomego_browser_profile_mode" AS ENUM ('shared', 'isolated');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "outcomego_bot_environment_mode" AS ENUM ('default_shared', 'dedicated_isolated', 'ephemeral_per_task', 'headless_only');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "outcomego_external_side_effect_state" AS ENUM ('none', 'pending_verify', 'confirmed');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Computer extensions (017.5)
ALTER TABLE "outcomego_computer"
  ADD COLUMN IF NOT EXISTS "hubAllocationId" TEXT,
  ADD COLUMN IF NOT EXISTS "endpointUrl" TEXT,
  ADD COLUMN IF NOT EXISTS "viewerHost" TEXT,
  ADD COLUMN IF NOT EXISTS "role" "outcomego_computer_role" NOT NULL DEFAULT 'default',
  ADD COLUMN IF NOT EXISTS "isolationTier" TEXT NOT NULL DEFAULT 'standard',
  ADD COLUMN IF NOT EXISTS "isolationRank" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "lifecycleState" "outcomego_computer_lifecycle_state" NOT NULL DEFAULT 'ready',
  ADD COLUMN IF NOT EXISTS "controlTokenEpoch" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "allocationRevision" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "policyRevision" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "browserProfileMode" "outcomego_browser_profile_mode" NOT NULL DEFAULT 'shared',
  ADD COLUMN IF NOT EXISTS "expiresAt" TIMESTAMP(3);

CREATE UNIQUE INDEX IF NOT EXISTS "outcomego_computer_hubAllocationId_key" ON "outcomego_computer"("hubAllocationId");
CREATE INDEX IF NOT EXISTS "outcomego_computer_role_lifecycle_state_idx" ON "outcomego_computer"("role", "lifecycleState");

-- Bot extensions (017.4, 017.5, 017.6)
ALTER TABLE "outcomego_bot"
  ADD COLUMN IF NOT EXISTS "runtimeAdapterId" TEXT,
  ADD COLUMN IF NOT EXISTS "spaceType" "outcomego_workspace_space_type" NOT NULL DEFAULT 'personal',
  ADD COLUMN IF NOT EXISTS "enterpriseId" TEXT,
  ADD COLUMN IF NOT EXISTS "ownerUserId" TEXT,
  ADD COLUMN IF NOT EXISTS "ownershipEpoch" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "enterpriseLifecycleStatus" "outcomego_enterprise_bot_lifecycle_status" NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS "frozenReason" TEXT,
  ADD COLUMN IF NOT EXISTS "activeHandoverId" UUID,
  ADD COLUMN IF NOT EXISTS "transferredAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "assignedComputerId" UUID,
  ADD COLUMN IF NOT EXISTS "requiredIsolationTier" TEXT,
  ADD COLUMN IF NOT EXISTS "requiredIsolationRank" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "environmentMode" "outcomego_bot_environment_mode" NOT NULL DEFAULT 'default_shared',
  ADD COLUMN IF NOT EXISTS "directoryScope" TEXT;

DO $$ BEGIN
  ALTER TABLE "outcomego_bot"
    ADD CONSTRAINT "outcomego_bot_assignedComputerId_fkey"
    FOREIGN KEY ("assignedComputerId") REFERENCES "outcomego_computer"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS "outcomego_bot_space_enterprise_owner_idx" ON "outcomego_bot"("spaceType", "enterpriseId", "ownerUserId");
CREATE INDEX IF NOT EXISTS "outcomego_bot_enterprise_lifecycle_updated_at_idx" ON "outcomego_bot"("enterpriseLifecycleStatus", "updatedAt");
CREATE INDEX IF NOT EXISTS "outcomego_bot_assigned_computer_id_idx" ON "outcomego_bot"("assignedComputerId");

-- Bot identity revision, memory snapshot, memory fact, and retired agent extensions (017.4)
ALTER TABLE "outcomego_bot_identity_revision"
  ADD COLUMN IF NOT EXISTS "ownershipEpoch" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "actorUserId" TEXT;
CREATE INDEX IF NOT EXISTS "outcomego_bot_identity_revision_bot_id_epoch_created_at_idx"
  ON "outcomego_bot_identity_revision"("botId", "ownershipEpoch", "createdAt");

ALTER TABLE "outcomego_bot_memory_snapshot"
  ADD COLUMN IF NOT EXISTS "ownershipEpoch" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "actorUserId" TEXT;
CREATE INDEX IF NOT EXISTS "outcomego_bot_memory_snapshot_bot_id_epoch_seq_idx"
  ON "outcomego_bot_memory_snapshot"("botId", "ownershipEpoch", "seq");

ALTER TABLE "outcomego_memory_fact"
  ADD COLUMN IF NOT EXISTS "visibilityClass" "outcomego_memory_visibility_class" NOT NULL DEFAULT 'personal_private',
  ADD COLUMN IF NOT EXISTS "ownershipEpoch" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "ownerUserId" TEXT;
CREATE INDEX IF NOT EXISTS "outcomego_memory_fact_namespace_epoch_visibility_idx"
  ON "outcomego_memory_fact"("namespace", "ownershipEpoch", "visibilityClass");

ALTER TABLE "outcomego_retired_agent"
  ADD COLUMN IF NOT EXISTS "reason" TEXT NOT NULL DEFAULT 'archived',
  ADD COLUMN IF NOT EXISTS "transferredEpoch" INTEGER;

-- SavedSkill provenance extensions (017.7)
ALTER TABLE "outcomego_saved_skill"
  ADD COLUMN IF NOT EXISTS "sourceTemplateId" TEXT,
  ADD COLUMN IF NOT EXISTS "sourceTemplateVersion" TEXT;
CREATE INDEX IF NOT EXISTS "outcomego_saved_skill_source_template_idx"
  ON "outcomego_saved_skill"("sourceTemplateId", "sourceTemplateVersion");

-- Routine, Run, Outcome, OutcomeWorkItem extensions (017.2, 017.3, 017.4, 017.5, 017.6)
ALTER TABLE "outcomego_routine"
  ADD COLUMN IF NOT EXISTS "targetComputerId" UUID,
  ADD COLUMN IF NOT EXISTS "requiredIsolationRank" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "desktopRequired" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "externalSideEffectState" "outcomego_external_side_effect_state" NOT NULL DEFAULT 'none';

DO $$ BEGIN
  ALTER TABLE "outcomego_routine"
    ADD CONSTRAINT "outcomego_routine_targetComputerId_fkey"
    FOREIGN KEY ("targetComputerId") REFERENCES "outcomego_computer"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE "outcomego_run"
  ADD COLUMN IF NOT EXISTS "runtimeEngine" TEXT NOT NULL DEFAULT 'pi',
  ADD COLUMN IF NOT EXISTS "runtimeAdapterId" TEXT,
  ADD COLUMN IF NOT EXISTS "ownershipEpoch" INTEGER,
  ADD COLUMN IF NOT EXISTS "targetComputerId" UUID,
  ADD COLUMN IF NOT EXISTS "requiredIsolationRank" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "desktopRequired" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "externalSideEffectState" "outcomego_external_side_effect_state" NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS "pauseReasonCode" TEXT,
  ADD COLUMN IF NOT EXISTS "pauseSummary" JSONB;

DO $$ BEGIN
  ALTER TABLE "outcomego_run"
    ADD CONSTRAINT "outcomego_run_targetComputerId_fkey"
    FOREIGN KEY ("targetComputerId") REFERENCES "outcomego_computer"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS "outcomego_run_target_computer_id_status_idx" ON "outcomego_run"("targetComputerId", "status");
CREATE INDEX IF NOT EXISTS "outcomego_run_external_side_effect_state_idx" ON "outcomego_run"("externalSideEffectState");

-- Decouple Outcome.botId from CASCADE delete (017.4) and add enterprise metadata
ALTER TABLE "outcomego_outcome"
  ADD COLUMN IF NOT EXISTS "ownerUserId" TEXT,
  ADD COLUMN IF NOT EXISTS "enterpriseId" TEXT,
  ADD COLUMN IF NOT EXISTS "handoverAuditRef" TEXT;

ALTER TABLE "outcomego_outcome" ALTER COLUMN "botId" DROP NOT NULL;
ALTER TABLE "outcomego_outcome" DROP CONSTRAINT IF EXISTS "outcomego_outcome_botId_fkey";
ALTER TABLE "outcomego_outcome"
  ADD CONSTRAINT "outcomego_outcome_botId_fkey"
  FOREIGN KEY ("botId") REFERENCES "outcomego_bot"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX IF NOT EXISTS "outcomego_outcome_enterprise_owner_updated_at_idx"
  ON "outcomego_outcome"("enterpriseId", "ownerUserId", "updatedAt");

ALTER TABLE "outcomego_outcome_work_item"
  ADD COLUMN IF NOT EXISTS "targetComputerId" UUID,
  ADD COLUMN IF NOT EXISTS "requiredIsolationRank" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "desktopRequired" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "externalSideEffectState" "outcomego_external_side_effect_state" NOT NULL DEFAULT 'none';

DO $$ BEGIN
  ALTER TABLE "outcomego_outcome_work_item"
    ADD CONSTRAINT "outcomego_outcome_work_item_targetComputerId_fkey"
    FOREIGN KEY ("targetComputerId") REFERENCES "outcomego_computer"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Per-computer settings and network policy extensions (017.5, retaining id='global' compatibility)
ALTER TABLE "outcomego_computer_display_settings"
  ADD COLUMN IF NOT EXISTS "computerId" UUID;
CREATE UNIQUE INDEX IF NOT EXISTS "outcomego_computer_display_settings_computerId_key"
  ON "outcomego_computer_display_settings"("computerId");
DO $$ BEGIN
  ALTER TABLE "outcomego_computer_display_settings"
    ADD CONSTRAINT "outcomego_computer_display_settings_computerId_fkey"
    FOREIGN KEY ("computerId") REFERENCES "outcomego_computer"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE "outcomego_browser_network_settings"
  ADD COLUMN IF NOT EXISTS "computerId" UUID;
CREATE UNIQUE INDEX IF NOT EXISTS "outcomego_browser_network_settings_computerId_key"
  ON "outcomego_browser_network_settings"("computerId");
DO $$ BEGIN
  ALTER TABLE "outcomego_browser_network_settings"
    ADD CONSTRAINT "outcomego_browser_network_settings_computerId_fkey"
    FOREIGN KEY ("computerId") REFERENCES "outcomego_computer"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE "outcomego_computer_network_policy"
  ADD COLUMN IF NOT EXISTS "computerId" UUID;
CREATE UNIQUE INDEX IF NOT EXISTS "outcomego_computer_network_policy_computerId_key"
  ON "outcomego_computer_network_policy"("computerId");
DO $$ BEGIN
  ALTER TABLE "outcomego_computer_network_policy"
    ADD CONSTRAINT "outcomego_computer_network_policy_computerId_fkey"
    FOREIGN KEY ("computerId") REFERENCES "outcomego_computer"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE "outcomego_computer_network_policy_approval"
  ADD COLUMN IF NOT EXISTS "computerId" UUID;
CREATE INDEX IF NOT EXISTS "outcomego_computer_network_policy_approval_computer_status_idx"
  ON "outcomego_computer_network_policy_approval"("computerId", "status");
DO $$ BEGIN
  ALTER TABLE "outcomego_computer_network_policy_approval"
    ADD CONSTRAINT "outcomego_computer_network_policy_approval_computerId_fkey"
    FOREIGN KEY ("computerId") REFERENCES "outcomego_computer"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- New tables ------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS "outcomego_model_usage_record" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "invocationId" TEXT NOT NULL,
  "spaceMode" "outcomego_workspace_space_type" NOT NULL DEFAULT 'personal',
  "spaceId" TEXT NOT NULL,
  "ownerUserId" TEXT NOT NULL,
  "botId" UUID,
  "ownershipEpoch" INTEGER NOT NULL DEFAULT 0,
  "runId" UUID,
  "capability" TEXT NOT NULL,
  "runtimeEngine" TEXT NOT NULL DEFAULT 'pi',
  "adapterId" TEXT,
  "usageStatus" TEXT NOT NULL,
  "inputTokens" INTEGER,
  "cachedInputTokens" INTEGER,
  "outputTokens" INTEGER,
  "reasoningTokens" INTEGER,
  "mediaUnits" JSONB,
  "costBearer" JSONB,
  "sideEffectPending" BOOLEAN NOT NULL DEFAULT false,
  "reportedToHubAt" TIMESTAMP(3),
  "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "outcomego_model_usage_record_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "outcomego_model_usage_record_botId_fkey" FOREIGN KEY ("botId") REFERENCES "outcomego_bot"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "outcomego_model_usage_record_runId_fkey" FOREIGN KEY ("runId") REFERENCES "outcomego_run"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "outcomego_model_usage_record_invocationId_key" ON "outcomego_model_usage_record"("invocationId");
CREATE INDEX IF NOT EXISTS "outcomego_model_usage_space_owner_occurred_idx" ON "outcomego_model_usage_record"("spaceMode", "spaceId", "ownerUserId", "occurredAt");
CREATE INDEX IF NOT EXISTS "outcomego_model_usage_bot_epoch_occurred_idx" ON "outcomego_model_usage_record"("botId", "ownershipEpoch", "occurredAt");
CREATE INDEX IF NOT EXISTS "outcomego_model_usage_hub_sync_idx" ON "outcomego_model_usage_record"("spaceMode", "reportedToHubAt", "occurredAt");
CREATE INDEX IF NOT EXISTS "outcomego_model_usage_run_id_idx" ON "outcomego_model_usage_record"("runId");

CREATE TABLE IF NOT EXISTS "outcomego_run_side_effect_record" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "actionId" TEXT NOT NULL,
  "runId" UUID NOT NULL,
  "botId" UUID,
  "computerId" UUID,
  "actionType" TEXT NOT NULL,
  "classification" TEXT NOT NULL DEFAULT 'external_side_effect',
  "targetSummary" TEXT NOT NULL DEFAULT '',
  "externalRef" TEXT,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "verificationDecision" TEXT,
  "verifiedByUserId" TEXT,
  "verifiedAt" TIMESTAMP(3),
  "initiatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolvedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "outcomego_run_side_effect_record_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "outcomego_run_side_effect_record_runId_fkey" FOREIGN KEY ("runId") REFERENCES "outcomego_run"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "outcomego_run_side_effect_record_botId_fkey" FOREIGN KEY ("botId") REFERENCES "outcomego_bot"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "outcomego_run_side_effect_record_actionId_key" ON "outcomego_run_side_effect_record"("actionId");
CREATE INDEX IF NOT EXISTS "outcomego_run_side_effect_run_status_idx" ON "outcomego_run_side_effect_record"("runId", "status");
CREATE INDEX IF NOT EXISTS "outcomego_run_side_effect_bot_status_idx" ON "outcomego_run_side_effect_record"("botId", "status");

CREATE TABLE IF NOT EXISTS "outcomego_bot_handover_record" (
  "handoverId" UUID NOT NULL,
  "botId" UUID NOT NULL,
  "enterpriseId" TEXT NOT NULL,
  "direction" TEXT NOT NULL,
  "triggerType" TEXT NOT NULL DEFAULT 'scheduled_offboarding',
  "sourceOwnerUserId" TEXT NOT NULL,
  "targetOwnerUserId" TEXT NOT NULL,
  "sourceEpoch" INTEGER NOT NULL,
  "targetEpoch" INTEGER NOT NULL,
  "status" TEXT NOT NULL,
  "idempotencyKey" TEXT,
  "bundleSha256" TEXT,
  "uncertainSideEffects" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "failureReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completedAt" TIMESTAMP(3),
  CONSTRAINT "outcomego_bot_handover_record_pkey" PRIMARY KEY ("handoverId")
);
CREATE UNIQUE INDEX IF NOT EXISTS "outcomego_bot_handover_record_idempotencyKey_key" ON "outcomego_bot_handover_record"("idempotencyKey");
CREATE INDEX IF NOT EXISTS "outcomego_bot_handover_bot_dir_status_idx" ON "outcomego_bot_handover_record"("botId", "direction", "status");
CREATE INDEX IF NOT EXISTS "outcomego_bot_handover_enterprise_status_idx" ON "outcomego_bot_handover_record"("enterpriseId", "status", "createdAt");

CREATE TABLE IF NOT EXISTS "outcomego_host_machine_grant" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "machineId" TEXT NOT NULL,
  "ownerUserId" TEXT NOT NULL,
  "scopeType" TEXT NOT NULL,
  "scopeId" TEXT NOT NULL,
  "allowedCapabilities" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "allowBrowserEgress" BOOLEAN NOT NULL DEFAULT false,
  "expiresAt" TIMESTAMP(3),
  "revokedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "outcomego_host_machine_grant_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "outcomego_host_machine_grant_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES "outcomego_host_machine"("machineId") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "outcomego_host_machine_grant_machine_owner_idx" ON "outcomego_host_machine_grant"("machineId", "ownerUserId", "revokedAt");
CREATE INDEX IF NOT EXISTS "outcomego_host_machine_grant_scope_idx" ON "outcomego_host_machine_grant"("scopeType", "scopeId", "revokedAt");

CREATE TABLE IF NOT EXISTS "outcomego_enterprise_channel_binding" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "channelId" UUID NOT NULL,
  "enterpriseId" TEXT NOT NULL,
  "hubChannelId" TEXT NOT NULL,
  "projectId" TEXT,
  "lastSyncedSequence" BIGINT NOT NULL DEFAULT 0,
  "historyVisibleFromSeq" BIGINT NOT NULL DEFAULT 0,
  "memberRole" TEXT NOT NULL DEFAULT 'member',
  "permissions" JSONB NOT NULL DEFAULT '{}'::jsonb,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "outcomego_enterprise_channel_binding_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "outcomego_enterprise_channel_binding_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "outcomego_channel"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "outcomego_enterprise_channel_binding_channelId_key" ON "outcomego_enterprise_channel_binding"("channelId");
CREATE UNIQUE INDEX IF NOT EXISTS "outcomego_enterprise_channel_binding_hubChannelId_key" ON "outcomego_enterprise_channel_binding"("hubChannelId");
CREATE INDEX IF NOT EXISTS "outcomego_enterprise_channel_binding_ent_proj_idx" ON "outcomego_enterprise_channel_binding"("enterpriseId", "projectId");

CREATE TABLE IF NOT EXISTS "outcomego_enterprise_delegation" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "hubDelegationId" TEXT NOT NULL,
  "direction" TEXT NOT NULL,
  "enterpriseId" TEXT NOT NULL,
  "outcomeId" UUID,
  "workItemId" UUID,
  "contractRevisionId" UUID,
  "originInitiatorUserId" TEXT NOT NULL,
  "originOutcomeRef" TEXT NOT NULL,
  "originScopeCeiling" JSONB NOT NULL,
  "parentDelegationId" TEXT,
  "senderUserId" TEXT NOT NULL,
  "assigneeUserId" TEXT NOT NULL,
  "executorBotId" UUID,
  "costCenterOrProject" TEXT NOT NULL,
  "purpose" TEXT NOT NULL,
  "scope" JSONB NOT NULL,
  "expectedDeliverable" TEXT NOT NULL,
  "acceptanceCriteria" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "dueAt" TIMESTAMP(3),
  "status" TEXT NOT NULL DEFAULT 'pending_acceptance',
  "acceptanceLockVersion" INTEGER NOT NULL DEFAULT 0,
  "reworkRound" INTEGER NOT NULL DEFAULT 0,
  "latestDeliveryVersion" INTEGER NOT NULL DEFAULT 0,
  "needsVerification" BOOLEAN NOT NULL DEFAULT false,
  "lateReceiptNotices" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "idempotencyKey" TEXT NOT NULL,
  "revocationReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "outcomego_enterprise_delegation_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "outcomego_enterprise_delegation_outcomeId_fkey" FOREIGN KEY ("outcomeId") REFERENCES "outcomego_outcome"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "outcomego_enterprise_delegation_workItemId_fkey" FOREIGN KEY ("workItemId") REFERENCES "outcomego_outcome_work_item"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "outcomego_enterprise_delegation_idempotencyKey_key" ON "outcomego_enterprise_delegation"("idempotencyKey");
CREATE UNIQUE INDEX IF NOT EXISTS "outcomego_enterprise_delegation_dir_hub_id_key" ON "outcomego_enterprise_delegation"("direction", "hubDelegationId");
CREATE INDEX IF NOT EXISTS "outcomego_enterprise_delegation_ent_dir_status_idx" ON "outcomego_enterprise_delegation"("enterpriseId", "direction", "status");
CREATE INDEX IF NOT EXISTS "outcomego_enterprise_delegation_outcome_id_idx" ON "outcomego_enterprise_delegation"("outcomeId");
CREATE INDEX IF NOT EXISTS "outcomego_enterprise_delegation_work_item_id_idx" ON "outcomego_enterprise_delegation"("workItemId");
CREATE INDEX IF NOT EXISTS "outcomego_enterprise_delegation_assignee_status_idx" ON "outcomego_enterprise_delegation"("assigneeUserId", "status");

CREATE TABLE IF NOT EXISTS "outcomego_enterprise_delegation_auto_accept_rule" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "enterpriseId" TEXT NOT NULL,
  "ownerUserId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "hubRuleId" TEXT,
  "allowedSenderUserIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "allowedProjectIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "maxRiskLevel" TEXT NOT NULL DEFAULT 'low',
  "executorBotId" UUID,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "expiresAt" TIMESTAMP(3),
  "matchCount" INTEGER NOT NULL DEFAULT 0,
  "lastMatchedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "outcomego_enterprise_delegation_auto_accept_rule_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "outcomego_enterprise_delegation_auto_accept_rule_hubRuleId_key" ON "outcomego_enterprise_delegation_auto_accept_rule"("hubRuleId");
CREATE INDEX IF NOT EXISTS "outcomego_ent_delegation_auto_accept_owner_enabled_idx" ON "outcomego_enterprise_delegation_auto_accept_rule"("enterpriseId", "ownerUserId", "enabled");

CREATE TABLE IF NOT EXISTS "outcomego_enterprise_collab_inbox_event" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "hubEventId" TEXT NOT NULL,
  "enterpriseId" TEXT NOT NULL,
  "eventType" TEXT NOT NULL,
  "hubDelegationId" TEXT,
  "hubChannelId" TEXT,
  "payload" JSONB NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'processed',
  "processedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "outcomego_enterprise_collab_inbox_event_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "outcomego_enterprise_collab_inbox_event_hubEventId_key" ON "outcomego_enterprise_collab_inbox_event"("hubEventId");
CREATE INDEX IF NOT EXISTS "outcomego_ent_collab_inbox_ent_type_idx" ON "outcomego_enterprise_collab_inbox_event"("enterpriseId", "eventType", "createdAt");
CREATE INDEX IF NOT EXISTS "outcomego_ent_collab_inbox_delegation_idx" ON "outcomego_enterprise_collab_inbox_event"("hubDelegationId");

CREATE TABLE IF NOT EXISTS "outcomego_outcome_handover_manifest" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "outcomeId" UUID NOT NULL,
  "enterpriseId" TEXT NOT NULL,
  "outcomeRef" TEXT NOT NULL,
  "ownerUserId" TEXT NOT NULL,
  "manifestRevision" INTEGER NOT NULL DEFAULT 1,
  "payload" JSONB NOT NULL,
  "contentHash" TEXT NOT NULL,
  "syncStatus" TEXT NOT NULL DEFAULT 'pending',
  "lastSyncedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "outcomego_outcome_handover_manifest_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "outcomego_outcome_handover_manifest_outcomeId_fkey" FOREIGN KEY ("outcomeId") REFERENCES "outcomego_outcome"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "outcomego_outcome_handover_manifest_outcomeId_key" ON "outcomego_outcome_handover_manifest"("outcomeId");
CREATE UNIQUE INDEX IF NOT EXISTS "outcomego_outcome_handover_manifest_outcomeRef_key" ON "outcomego_outcome_handover_manifest"("outcomeRef");
CREATE INDEX IF NOT EXISTS "outcomego_outcome_handover_manifest_sync_idx" ON "outcomego_outcome_handover_manifest"("enterpriseId", "syncStatus", "updatedAt");

CREATE TABLE IF NOT EXISTS "outcomego_enterprise_collab_outbox" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "deliveryKey" TEXT NOT NULL,
  "enterpriseId" TEXT NOT NULL,
  "topic" TEXT NOT NULL,
  "entityId" TEXT,
  "payload" JSONB NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "deliveredAt" TIMESTAMP(3),
  "error" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "outcomego_enterprise_collab_outbox_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "outcomego_enterprise_collab_outbox_deliveryKey_key" ON "outcomego_enterprise_collab_outbox"("deliveryKey");
CREATE INDEX IF NOT EXISTS "outcomego_ent_collab_outbox_status_avail_idx" ON "outcomego_enterprise_collab_outbox"("status", "availableAt");
CREATE INDEX IF NOT EXISTS "outcomego_ent_collab_outbox_ent_topic_status_idx" ON "outcomego_enterprise_collab_outbox"("enterpriseId", "topic", "status");

CREATE TABLE IF NOT EXISTS "outcomego_template_provenance" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "entityType" TEXT NOT NULL,
  "entityId" UUID NOT NULL,
  "spaceId" TEXT NOT NULL,
  "templateId" TEXT NOT NULL,
  "templateVersion" TEXT NOT NULL,
  "policyVersion" TEXT NOT NULL DEFAULT '1',
  "policyStatus" TEXT NOT NULL DEFAULT 'active',
  "reauthSummary" JSONB NOT NULL DEFAULT '{}'::jsonb,
  "lastCheckedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "outcomego_template_provenance_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "outcomego_template_provenance_entity_key" ON "outcomego_template_provenance"("entityType", "entityId");
CREATE INDEX IF NOT EXISTS "outcomego_template_provenance_space_template_idx" ON "outcomego_template_provenance"("spaceId", "templateId", "templateVersion");
CREATE INDEX IF NOT EXISTS "outcomego_template_provenance_space_policy_status_idx" ON "outcomego_template_provenance"("spaceId", "policyStatus");
