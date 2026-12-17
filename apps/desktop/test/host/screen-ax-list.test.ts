import { expect, test } from "bun:test";
import { ScreenController } from "../../src/main/host/screen/controller";
import { FakeScreenBackend } from "../../src/main/host/screen/fake-backend";

test("AX list scales display-relative centers, bounds metadata and omits secure content", async () => {
  const backend = new FakeScreenBackend();
  backend.displayList[0]!.bounds.x = -2560;
  const controller = new ScreenController({ backend, machineId: "mac", getLabel: () => "Mac" });
  const button = {
    idx: 42, role: "AXButton", title: "⭐".repeat(100), x: -1280, y: 720,
    width: 100, height: 40, secure: false, value: "secret",
  };
  backend.axListResult = {
    appName: "App", pid: 21, items: [
      { ...button, width: 0 }, { ...button, x: 5 }, button,
      { ...button, role: "AXTextField", secure: true, title: "secret", identifier: "secret", y: 200 },
      { ...button, role: "AXSecureTextField", x: -1500, y: 200, title: "secret" },
      ...Array.from({ length: 52 }, () => button),
    ],
  };
  const result = await controller.listAccessibilityControls({ maxItems: 100 });
  expect(result.items).toHaveLength(40);
  expect(result.frame).toEqual({ display: 0, width: 1280, height: 720 });
  expect(result.items[0]).toEqual({
    idx: 0, role: "AXSecureTextField", secure: true, x: 530, y: 100, width: 50, height: 20,
  });
  expect(result.items[1]?.secure).toBe(true);
  expect(result.items[2]).toMatchObject({ x: 640, y: 360, title: "⭐".repeat(60) });
  expect(JSON.stringify(result)).not.toContain("secret");
  expect((await controller.listAccessibilityControls({ maxItems: 1 })).items).toHaveLength(1);
  expect((await controller.listAccessibilityControls({ maxItems: 0 })).items).toHaveLength(0);
  backend.permissionState.accessibility = false;
  await expect(controller.listAccessibilityControls({})).rejects.toThrow("permission_missing");
  controller.dispose();
});
