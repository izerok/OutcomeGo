-- Spec 021: screen control state a desktop app reports for its Mac
ALTER TABLE "outcomego_host_machine"
  ADD COLUMN IF NOT EXISTS "screenEnabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "screenPermissions" JSONB;
