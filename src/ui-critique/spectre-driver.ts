import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isRecord } from "../deep-review/validate.js";
import {
  type CommandRunner,
  type Point,
  pause,
  runCommand,
  settledWithin,
  type UiDriver,
  UiDriverError,
  type UiElement,
  type UiPlatform,
} from "./driver.js";
import { framesFromVideo } from "./motion.js";

export interface SpectreDriverOptions {
  /** Attach to a running JVM. Pioneer never stops a process it did not start. */
  readonly pid?: number;
  /** Start this command and stop it when the critique ends. */
  readonly command?: readonly [string, ...string[]];
  readonly platform: UiPlatform;
  /** Permit input that moves the operator's real pointer and keyboard focus. */
  readonly allowRealInput?: boolean;
  readonly run?: CommandRunner;
}

const KEYS = new Map([
  ["enter", "Enter"],
  ["tab", "Tab"],
  ["shift+tab", "Shift+Tab"],
  ["escape", "Escape"],
  ["backspace", "Backspace"],
  ["space", "Space"],
  ["up", "Up"],
  ["down", "Down"],
  ["left", "Left"],
  ["right", "Right"],
]);

function records(value: unknown): readonly Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function parseSpectreNodes(nodes: unknown, origin: Point): readonly UiElement[] {
  return records(nodes).flatMap((node) => {
    const texts = Array.isArray(node.texts) ? node.texts.map(String) : [];
    const name = (texts.join(", ") || String(node.contentDescription ?? "")).trim();
    const editable = typeof node.editableText === "string";
    const interactive = node.clickable === true || editable;
    const bounds = isRecord(node.boundsScreen) ? node.boundsScreen : {};
    if ((!name && !interactive) || number(bounds.width) <= 0 || number(bounds.height) <= 0) {
      return [];
    }
    const toggle = typeof node.toggleableState === "string" ? node.toggleableState : "";
    return [
      {
        role: typeof node.role === "string" ? node.role : editable ? "TextField" : "Text",
        name,
        ...(editable && node.editableText ? { value: String(node.editableText) } : {}),
        bounds: {
          x: number(bounds.x) - origin.x,
          y: number(bounds.y) - origin.y,
          width: number(bounds.width),
          height: number(bounds.height),
        },
        interactive,
        states: [
          ...(node.enabled === false ? ["disabled"] : []),
          ...(node.focused === true ? ["focused"] : []),
          ...(node.selected === true ? ["selected"] : []),
          ...(toggle ? [`toggle ${toggle.toLowerCase()}`] : []),
          ...(interactive && !name ? ["unlabelled"] : []),
        ],
        handle: String(node.key),
      },
    ];
  });
}

function unsupported(what: string): UiDriverError {
  return new UiDriverError("UI_CRITIQUE_UNSUPPORTED", `This target does not support ${what}`);
}

/** Drives a Compose Desktop or Swing-hosted Compose app through the Spectre CLI. */
export async function createSpectreDriver(options: SpectreDriverOptions): Promise<UiDriver> {
  const run = options.run ?? runCommand;
  const spectre = async (...args: string[]): Promise<Record<string, unknown>> => {
    const output = (await run("spectre", args, { timeoutMs: 60_000 })).toString("utf8").trim();
    const parsed: unknown = JSON.parse(output || "{}");
    return isRecord(parsed) ? parsed : {};
  };
  const directory = await mkdtemp(path.join(os.tmpdir(), "pioneer-spectre-"));
  let owned: ChildProcess | undefined;
  let session = "";
  let origin: Point = { x: 0, y: 0 };
  let window = 0;
  let recording = 0;
  let rootNode: string | undefined;

  const attach = async (pid: number): Promise<void> => {
    const attached = await spectre("attach", String(pid), "--json");
    if (typeof attached.sessionId !== "string" || !/^\w[\w.:-]*$/.test(attached.sessionId)) {
      throw new UiDriverError("UI_CRITIQUE_TOOL_FAILED", "Spectre returned no session");
    }
    session = attached.sessionId;
    const info = isRecord(attached.sessionInfo) ? attached.sessionInfo : {};
    if (info.driverKind !== "synthetic" && options.allowRealInput !== true) {
      await detach();
      throw new UiDriverError(
        "UI_CRITIQUE_REAL_INPUT",
        "This app takes real pointer and keyboard input, which would interrupt the person at this machine. Pass --allow-real-input to accept that.",
      );
    }
  };
  const detach = async (): Promise<void> => {
    if (!session) return;
    const ending = session;
    session = "";
    await spectre("detach", ending, "--json").catch(() => ({}));
  };
  const stopOwned = async (): Promise<void> => {
    const child = owned;
    owned = undefined;
    if (child?.pid === undefined) return;
    const ended = child.exitCode !== null || child.signalCode !== null;
    const exited = ended
      ? Promise.resolve()
      : new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const signal = (name: NodeJS.Signals): void => {
      try {
        if (process.platform === "win32") child.kill(name);
        else process.kill(-(child.pid as number), name);
      } catch {
        // The process group already ended.
      }
    };
    // A launcher can exit and leave the app running in its process group.
    signal("SIGTERM");
    if (ended) await pause(500);
    else await settledWithin(exited, 3000);
    signal("SIGKILL");
  };
  const ownFile = async (value: unknown): Promise<Buffer> => {
    const file = typeof value === "string" ? await realpath(value).catch(() => "") : "";
    if (!file.startsWith(`${await realpath(directory)}${path.sep}`)) {
      throw new UiDriverError("UI_CRITIQUE_CAPTURE_FAILED", "Spectre returned no usable capture");
    }
    return await readFile(file);
  };
  const visibleWindows = async (): Promise<readonly Record<string, unknown>[]> =>
    records((await spectre("windows", session, "--json")).windows);
  const startOwned = async (command: readonly [string, ...string[]]): Promise<void> => {
    const child = spawn(command[0], command.slice(1), {
      detached: process.platform !== "win32",
      shell: false,
      stdio: "ignore",
    });
    owned = child;
    let failed = false;
    child.once("error", () => {
      failed = true;
    });
    const deadline = Date.now() + 60_000;
    let last = "no window appeared";
    while (Date.now() < deadline && !failed && child.exitCode === null && child.pid) {
      try {
        if (!session) await attach(child.pid);
        if ((await visibleWindows()).length > 0) return;
      } catch (error) {
        if (error instanceof Error && error.message.includes("UI_CRITIQUE_REAL_INPUT")) throw error;
        last = error instanceof Error ? error.message : String(error);
      }
      await pause(1000);
    }
    throw new UiDriverError(
      "UI_CRITIQUE_TARGET_UNAVAILABLE",
      `The desktop app did not open a window Spectre can drive: ${last.slice(0, 300)}. The command must be the JVM itself or a script that execs it.`,
    );
  };
  const close = async (): Promise<void> => {
    await detach();
    await stopOwned();
    await rm(directory, { recursive: true, force: true });
  };

  try {
    if (options.command !== undefined) await startOwned(options.command);
    else if (options.pid !== undefined) await attach(options.pid);
    else
      throw new UiDriverError(
        "UI_CRITIQUE_TARGET_INVALID",
        "a desktop target needs a PID or command",
      );
  } catch (error) {
    await close();
    throw error;
  }

  return {
    platform: options.platform,
    description:
      options.command === undefined
        ? `desktop app with PID ${options.pid}`
        : `desktop app ${path.basename(options.command[0])}`,
    capabilities: {
      appearance: false,
      textScale: false,
      viewports: [],
      reducedMotion: false,
      back: false,
      motion: true,
    },
    async launch() {
      // An attached app belongs to the operator, so it keeps its current state.
      if (options.command === undefined || owned === undefined) return;
      await detach();
      await stopOwned();
      await startOwned(options.command);
      await pause(1000);
    },
    async capture() {
      const windows = await visibleWindows();
      const front = windows.at(-1);
      if (front === undefined) {
        throw new UiDriverError("UI_CRITIQUE_TARGET_UNAVAILABLE", "The app has no open window");
      }
      window = number(front.index);
      const result = await spectre(
        "capture",
        session,
        "--window",
        String(window),
        "--out-dir",
        directory,
        "--json",
      );
      const png = await ownFile(result.screenshotPng);
      const document: unknown = JSON.parse((await ownFile(result.captureJson)).toString("utf8"));
      const frame = isRecord(document) && isRecord(document.window) ? document.window : {};
      const bounds = isRecord(frame.boundsScreen) ? frame.boundsScreen : {};
      origin = { x: number(bounds.x), y: number(bounds.y) };
      rootNode = records(isRecord(document) ? document.nodes : []).map((node) =>
        String(node.key),
      )[0];
      const others = windows.slice(0, -1).map((entry) => String(entry.title || "untitled window"));
      return {
        png,
        size: { width: number(bounds.width), height: number(bounds.height) },
        elements: parseSpectreNodes(isRecord(document) ? document.nodes : [], origin),
        notes:
          others.length === 0 ? [] : [`Showing the front window. Also open: ${others.join(", ")}.`],
      };
    },
    async tap(target, holdMs) {
      const handle = target.element?.handle;
      if (handle === undefined) throw unsupported("tapping a bare coordinate; tap an element");
      if (holdMs === undefined) await spectre("click", session, handle, "--json");
      else await spectre("long-click", session, handle, "--hold-ms", String(holdMs), "--json");
    },
    async type(text) {
      if (text.startsWith("-")) throw unsupported("typing text that starts with a dash");
      await spectre("type", session, text, "--json");
    },
    async key(key) {
      const name = KEYS.get(key);
      if (name === undefined) throw unsupported(`the ${key} key`);
      await spectre("press-key", session, name, "--json");
    },
    async scroll(target, delta) {
      const handle = target.element?.handle ?? rootNode;
      if (handle === undefined) throw unsupported("scrolling before the first capture");
      if (delta.y === 0) throw unsupported("horizontal wheel scrolling");
      const clicks = Math.sign(delta.y) * Math.max(1, Math.round(Math.abs(delta.y) / 100));
      // `--` keeps a negative count from being read as an option.
      await spectre("scroll-wheel", "--json", "--", session, handle, String(clicks));
    },
    async swipe(from, to, durationMs) {
      await spectre(
        "swipe",
        session,
        `--start-x=${Math.round(from.x + origin.x)}`,
        `--start-y=${Math.round(from.y + origin.y)}`,
        `--end-x=${Math.round(to.x + origin.x)}`,
        `--end-y=${Math.round(to.y + origin.y)}`,
        `--duration-ms=${durationMs}`,
        "--json",
      );
    },
    async back() {
      throw unsupported("a system Back action");
    },
    async configure() {
      throw unsupported("changing the environment; use the app's own settings");
    },
    async record(action) {
      recording += 1;
      const video = path.join(directory, `motion-${recording}.mp4`);
      await spectre(
        "record",
        "start",
        session,
        "--window",
        String(window),
        "--output",
        video,
        "--json",
      );
      const stop = async (): Promise<unknown> => await spectre("record", "stop", session, "--json");
      try {
        await pause(300);
        await action();
        await pause(1500);
      } catch (error) {
        await stop().catch(() => {});
        throw error;
      }
      await stop();
      return await framesFromVideo(video, run);
    },
    close,
  };
}
