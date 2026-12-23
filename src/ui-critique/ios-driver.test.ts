import { writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { CommandRunner } from "./driver.js";
import { createIosDriver, parseIosTree } from "./ios-driver.js";

const TREE = [
  {
    type: "Application",
    AXLabel: "Demo",
    frame: { x: 0, y: 0, width: 402, height: 874 },
    children: [
      {
        type: "Button",
        AXLabel: "Save",
        AXValue: null,
        enabled: false,
        traits: ["Button"],
        frame: { x: 10.04, y: 20, width: 44, height: 30 },
        children: [],
      },
      {
        type: "Group",
        AXLabel: null,
        frame: { x: 0, y: 0, width: 402, height: 874 },
        children: [],
      },
    ],
  },
];

describe("iOS driver", () => {
  it("keeps labelled and interactive elements", () => {
    expect(parseIosTree(TREE)).toEqual([
      {
        role: "Button",
        name: "Save",
        bounds: { x: 10, y: 20, width: 44, height: 30 },
        interactive: true,
        states: ["disabled"],
      },
    ]);
  });

  it("withholds the screen until the launched process is in front", async () => {
    let front: number | undefined = 7;
    const run: CommandRunner = async (_executable, args) => {
      if (args.includes("list"))
        return Buffer.from(
          JSON.stringify({ devices: { r: [{ udid: "U", name: "iPhone", state: "Booted" }] } }),
        );
      if (args.includes("launch")) return Buffer.from("app.test: 42\n");
      if (args[0] === "describe-ui")
        return Buffer.from(JSON.stringify([{ ...TREE[0], ...(front ? { pid: front } : {}) }]));
      if (args.includes("screenshot")) await writeFile(String(args.at(-1)), "png");
      return Buffer.from("");
    };
    const driver = await createIosDriver({ udid: "U", bundleId: "app.test", run });
    // Before a launch there is no process to trust.
    expect((await driver.capture()).outsideApp).toBe(true);
    await driver.launch();
    expect((await driver.capture()).outsideApp).toBe(true);
    front = undefined;
    expect((await driver.capture()).outsideApp).toBe(true);
    front = 42;
    const capture = await driver.capture();
    expect(capture.outsideApp).toBe(false);
    expect(capture.elements).toHaveLength(1);
  }, 30_000);

  it("checks the front process again before each input", async () => {
    let front = 42;
    const sent: string[] = [];
    const run: CommandRunner = async (_executable, args) => {
      if (args.includes("list"))
        return Buffer.from(
          JSON.stringify({ devices: { r: [{ udid: "U", name: "iPhone", state: "Booted" }] } }),
        );
      if (args.includes("launch")) return Buffer.from("app.test: 42\n");
      if (args[0] === "describe-ui")
        return Buffer.from(JSON.stringify([{ ...TREE[0], pid: front }]));
      if (args.includes("screenshot")) await writeFile(String(args.at(-1)), "png");
      if (["tap", "type", "key", "swipe", "gesture"].includes(String(args[0])))
        sent.push(String(args[0]));
      return Buffer.from("");
    };
    const driver = await createIosDriver({ udid: "U", bundleId: "app.test", run });
    await driver.launch();
    expect((await driver.capture()).outsideApp).toBe(false);
    front = 7;
    const point = { x: 5, y: 5 };
    for (const input of [
      () => driver.tap({ point }),
      () => driver.type("x"),
      () => driver.key("enter"),
      () => driver.swipe(point, point, 100),
      () => driver.back(),
    ]) {
      await expect(input()).rejects.toThrow(/UI_CRITIQUE_APP_LEFT/);
    }
    expect(sent).toEqual([]);
    front = 42;
    await driver.tap({ point });
    expect(sent).toEqual(["tap"]);
  }, 30_000);

  it("discards a recording when another app appears and leaves again", async () => {
    let front = 42;
    let recorded = false;
    const run: CommandRunner = async (_executable, args) => {
      if (args.includes("list"))
        return Buffer.from(
          JSON.stringify({ devices: { r: [{ udid: "U", name: "iPhone", state: "Booted" }] } }),
        );
      if (args.includes("launch")) return Buffer.from("app.test: 42\n");
      if (args[0] === "describe-ui")
        return Buffer.from(JSON.stringify([{ ...TREE[0], pid: front }]));
      return Buffer.from("");
    };
    const driver = await createIosDriver({
      udid: "U",
      bundleId: "app.test",
      run,
      recordVideo: async (_udid, _file, onStart, stop) => {
        onStart();
        // The recording lasts until the driver ends it, however slow the action is.
        await new Promise((resolve) => stop.addEventListener("abort", resolve, { once: true }));
        recorded = true;
      },
    });
    await driver.launch();
    const recording = driver.record(async () => {
      front = 7;
      await new Promise((resolve) => setTimeout(resolve, 700));
      front = 42;
    });
    await expect(recording).rejects.toThrow(/recording was discarded/);
    expect(recorded).toBe(true);
  }, 20_000);

  it("restores appearance and text size", async () => {
    const calls: string[] = [];
    const run: CommandRunner = async (executable, args) => {
      calls.push([executable, ...args].join(" "));
      if (args.includes("list"))
        return Buffer.from(
          JSON.stringify({ devices: { r: [{ udid: "U", name: "iPhone", state: "Booted" }] } }),
        );
      if (args.at(-1) === "appearance") return Buffer.from("light\n");
      if (args.at(-1) === "content_size") return Buffer.from("large\n");
      return Buffer.from("");
    };
    const driver = await createIosDriver({ udid: "U", bundleId: "app.test", run });
    await driver.configure({ appearance: "dark", textScale: 2 });
    await driver.close();
    expect(calls).toContain("xcrun simctl ui U appearance light");
    expect(calls).toContain("xcrun simctl ui U content_size large");
  });
});
