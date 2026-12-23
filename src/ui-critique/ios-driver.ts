import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isRecord } from "../deep-review/validate.js";
import {
  type CommandRunner,
  center,
  pause,
  runCommand,
  type UiDriver,
  UiDriverError,
  type UiElement,
} from "./driver.js";
import { framesFromVideo } from "./motion.js";

export interface IosDriverOptions {
  readonly udid: string;
  readonly bundleId: string;
  readonly physical?: boolean;
  readonly run?: CommandRunner;
  readonly recordVideo?: typeof recordSimulator;
}

const INTERACTIVE = new Set([
  "Button",
  "Cell",
  "CheckBox",
  "ComboBox",
  "Link",
  "MenuItem",
  "PopUpButton",
  "RadioButton",
  "SearchField",
  "SecureTextField",
  "Slider",
  "Stepper",
  "Switch",
  "Tab",
  "TextArea",
  "TextField",
]);
/** HID usage codes. */
const KEYCODES = new Map([
  ["enter", "40"],
  ["escape", "41"],
  ["backspace", "42"],
  ["tab", "43"],
  ["space", "44"],
  ["right", "79"],
  ["left", "80"],
  ["down", "81"],
  ["up", "82"],
]);
/** Body text is 17 pt at `large`, 23 pt at `extra-extra-extra-large`, 33 pt at `accessibility-large`. */
const CONTENT_SIZES = new Map([
  [1, "large"],
  [1.3, "extra-extra-extra-large"],
  [2, "accessibility-large"],
]);

function text(value: unknown): string {
  return typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
}

function round(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value * 10) / 10 : 0;
}

export function parseIosTree(tree: unknown): readonly UiElement[] {
  const elements: UiElement[] = [];
  const visit = (node: unknown): void => {
    if (!isRecord(node)) return;
    const role = text(node.type) || "Element";
    const name = text(node.AXLabel);
    const value = role === "SecureTextField" ? "" : text(node.AXValue);
    const interactive = INTERACTIVE.has(role);
    const frame = isRecord(node.frame) ? node.frame : {};
    const bounds = {
      x: round(frame.x),
      y: round(frame.y),
      width: round(frame.width),
      height: round(frame.height),
    };
    if (role !== "Application" && (name || interactive) && bounds.width > 0 && bounds.height > 0) {
      const traits = Array.isArray(node.traits) ? node.traits.map(text) : [];
      elements.push({
        role,
        name,
        ...(value ? { value } : {}),
        bounds,
        interactive,
        states: [
          ...(node.enabled === false ? ["disabled"] : []),
          ...(traits.includes("Selected") ? ["selected"] : []),
          ...(interactive && !name ? ["unlabelled"] : []),
        ],
      });
    }
    if (Array.isArray(node.children)) node.children.forEach(visit);
  };
  if (Array.isArray(tree)) tree.forEach(visit);
  return elements;
}

function frontPid(tree: unknown): number | undefined {
  const root: unknown = Array.isArray(tree) ? tree[0] : undefined;
  return isRecord(root) && typeof root.pid === "number" ? root.pid : undefined;
}

function unsupported(what: string): UiDriverError {
  return new UiDriverError("UI_CRITIQUE_UNSUPPORTED", `This target does not support ${what}`);
}

export async function createIosDriver(options: IosDriverOptions): Promise<UiDriver> {
  const run = options.run ?? runCommand;
  const { udid, bundleId } = options;
  const physical = options.physical ?? false;
  if (!/^\w[\w-]*$/.test(udid) || !/^[\w.-]+$/.test(bundleId) || bundleId.startsWith("-")) {
    throw new UiDriverError("UI_CRITIQUE_TARGET_INVALID", "iOS UDID or bundle ID is invalid");
  }
  const simctl = async (...args: string[]): Promise<string> =>
    (await run("xcrun", ["simctl", ...args])).toString("utf8").trim();
  const axe = async (...args: string[]): Promise<string> =>
    (await run("axe", [...args, "--udid", udid], { timeoutMs: 45_000 })).toString("utf8");

  if (!physical) {
    const listing: unknown = JSON.parse(await simctl("list", "devices", "--json"));
    const groups = isRecord(listing) && isRecord(listing.devices) ? listing.devices : {};
    const booted = Object.values(groups)
      .flatMap((group) => (Array.isArray(group) ? group : []))
      .some((entry) => isRecord(entry) && entry.udid === udid && entry.state === "Booted");
    if (!booted) {
      throw new UiDriverError(
        "UI_CRITIQUE_TARGET_UNAVAILABLE",
        `iOS simulator ${udid} is not booted`,
      );
    }
  }

  const restores = new Map<string, () => Promise<unknown>>();
  let appPid: number | undefined;
  let left = true;
  const changeUi = async (option: string, value: string): Promise<void> => {
    if (!restores.has(option)) {
      const previous = await simctl("ui", udid, option);
      restores.set(option, async () => await simctl("ui", udid, option, previous));
    }
    await simctl("ui", udid, option, value);
  };
  /** False when either process is unknown, because the screen would go to a model provider. */
  const isTarget = (tree: unknown): boolean => appPid !== undefined && frontPid(tree) === appPid;
  const readTree = async (): Promise<unknown> => JSON.parse(await axe("describe-ui"));
  /** Reads the front process now, because the app can change while the model is thinking. */
  const assertInApp = async (): Promise<void> => {
    left = !isTarget(await readTree().catch(() => undefined));
    if (left) {
      throw new UiDriverError(
        "UI_CRITIQUE_APP_LEFT",
        "Another app or a system alert is in front. Relaunch the app before you continue.",
      );
    }
  };
  const withDirectory = async <T>(use: (directory: string) => Promise<T>): Promise<T> => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "pioneer-ios-"));
    try {
      return await use(directory);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };

  const driver: UiDriver = {
    platform: "ios",
    description: `${bundleId} on ${physical ? "a physical iOS device" : "an iOS simulator"}`,
    capabilities: {
      appearance: !physical,
      textScale: !physical,
      viewports: [],
      reducedMotion: false,
      back: true,
      motion: !physical,
    },
    async launch() {
      appPid = undefined;
      if (physical) {
        appPid = await withDirectory(async (directory) => {
          const file = path.join(directory, "launch.json");
          await run("xcrun", [
            "devicectl",
            "device",
            "process",
            "launch",
            "--terminate-existing",
            "--json-output",
            file,
            "--device",
            udid,
            bundleId,
          ]);
          const document: unknown = JSON.parse(await readFile(file, "utf8"));
          const result = isRecord(document) && isRecord(document.result) ? document.result : {};
          const launched = isRecord(result.process) ? result.process.processIdentifier : undefined;
          return typeof launched === "number" ? launched : undefined;
        });
      } else {
        const launched = await simctl("launch", "--terminate-running-process", udid, bundleId);
        const pid = /:\s*(\d+)\s*$/.exec(launched)?.[1];
        appPid = pid === undefined ? undefined : Number(pid);
      }
      left = false;
      await pause(2000);
    },
    async capture() {
      // The first accessibility session after boot can time out.
      let tree = await readTree().catch(async () => await readTree());
      // For a few seconds after a launch, iOS still reports the home screen as the front process.
      const deadline = Date.now() + 8000;
      while (appPid !== undefined && frontPid(tree) !== appPid && !left && Date.now() < deadline) {
        await pause(700);
        tree = await readTree();
      }
      const root: unknown = Array.isArray(tree) ? tree[0] : undefined;
      const frame = isRecord(root) && isRecord(root.frame) ? root.frame : {};
      const label = isRecord(root) ? text(root.AXLabel) : "";
      left = !isTarget(tree);
      if (left) {
        return {
          png: Buffer.alloc(0),
          size: { width: round(frame.width), height: round(frame.height) },
          elements: [],
          outsideApp: true,
          notes: [
            appPid === undefined
              ? "Pioneer does not know the app's process yet. Relaunch the app."
              : `The app is not in front: ${label || "another app or a system alert"} is. If relaunching does not help, a system alert is open that you cannot reach. List the affected flow as untested.`,
          ],
        };
      }
      const png = await withDirectory(async (directory) => {
        const file = path.join(directory, "screen.png");
        if (physical) await axe("screenshot", "--output", file);
        else await simctl("io", udid, "screenshot", file);
        return await readFile(file);
      });
      // The app can change while the screen is read, so check again before anything is kept.
      left = !isTarget(await readTree());
      const size = { width: round(frame.width), height: round(frame.height) };
      if (size.width <= 0 || size.height <= 0) {
        throw new UiDriverError("UI_CRITIQUE_CAPTURE_FAILED", "AXe returned no screen size");
      }
      return {
        png,
        size,
        elements: left ? [] : parseIosTree(tree),
        outsideApp: left,
        notes: left ? ["Another app came to the front during the capture."] : [],
      };
    },
    async tap(target, holdMs) {
      await assertInApp();
      await axe(
        "tap",
        "-x",
        String(target.point.x),
        "-y",
        String(target.point.y),
        ...(holdMs === undefined ? [] : ["--hold", String(holdMs / 1000)]),
      );
    },
    async type(value) {
      await assertInApp();
      // A leading dash would otherwise be read as an option.
      if (value.startsWith("-")) throw unsupported("typing text that starts with a dash");
      await axe("type", value);
    },
    async key(key) {
      await assertInApp();
      const code = KEYCODES.get(key);
      if (code === undefined) throw unsupported(`the ${key} key`);
      await axe("key", code);
    },
    async scroll(target, delta) {
      const bounds = target.element?.bounds;
      const start = bounds === undefined ? target.point : center(bounds);
      await driver.swipe(
        { x: start.x + delta.x / 2, y: start.y + delta.y / 2 },
        { x: start.x - delta.x / 2, y: start.y - delta.y / 2 },
        500,
      );
    },
    async swipe(from, to, durationMs) {
      await assertInApp();
      await axe(
        "swipe",
        "--start-x",
        String(Math.max(1, from.x)),
        "--start-y",
        String(Math.max(1, from.y)),
        "--end-x",
        String(Math.max(1, to.x)),
        "--end-y",
        String(Math.max(1, to.y)),
        "--duration",
        String(durationMs / 1000),
      );
    },
    async back() {
      await assertInApp();
      await axe("gesture", "swipe-from-left-edge");
    },
    async configure(environment) {
      if (environment.viewport !== undefined) {
        throw unsupported("changing the window size; critique an iPad simulator as well");
      }
      if (environment.reducedMotion !== undefined) throw unsupported("changing Reduce Motion");
      if (physical) throw unsupported("changing the settings of a physical device");
      if (environment.appearance !== undefined) {
        await changeUi("appearance", environment.appearance);
      }
      if (environment.textScale !== undefined) {
        await changeUi("content_size", CONTENT_SIZES.get(environment.textScale) ?? "large");
      }
      await pause(1200);
    },
    async record(action) {
      if (physical) throw unsupported("motion recording");
      await assertInApp();
      return await withDirectory(async (directory) => {
        const video = path.join(directory, "motion.mov");
        const stop = new AbortController();
        let running = true;
        let appLeft = false;
        let begin = (): void => {};
        const started = new Promise<void>((resolve) => {
          begin = resolve;
        });
        const recording = (options.recordVideo ?? recordSimulator)(
          udid,
          video,
          begin,
          stop.signal,
        ).finally(() => {
          running = false;
          begin();
        });
        recording.catch(() => {});
        // Another app or an alert can appear and disappear within one recording.
        const watching = (async () => {
          while (running) {
            const tree = await readTree().catch(() => undefined);
            if (!isTarget(tree)) appLeft = true;
            await pause(150);
          }
        })();
        try {
          await started;
          await pause(300);
          await action();
          await pause(2000);
        } finally {
          stop.abort();
          // The recorder writes into this directory until it stops.
          await recording.catch(() => {});
          await watching;
        }
        await recording;
        if (appLeft) {
          throw new UiDriverError(
            "UI_CRITIQUE_APP_LEFT",
            "Another app or a system alert appeared, so the recording was discarded.",
          );
        }
        return await framesFromVideo(video, run);
      });
    },
    async close() {
      const failed: string[] = [];
      for (const [name, restore] of restores) {
        // A setting that fails stays listed, so closing again retries it.
        await restore().then(
          () => restores.delete(name),
          () => failed.push(name),
        );
      }
      if (failed.length > 0) {
        throw new UiDriverError(
          "UI_CRITIQUE_RESTORE_FAILED",
          `Pioneer could not restore these settings on ${udid}: ${failed.join(", ")}`,
        );
      }
    },
  };
  return driver;
}

/** Records until `stop` aborts. `onStart` runs once simctl has written its first frame. */
async function recordSimulator(
  udid: string,
  file: string,
  onStart: () => void,
  stop: AbortSignal,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      "xcrun",
      ["simctl", "io", udid, "recordVideo", "--codec=h264", "--force", file],
      { shell: false, stdio: ["ignore", "ignore", "pipe"] },
    );
    const abandon = setTimeout(() => child.kill("SIGKILL"), 60_000);
    // simctl finalizes the file on SIGINT.
    const end = (): void => {
      child.kill("SIGINT");
    };
    stop.addEventListener("abort", end, { once: true });
    let output = "";
    let started = false;
    child.stderr.on("data", (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-2000);
      if (started || !output.includes("Recording started")) return;
      started = true;
      onStart();
    });
    const finish = (): void => {
      clearTimeout(abandon);
      stop.removeEventListener("abort", end);
    };
    child.once("error", (error) => {
      finish();
      reject(error);
    });
    child.once("close", (code) => {
      finish();
      if (code === 0) resolve();
      else reject(new UiDriverError("UI_CRITIQUE_TOOL_FAILED", "simctl could not record video"));
    });
  });
}
