import { expect, it } from "vitest";
import type { UiDriver, UiPlatform } from "./driver.js";
import { pairDrivers } from "./paired-driver.js";

function fake(platform: UiPlatform, calls: string[], failClose = 0): UiDriver {
  let failures = failClose;
  const log =
    (name: string) =>
    async (...args: unknown[]): Promise<void> => {
      calls.push([platform, name, ...args.map((arg) => JSON.stringify(arg))].join(" ").trim());
    };
  return {
    platform,
    description: `the ${platform} app`,
    capabilities: {
      appearance: true,
      textScale: false,
      viewports: [],
      reducedMotion: false,
      back: platform === "android",
      motion: false,
    },
    launch: log("launch"),
    capture: async () => {
      calls.push(`${platform} capture`);
      return { png: Buffer.alloc(0), size: { width: 1, height: 1 }, elements: [], notes: [] };
    },
    tap: log("tap"),
    type: log("type"),
    key: log("key"),
    scroll: log("scroll"),
    swipe: log("swipe"),
    back: log("back"),
    configure: log("configure"),
    record: async () => [],
    close: async () => {
      calls.push(`${platform} close`);
      if (failures > 0) {
        failures -= 1;
        throw new Error("[UI_CRITIQUE_RESTORE_FAILED] font_scale");
      }
    },
  };
}

it("switches between devices and starts both afresh", async () => {
  const calls: string[] = [];
  const pair = pairDrivers([fake("macos", calls), fake("android", calls)]);
  await pair.launch({ fresh: true });
  expect(pair.device).toBe("macos");
  pair.use?.("android");
  expect(pair.capabilities.back).toBe(true);
  await pair.back();
  await pair.launch();
  expect(() => pair.use?.("ios")).toThrow(/macos and android/);
  expect(calls).toEqual([
    'macos launch {"fresh":true}',
    'android launch {"fresh":true}',
    "android back",
    "android launch",
  ]);
});

it("releases both devices and retries only the one that was not restored", async () => {
  const calls: string[] = [];
  const pair = pairDrivers([fake("android", calls, 1), fake("macos", calls)]);
  await expect(pair.close()).rejects.toThrow(/UI_CRITIQUE_RESTORE_FAILED/);
  await pair.close();
  expect(calls).toEqual(["android close", "macos close", "android close"]);
});
