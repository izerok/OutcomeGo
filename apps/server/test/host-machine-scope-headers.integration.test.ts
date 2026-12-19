import { afterAll, beforeAll, expect, test } from "bun:test";
import { createPrismaClient } from "@outcomego/db";
import { MachineService } from "../src/services/machine-service";
import { HostMachineGrantService } from "../src/services/execution-environment/host-machine-grant-service";

const databaseUrl = process.env.OUTCOMEGO_TEST_DATABASE_URL;
const machineId = "mac-scope-probe-1";
const enterpriseEnv = {
  OUTCOMEGO_SERVER_KIND: "enterprise_employee_instance",
  OUTCOMEGO_ENTERPRISE_ID: "ent_acme_01",
  OUTCOMEGO_ENTERPRISE_NAME: "Acme Corp",
  OUTCOMEGO_HUB_URL: "https://hub.acme.example",
  OUTCOMEGO_INSTANCE_ID: "inst_user_lisi",
  OUTCOMEGO_HUB_INSTANCE_TOKEN: "hub-secret-token",
  OUTCOMEGO_ENTERPRISE_OWNER_USER_ID: "user_lisi",
} as NodeJS.ProcessEnv;

// What `apps/server/src/main.ts` passes to `assertRoutable` for a request coming from
// `apps/computer` `hostFetch`, which sends only `authorization` and `content-type`.
const computerRequestScope = {
  ownerUserId: null,
  scopeType: undefined,
  scopeId: null,
  capability: "capabilities",
} as const;

test.skipIf(!databaseUrl)("enterprise space: a relay call without scope headers is rejected even when a matching grant exists", async () => {
  const prisma = createPrismaClient(databaseUrl!);
  try {
    await prisma.hostMachineGrant.deleteMany({ where: { machineId } });
    await prisma.hostMachine.deleteMany({ where: { machineId } });
    await prisma.hostMachine.create({ data: { machineId, label: "Probe Mac", transport: "relay", enabled: true } });
    const guard = new HostMachineGrantService(prisma, { env: () => enterpriseEnv });
    const machines = new MachineService(prisma, "fixture", fetch, undefined, true);
    machines.setGrantGuard(guard);

    // No grant at all.
    await expect(machines.assertRoutable(machineId, computerRequestScope)).rejects.toMatchObject({ code: "env_host_machine_unauthorized" });

    // A bot-scoped grant that allows the capability exists, but the request carries no scope.
    await guard.createGrant({
      machineId,
      ownerUserId: "user_lisi",
      scopeType: "bot",
      scopeId: "bot-1",
      allowedCapabilities: ["capabilities"],
      allowBrowserEgress: false,
    } as never);
    await expect(machines.assertRoutable(machineId, computerRequestScope)).rejects.toMatchObject({ code: "env_host_machine_unauthorized" });

    // The same grant works as soon as the scope is present, so the gap is the missing headers.
    await expect(
      machines.assertRoutable(machineId, { ownerUserId: "user_lisi", scopeType: "bot", scopeId: "bot-1", capability: "capabilities" })
    ).resolves.toBeUndefined();
  } finally {
    await prisma.hostMachineGrant.deleteMany({ where: { machineId } });
    await prisma.hostMachine.deleteMany({ where: { machineId } });
    await prisma.$disconnect();
  }
});
