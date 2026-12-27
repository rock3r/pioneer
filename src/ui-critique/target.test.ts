import { describe, expect, it } from "vitest";
import type { CommandRunner } from "./driver.js";
import { critiqueSource, parseTarget, resolveTarget } from "./target.js";

const devices =
  (adb: string, simulators: object[] = []): CommandRunner =>
  async (executable) =>
    Buffer.from(executable === "adb" ? adb : JSON.stringify({ devices: { runtime: simulators } }));

describe("UI critique targets", () => {
  it.each([
    ["android:com.example.app", { kind: "android", app: "com.example.app" }],
    [
      "android:com.example.app@192.168.1.2:4000",
      { kind: "android", app: "com.example.app", device: "192.168.1.2:4000" },
    ],
    ["ios:com.example.App@ABC-1", { kind: "ios", app: "com.example.App", device: "ABC-1" }],
    ["http://localhost:3000/a@b", { kind: "web", url: "http://localhost:3000/a@b" }],
    ["macos:com.example.App", { kind: "macos", app: "com.example.App" }],
    ["macos:/tmp/My App.app", { kind: "macos", app: "/tmp/My App.app" }],
    ["desktop:4312", { kind: "desktop", pid: 4312 }],
    ["desktop:/opt/demo/run", { kind: "desktop", command: "/opt/demo/run" }],
  ])("parses %s", (text, expected) => {
    expect(parseTarget(text)).toEqual(expected);
  });

  it.each([
    "",
    "android:",
    "android:-x",
    "ios:",
    "macos:/tmp/run",
    "desktop:run",
    "desktop:0",
    "ftp://x",
  ])("rejects %j", (text) => {
    expect(() => parseTarget(text)).toThrow(/UI_CRITIQUE_TARGET_INVALID/);
  });

  it("picks the only emulator and never a physical device", async () => {
    const both = "List of devices attached\nR5CX\tdevice\nemulator-5554\tdevice\n";
    const target = parseTarget("android:com.example.app");
    expect(await resolveTarget(target, devices(both))).toMatchObject({ device: "emulator-5554" });
    await expect(
      resolveTarget(target, devices("List of devices attached\nR5CX\tdevice\n")),
    ).rejects.toThrow(/R5CX/);
    const two = `${both}emulator-5556\tdevice\n`;
    await expect(resolveTarget(target, devices(two))).rejects.toThrow(/emulator-5556/);
  });

  it("tells a stopped simulator from a physical iOS device", async () => {
    const listed = [
      { udid: "A", name: "iPhone", state: "Shutdown" },
      { udid: "B", name: "iPad", state: "Booted" },
    ];
    const run = devices("", listed);
    expect(await resolveTarget(parseTarget("ios:app.test"), run)).toMatchObject({ device: "B" });
    await expect(resolveTarget(parseTarget("ios:app.test@A"), run)).rejects.toThrow(/not booted/);
    expect(await resolveTarget(parseTarget("ios:app.test@PHONE"), run)).toMatchObject({
      device: "PHONE",
      physical: true,
    });
  });
});

describe("critique sources", () => {
  const web = parseTarget("http://localhost:1/");

  it("refuses options that no target would use", async () => {
    await expect(critiqueSource([web], { resetData: true })).rejects.toThrow(/--reset-data/);
    await expect(critiqueSource([web], { darkArguments: ["-d"] })).rejects.toThrow(/--dark-arg/);
    await expect(critiqueSource([web], {}, true)).rejects.toThrow(/--situation-arg/);
    await expect(critiqueSource([web, web])).rejects.toThrow(/the same/);
  });

  it("never clears the data of a physical device", async () => {
    const phone = parseTarget("android:app.test@R5CX");
    await expect(critiqueSource([phone], { resetData: true })).rejects.toThrow(/emulator only/);
  });

  it("tells targets apart by query and by second target", async () => {
    const at = async (...urls: string[]) => (await critiqueSource(urls.map(parseTarget))).identity;
    expect(await at("http://localhost:1/?t=a")).toBe(await at("http://localhost:1/?t=a"));
    expect(await at("http://localhost:1/?t=a")).not.toBe(await at("http://localhost:1/?t=b"));
    expect(await at("http://localhost:1/", "http://localhost:2/")).not.toBe(
      await at("http://localhost:1/", "http://localhost:3/"),
    );
  });
});
