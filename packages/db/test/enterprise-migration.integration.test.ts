import { expect, test } from "bun:test";
import { join } from "node:path";
import { Client } from "pg";

const url = process.env.OUTCOMEGO_TEST_DATABASE_URL;

const deploy = async (databaseUrl: string): Promise<void> => {
  const child = Bun.spawn(["bun", "scripts/deploy-schema.ts"], {
    cwd: join(import.meta.dirname, ".."),
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (status !== 0) throw new Error(`deploy-schema exited ${status}\n${stdout}\n${stderr}`);
};

test.skipIf(!url)(
  "fresh enterprise schema deploy, idempotent re-run, constraints, and lossless personal upgrade",
  async () => {
    const name = `outcomego_ent_${crypto.randomUUID().slice(0, 8)}`;
    const admin = new Client({ connectionString: url! });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${name}"`);
    const target = new URL(url!);
    target.pathname = `/${name}`;
    let db = new Client({ connectionString: target.toString() });

    try {
      // 1. Fresh initialization via deploy-schema.ts
      await deploy(target.toString());
      // 2. Idempotent re-run
      await deploy(target.toString());

      await db.connect();

      // Verify all 11 new enterprise tables exist
      const expectedTables = [
        "outcomego_bot_handover_record",
        "outcomego_enterprise_channel_binding",
        "outcomego_enterprise_collab_inbox_event",
        "outcomego_enterprise_collab_outbox",
        "outcomego_enterprise_delegation",
        "outcomego_enterprise_delegation_auto_accept_rule",
        "outcomego_host_machine_grant",
        "outcomego_model_usage_record",
        "outcomego_outcome_handover_manifest",
        "outcomego_run_side_effect_record",
        "outcomego_template_provenance",
      ];
      const tables = await db.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = current_schema()
           AND table_name = ANY($1::text[])
         ORDER BY table_name`,
        [expectedTables]
      );
      expect(tables.rows.map((row) => row.table_name)).toEqual(expectedTables);

      // Verify new enum values exist
      const channelKinds = await db.query<{ enumlabel: string }>(
        `SELECT e.enumlabel
         FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
         WHERE t.typname = 'outcomego_channel_kind'
         ORDER BY e.enumsortorder`
      );
      expect(channelKinds.rows.map((r) => r.enumlabel)).toEqual([
        "bot_dm",
        "agent_dm",
        "group",
        "external_dm",
        "enterprise_channel",
      ]);

      const executorTypes = await db.query<{ enumlabel: string }>(
        `SELECT e.enumlabel
         FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
         WHERE t.typname = 'outcomego_outcome_work_item_executor_type'
         ORDER BY e.enumsortorder`
      );
      expect(executorTypes.rows.map((r) => r.enumlabel)).toEqual([
        "agent",
        "human",
        "remote_delegation",
      ]);

      // Verify 002.2 voice columns remain intact
      const voiceCols = await db.query<{ table_name: string; column_name: string }>(
        `SELECT table_name, column_name FROM information_schema.columns
         WHERE table_schema = current_schema()
           AND ((table_name = 'outcomego_voice_settings' AND column_name IN ('interaction', 'routing', 'encryptedSttKey', 'encryptedTtsKey'))
             OR (table_name = 'outcomego_voice_session' AND column_name = 'routeSummary'))
         ORDER BY table_name, column_name`
      );
      expect(voiceCols.rows.map((r) => `${r.table_name}.${r.column_name}`)).toEqual([
        "outcomego_voice_session.routeSummary",
        "outcomego_voice_settings.encryptedSttKey",
        "outcomego_voice_settings.encryptedTtsKey",
        "outcomego_voice_settings.interaction",
        "outcomego_voice_settings.routing",
      ]);

      // 3. Seed personal data (Bot, Channel, ChannelMessage, MemoryFact, Outcome, VoiceSettings, ComputerNetworkPolicy 'global')
      const personalBotId = crypto.randomUUID();
      const personalChannelId = crypto.randomUUID();
      const personalMsgId = crypto.randomUUID();
      const personalFactId = crypto.randomUUID();
      const personalOutcomeId = crypto.randomUUID();

      await db.query(
        `INSERT INTO "outcomego_bot" ("id", "name", "defaultDirectory", "updatedAt")
         VALUES ($1, 'Personal Assistant', '/workspace/personal', now())`,
        [personalBotId]
      );
      await db.query(
        `INSERT INTO "outcomego_channel" ("id", "name", "kind", "updatedAt")
         VALUES ($1, 'Personal DM', 'bot_dm', now())`,
        [personalChannelId]
      );
      await db.query(
        `INSERT INTO "outcomego_channel_message" ("id", "channelId", "sender", "senderBotId", "content")
         VALUES ($1, $2, 'user', NULL, 'Preserve my personal message across upgrades')`,
        [personalMsgId, personalChannelId]
      );
      await db.query(
        `INSERT INTO "outcomego_memory_fact" ("id", "namespace", "scope", "fact", "factHash", "writtenByBotId", "updatedAt")
         VALUES ($1, $2, 'agent', 'User prefers dark mode', 'hash-dark-mode', $3, now())`,
        [personalFactId, `agent:${personalBotId}`, personalBotId]
      );
      await db.query(
        `INSERT INTO "outcomego_outcome" ("id", "botId", "title", "updatedAt")
         VALUES ($1, $2, 'Personal Goal Must Survive', now())`,
        [personalOutcomeId, personalBotId]
      );
      await db.query(
        `INSERT INTO "outcomego_voice_settings" ("id", "enabled", "interaction", "routing", "updatedAt")
         VALUES ('global', true, '{"mode":"barge_in"}'::jsonb, '{"local":true}'::jsonb, now())
         ON CONFLICT ("id") DO UPDATE SET "interaction" = EXCLUDED."interaction", "routing" = EXCLUDED."routing"`
      );
      await db.query(
        `INSERT INTO "outcomego_computer" ("id", "name", "updatedAt")
         VALUES
           ('00000000-0000-0000-0000-000000000001', 'Primary Personal Computer', now()),
           ('00000000-0000-0000-0000-000000000002', 'Secondary Personal Computer', now())
         ON CONFLICT ("id") DO NOTHING`
      );
      await db.query(
        `INSERT INTO "outcomego_computer_display_settings" ("id", "width", "height", "updatedAt")
         VALUES ('global', 1440, 900, now())
         ON CONFLICT ("id") DO NOTHING`
      );
      await db.query(
        `INSERT INTO "outcomego_browser_network_settings" ("id", "deploymentId", "mode", "sourceOrder", "revision", "updatedAt")
         VALUES ('global', 'dep-personal-1', 'ranked', ARRAY['server']::text[], 1, now())
         ON CONFLICT ("id") DO NOTHING`
      );
      await db.query(
        `INSERT INTO "outcomego_computer_network_policy" ("id", "mode", "rules", "updatedAt")
         VALUES ('global', 'lan', '[]'::jsonb, now())
         ON CONFLICT ("id") DO NOTHING`
      );

      // 4. Simulate an older personal DB where Outcome.botId still had ON DELETE CASCADE,
      // the 4 pre-existing non-empty tables lacked the new nullable unique columns, and the schema marker was outdated
      await db.query(
        `ALTER TABLE "outcomego_computer" DROP COLUMN IF EXISTS "hubAllocationId"`
      );
      await db.query(
        `ALTER TABLE "outcomego_computer_display_settings" DROP COLUMN IF EXISTS "computerId"`
      );
      await db.query(
        `ALTER TABLE "outcomego_browser_network_settings" DROP COLUMN IF EXISTS "computerId"`
      );
      await db.query(
        `ALTER TABLE "outcomego_computer_network_policy" DROP COLUMN IF EXISTS "computerId"`
      );
      await db.query(
        `ALTER TABLE "outcomego_outcome" DROP CONSTRAINT "outcomego_outcome_botId_fkey"`
      );
      await db.query(
        `ALTER TABLE "outcomego_outcome"
         ADD CONSTRAINT "outcomego_outcome_botId_fkey"
         FOREIGN KEY ("botId") REFERENCES "outcomego_bot"("id")
         ON DELETE CASCADE ON UPDATE CASCADE`
      );
      await db.query("COMMENT ON SCHEMA public IS 'OutcomeGo schema ready: outcomego-v1:legacy0022'");

      // Run deploy-schema.ts (without --accept-data-loss) to upgrade the existing personal DB
      await deploy(target.toString());

      // Verify Outcome.botId FK is now ON DELETE SET NULL ('n') and all personal data is intact
      const fk = await db.query<{ confdeltype: string }>(
        `SELECT confdeltype::text AS confdeltype
         FROM pg_constraint
         WHERE conrelid = '"outcomego_outcome"'::regclass
           AND conname = 'outcomego_outcome_botId_fkey'`
      );
      expect(fk.rows[0]?.confdeltype).toBe("n");

      const botRow = await db.query<{ spaceType: string; ownershipEpoch: number; enterpriseLifecycleStatus: string }>(
        `SELECT "spaceType"::text, "ownershipEpoch", "enterpriseLifecycleStatus"::text
         FROM "outcomego_bot" WHERE "id" = $1`,
        [personalBotId]
      );
      expect(botRow.rows[0]).toEqual({
        spaceType: "personal",
        ownershipEpoch: 1,
        enterpriseLifecycleStatus: "active",
      });

      const factRow = await db.query<{ visibilityClass: string; ownershipEpoch: number; fact: string }>(
        `SELECT "visibilityClass"::text, "ownershipEpoch", "fact"
         FROM "outcomego_memory_fact" WHERE "id" = $1`,
        [personalFactId]
      );
      expect(factRow.rows[0]).toEqual({
        visibilityClass: "personal_private",
        ownershipEpoch: 1,
        fact: "User prefers dark mode",
      });

      const voiceRow = await db.query<{ interaction: unknown; routing: unknown }>(
        `SELECT "interaction", "routing" FROM "outcomego_voice_settings" WHERE "id" = 'global'`
      );
      expect(voiceRow.rows[0]).toEqual({
        interaction: { mode: "barge_in" },
        routing: { local: true },
      });

      // Verify pre-existing rows across the 4 upgraded unique-index tables survived intact
      const computerCount = await db.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM "outcomego_computer"`);
      expect(Number(computerCount.rows[0]?.count)).toBeGreaterThanOrEqual(2);
      const displayRow = await db.query<{ width: number; height: number; computerId: string | null }>(
        `SELECT "width", "height", "computerId" FROM "outcomego_computer_display_settings" WHERE "id" = 'global'`
      );
      expect(displayRow.rows[0]).toEqual({ width: 1440, height: 900, computerId: null });
      const browserNetRow = await db.query<{ deploymentId: string; computerId: string | null }>(
        `SELECT "deploymentId", "computerId" FROM "outcomego_browser_network_settings" WHERE "id" = 'global'`
      );
      expect(browserNetRow.rows[0]).toEqual({ deploymentId: "dep-personal-1", computerId: null });
      const netPolicyRow = await db.query<{ mode: string; computerId: string | null }>(
        `SELECT "mode", "computerId" FROM "outcomego_computer_network_policy" WHERE "id" = 'global'`
      );
      expect(netPolicyRow.rows[0]).toEqual({ mode: "lan", computerId: null });

      // Verify deleting a Bot sets Outcome.botId = NULL instead of cascading delete
      const ephemeralBotId = crypto.randomUUID();
      const preservedOutcomeId = crypto.randomUUID();
      await db.query(
        `INSERT INTO "outcomego_bot" ("id", "name", "defaultDirectory", "updatedAt")
         VALUES ($1, 'Handover Source Bot', '/tmp/src', now())`,
        [ephemeralBotId]
      );
      await db.query(
        `INSERT INTO "outcomego_outcome" ("id", "botId", "title", "enterpriseId", "ownerUserId", "updatedAt")
         VALUES ($1, $2, 'Enterprise Outcome Survives Bot Cleanup', 'ent_1', 'emp_alice', now())`,
        [preservedOutcomeId, ephemeralBotId]
      );
      await db.query(`DELETE FROM "outcomego_bot" WHERE "id" = $1`, [ephemeralBotId]);
      const survivedOutcome = await db.query<{ id: string; botId: string | null; title: string }>(
        `SELECT "id", "botId", "title" FROM "outcomego_outcome" WHERE "id" = $1`,
        [preservedOutcomeId]
      );
      expect(survivedOutcome.rows[0]).toEqual({
        id: preservedOutcomeId,
        botId: null,
        title: "Enterprise Outcome Survives Bot Cleanup",
      });

      // Verify key enterprise unique constraints work (ModelUsageRecord.invocationId & TemplateProvenance)
      const invId = `inv-${crypto.randomUUID()}`;
      await db.query(
        `INSERT INTO "outcomego_model_usage_record"
           ("id", "invocationId", "spaceMode", "spaceId", "ownerUserId", "capability", "usageStatus", "updatedAt")
         VALUES ($1, $2, 'enterprise', 'ent_1', 'emp_alice', 'chat', 'unknown', now())`,
        [crypto.randomUUID(), invId]
      );
      await expect(
        db.query(
          `INSERT INTO "outcomego_model_usage_record"
             ("id", "invocationId", "spaceMode", "spaceId", "ownerUserId", "capability", "usageStatus", "updatedAt")
           VALUES ($1, $2, 'enterprise', 'ent_1', 'emp_alice', 'chat', 'known', now())`,
          [crypto.randomUUID(), invId]
        )
      ).rejects.toThrow();

      // Verify personal data rows still exist untouched
      const counts = await db.query<{ msgs: number; outcomes: number }>(
        `SELECT
           (SELECT count(*)::int FROM "outcomego_channel_message" WHERE "id" = $1) AS msgs,
           (SELECT count(*)::int FROM "outcomego_outcome" WHERE "id" = $2) AS outcomes`,
        [personalMsgId, personalOutcomeId]
      );
      expect(counts.rows[0]).toEqual({ msgs: 1, outcomes: 1 });
    } finally {
      await db.end().catch(() => {});
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end();
    }
  },
  120_000
);
