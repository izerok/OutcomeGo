-- Add device kind and hardware fingerprint for cross-build/reinstall device deduplication.
ALTER TABLE "outcomego_host_machine"
  ADD COLUMN IF NOT EXISTS "deviceKind" TEXT NOT NULL DEFAULT 'desktop',
  ADD COLUMN IF NOT EXISTS "hardwareFingerprint" TEXT;

CREATE INDEX IF NOT EXISTS "outcomego_host_machine_hardware_fingerprint_idx"
  ON "outcomego_host_machine" ("hardwareFingerprint");
