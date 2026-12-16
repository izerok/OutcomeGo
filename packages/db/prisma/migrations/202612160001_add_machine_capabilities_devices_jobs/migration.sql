-- Execution-node capability reports, offline job queue and device audit log.
ALTER TABLE "outcomego_host_machine" ADD COLUMN "platform" TEXT;
ALTER TABLE "outcomego_host_machine" ADD COLUMN "shellKind" TEXT;
ALTER TABLE "outcomego_host_machine" ADD COLUMN "appVersion" TEXT;
ALTER TABLE "outcomego_host_machine" ADD COLUMN "capabilities" JSONB;
ALTER TABLE "outcomego_host_machine" ADD COLUMN "capabilitiesUpdatedAt" TIMESTAMP(3);
ALTER TABLE "outcomego_host_machine" ADD COLUMN "revokedAt" TIMESTAMP(3);

CREATE TABLE "outcomego_host_machine_job" (
    "id" UUID NOT NULL,
    "machineId" TEXT NOT NULL,
    "botId" UUID,
    "kind" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "requiredCapability" TEXT,
    "idempotencyKey" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "humanLabel" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "dispatchedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "result" JSONB,
    "error" TEXT,
    CONSTRAINT "outcomego_host_machine_job_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "outcomego_host_machine_job_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES "outcomego_host_machine"("machineId") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "outcomego_host_machine_job_idempotency_key_key" ON "outcomego_host_machine_job"("idempotencyKey");
CREATE INDEX "outcomego_host_machine_job_machine_status_created_idx" ON "outcomego_host_machine_job"("machineId", "status", "createdAt");
CREATE INDEX "outcomego_host_machine_job_status_expires_idx" ON "outcomego_host_machine_job"("status", "expiresAt");

CREATE TABLE "outcomego_device_audit_log" (
    "id" UUID NOT NULL,
    "action" TEXT NOT NULL,
    "targetKind" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "detail" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "outcomego_device_audit_log_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "outcomego_device_audit_log_action_created_idx" ON "outcomego_device_audit_log"("action", "createdAt");
CREATE INDEX "outcomego_device_audit_log_target_idx" ON "outcomego_device_audit_log"("targetKind", "targetId");

-- Owner rename wins over node label reports; job payload/result retention.
ALTER TABLE "outcomego_host_machine" ADD COLUMN "labelOverridden" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "outcomego_host_machine_job" ADD COLUMN "clearedAt" TIMESTAMP(3);
