import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmod, chown, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BotAgentStore } from "../src/bot-agent-store";

// Run as a root supervisor in a disposable Linux container. The production
// supervisor's primary group is the box group (0:1000); a bare-metal root
// supervisor may start with the root group (0:0), which used to leave
// root:root agent directories the server user could not scan.
test.skipIf(process.platform !== "linux" || process.getuid?.() !== 0)(
  "the server UID can scan and remove shared agent files created by the supervisor",
  async () => {
    const root = await mkdtemp("/tmp/agent-permission-qa-");
    await chmod(root, 0o750);
    // The shared agent-data root belongs to the box group in production.
    await chown(root, 0, 1000);
    const store = new BotAgentStore(root);
    const id = "71000000-0000-4000-8000-000000000001";
    const directory = store.agentDirectory(id);
    try {
      await store.openForWake(id);
      await store.closeAgent(id);
      const file = join(directory, "automations", "saved.txt");
      await writeFile(file, "preserved fixture data");
      expect((await stat(directory)).uid).toBe(0);
      expect((await stat(directory)).gid).toBe(1000);
      expect((await stat(directory)).mode & 0o777).toBe(0o770);
      const automations = join(directory, "automations");
      expect((await stat(automations)).gid).toBe(1000);
      // The reported failure: the server user scandirs automations/.
      const scan = spawnSync(
        "bun",
        [
          "-e",
          'const entries = await require("node:fs/promises").readdir(process.argv[1]); if (!entries.includes("saved.txt")) process.exit(2);',
          automations,
        ],
        { uid: 1000, gid: 1000, encoding: "utf8" }
      );
      expect(scan.status).toBe(0);
      expect(scan.stderr).toBe("");
      const result = spawnSync(
        "bun",
        [
          "-e",
          'await require("node:fs/promises").rm(process.argv[1],{recursive:true});',
          directory,
        ],
        {
          uid: 1000,
          gid: 1000,
          encoding: "utf8",
        }
      );
      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      expect(await stat(directory).catch(() => null)).toBeNull();
    } finally {
      await store.closeAll();
      await rm(root, { recursive: true, force: true });
    }
  }
);
