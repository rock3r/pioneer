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
