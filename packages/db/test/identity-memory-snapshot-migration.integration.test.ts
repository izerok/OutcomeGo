import { expect, test } from "bun:test";
import { join } from "node:path";
import { Client } from "pg";

const url = process.env.OUTCOMEGO_TEST_DATABASE_URL;
const dbDirectory = join(import.meta.dir, "..");
const migrationDirectory = join(dbDirectory, "prisma/migrations/202612040001_add_identity_revision_and_memory_snapshot");
const enterpriseFoundationMigration = join(
  dbDirectory,
  "prisma/migrations/202612150002_enterprise_foundation/migration.sql"
);
const newTables = new Set(["outcomego_bot_identity_revision", "outcomego_bot_memory_snapshot"]);

async function deploy(databaseUrl: string) {
  const child = Bun.spawn(["bun", "scripts/deploy-schema.ts"], {
    cwd: dbDirectory,
    env: { ...Bun.env, DATABASE_URL: databaseUrl },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(status, `${stdout}\n${stderr}`).toBe(0);
}

const publicColumns = (client: Client) => client.query<{ table_name: string }>(`
  SELECT table_name, column_name, data_type, is_nullable, column_default
  FROM information_schema.columns WHERE table_schema = current_schema()
  ORDER BY table_name, column_name
`).then((result) => result.rows);

test.skipIf(!url)("identity and memory tables upgrade and roll back without changing existing bot data", async () => {
  const name = `outcomego_identity_${crypto.randomUUID().slice(0, 8)}`;
  const admin = new Client({ connectionString: url! });
  await admin.connect();
  const target = new URL(url!);
  target.pathname = `/${name}`;
  const database = new Client({ connectionString: target.toString() });

  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    await deploy(target.toString());
    await database.connect();
    const currentColumns = await publicColumns(database);
    const rollback = await Bun.file(join(migrationDirectory, "rollback.sql")).text();
    const migration = await Bun.file(join(migrationDirectory, "migration.sql")).text();
    await database.query(rollback);
    const previousColumns = await publicColumns(database);
    expect(previousColumns).toEqual(currentColumns.filter((column) => !newTables.has(column.table_name)));

    const botId = crypto.randomUUID();
    const existingBot = { name: "Existing robot", instructions: "Existing identity", defaultDirectory: "/workspace" };
    await database.query(`
      INSERT INTO "outcomego_bot" (id, name, instructions, "defaultDirectory", "updatedAt")
      VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
    `, [botId, existingBot.name, existingBot.instructions, existingBot.defaultDirectory]);
    const readBot = () => database.query(`
      SELECT name, instructions, "defaultDirectory" FROM "outcomego_bot" WHERE id = $1
    `, [botId]).then((result) => result.rows);

    await database.query(migration);
    await database.query(migration);
    // Re-apply the additive 017.4 columns on these two tables after rolling back and recreating them.
    const enterpriseMigration = await Bun.file(enterpriseFoundationMigration).text();
    await database.query(enterpriseMigration);
    expect(await publicColumns(database)).toEqual(currentColumns);
    expect(await readBot()).toEqual([existingBot]);

    await database.query(`
      INSERT INTO "outcomego_bot_identity_revision" (id, "botId", content, source)
      VALUES ($1, $2, 'Identity', 'baseline')
    `, [crypto.randomUUID(), botId]);
    const addSnapshot = () => database.query(`
      INSERT INTO "outcomego_bot_memory_snapshot"
        (id, "botId", seq, source, "factCount", facts, changes, "updatedAt")
      VALUES ($1, $2, 1, 'baseline', 0, '[]', '[]', CURRENT_TIMESTAMP)
      RETURNING kind
    `, [crypto.randomUUID(), botId]);
    expect((await addSnapshot()).rows).toEqual([{ kind: "rolling" }]);
    await expect(addSnapshot()).rejects.toMatchObject({ code: "23505" });

    await database.query('DELETE FROM "outcomego_bot" WHERE id = $1', [botId]);
    for (const table of newTables) {
      expect((await database.query(`SELECT id FROM "${table}"`)).rows).toEqual([]);
    }

    await database.query(rollback);
    expect(await publicColumns(database)).toEqual(previousColumns);
    await database.query("COMMENT ON SCHEMA public IS 'OutcomeGo schema ready: outcomego-v1:previous'");
    await deploy(target.toString());
    expect(await publicColumns(database)).toEqual(currentColumns);
  } finally {
    await database.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.end();
  }
}, 120_000);
