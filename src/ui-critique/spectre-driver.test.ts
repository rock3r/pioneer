import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { registerManagedTempPaths } from "../../test/support/temp-dir.js";
import type { CommandRunner } from "./driver.js";
import { encodePng } from "./png.js";
import { createSpectreDriver, parseSpectreNodes } from "./spectre-driver.js";

const { createTempDir } = registerManagedTempPaths();

const node = (extra: object) => ({
  key: "window:0:0:9",
  texts: [],
  editableText: null,
  contentDescription: null,
  role: null,
  enabled: true,
  clickable: false,
  focused: false,
  selected: false,
  boundsScreen: { x: 60, y: 120, width: 100, height: 40 },
  ...extra,
});

describe("Spectre nodes", () => {
  it("uses window coordinates and joins child text to its control", () => {
    const elements = parseSpectreNodes(
      [
        node({ clickable: true, role: "Button", texts: ["Save"] }),
        node({ key: "w:0:0:10", texts: ["Save"] }),
        node({ key: "w:0:0:11" }),
      ],
      { x: 50, y: 100 },
    );
    expect(elements[0]).toEqual({
      role: "Button",
      name: "Save",
      bounds: { x: 10, y: 20, width: 100, height: 40 },
      interactive: true,
      states: [],
      handle: "window:0:0:9",
    });
    expect(elements).toHaveLength(2);
  });
});

describe("Spectre driver", () => {
  it("clicks by key, captures the front popup and detaches", async () => {
    const calls: string[] = [];
    const run: CommandRunner = async (_executable, args) => {
      calls.push(args.join(" "));
      if (args[0] === "attach") {
        return Buffer.from(
          JSON.stringify({ sessionId: "pid-7", sessionInfo: { driverKind: "synthetic" } }),
        );
      }
      if (args[0] === "windows") {
        return Buffer.from(
          JSON.stringify({
            windows: [
              { index: 0, title: "Main", isPopup: false, bounds: { x: 0, y: 0 } },
              { index: 1, title: "Dialog", isPopup: true, bounds: { x: 5, y: 5 } },
            ],
          }),
        );
      }
      if (args[0] === "capture") {
        const root = path.join(String(args[args.indexOf("--out-dir") + 1]), "0001");
        await mkdir(root, { recursive: true });
        const captureJson = path.join(root, "capture.json");
        const screenshotPng = path.join(root, "screenshot.png");
        await writeFile(
          captureJson,
          JSON.stringify({
            window: { boundsScreen: { x: 50, y: 100, width: 400, height: 300 } },
            nodes: [node({ clickable: true, role: "Button", texts: ["Save"] })],
          }),
        );
        await writeFile(screenshotPng, encodePng({ width: 4, height: 3, data: Buffer.alloc(48) }));
        return Buffer.from(JSON.stringify({ captureJson, screenshotPng }));
      }
      return Buffer.from("{}");
    };
    const driver = await createSpectreDriver({ pid: 7, platform: "macos", run });
    const capture = await driver.capture();
    expect(capture.size).toEqual({ width: 400, height: 300 });
    expect(capture.notes.join(" ")).toContain("Main");
    const element = capture.elements[0];
    if (element === undefined) throw new Error("missing element");
    await driver.tap({ point: { x: 1, y: 1 }, element });
    await driver.close();
    expect(calls.some((call) => call.startsWith("capture pid-7 --window 1"))).toBe(true);
    expect(calls).toContain("click pid-7 window:0:0:9 --json");
    expect(calls.at(-1)).toBe("detach pid-7 --json");
  });

  it.skipIf(process.platform === "win32")(
    "stops an app whose launcher has already exited",
    async () => {
      const root = await createTempDir("ui-critique-launcher-");
      const pidFile = path.join(root, "pid");
      const launcher = path.join(root, "launch.sh");
      await writeFile(launcher, `#!/bin/sh\nsleep 60 &\necho $! > ${pidFile}\n`, { mode: 0o755 });
      const run: CommandRunner = async () => {
        throw new Error("no such JVM");
      };
      await expect(
        createSpectreDriver({ command: [launcher], platform: "macos", run }),
      ).rejects.toThrow(/UI_CRITIQUE_TARGET_UNAVAILABLE/);
      const pid = Number(await readFile(pidFile, "utf8"));
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), 3000);
    },
    15_000,
  );

  it("refuses a capture outside its own directory", async () => {
    const run: CommandRunner = async (_executable, args) =>
      Buffer.from(
        JSON.stringify(
          args[0] === "attach"
            ? { sessionId: "pid-7", sessionInfo: { driverKind: "synthetic" } }
            : args[0] === "windows"
              ? { windows: [{ index: 0 }] }
              : { captureJson: "/etc/hosts", screenshotPng: "/etc/hosts" },
        ),
      );
    const driver = await createSpectreDriver({ pid: 7, platform: "macos", run });
    await expect(driver.capture()).rejects.toThrow(/UI_CRITIQUE_CAPTURE_FAILED/);
    await driver.close();
  });

  it("refuses a target that needs the operator's real pointer unless allowed", async () => {
    const run: CommandRunner = async (_executable, args) =>
      Buffer.from(
        args[0] === "attach"
          ? JSON.stringify({ sessionId: "pid-7", sessionInfo: { driverKind: "robot" } })
          : "{}",
      );
    await expect(createSpectreDriver({ pid: 7, platform: "macos", run })).rejects.toThrow(
      /UI_CRITIQUE_REAL_INPUT/,
    );
  });
});
