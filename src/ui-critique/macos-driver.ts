import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
  type Viewport,
} from "./driver.js";
import { framesFromVideo } from "./motion.js";

export interface MacosDriverOptions {
  /** A bundle ID or the absolute path of an .app bundle. */
  readonly app: string;
  readonly arguments?: readonly string[];
  /** Launch arguments that make the app dark. macOS itself offers no override for one app. */
  readonly darkArguments?: readonly string[];
  /** Permit input that moves the operator's real pointer and brings the app to the front. */
  readonly allowRealInput?: boolean;
  readonly run?: CommandRunner;
  readonly startRecording?: typeof recordWindow;
}

const KEYS = new Map([
  ["enter", 36],
  ["tab", 48],
  ["shift+tab", 48],
  ["space", 49],
  ["backspace", 51],
  ["escape", 53],
  ["left", 123],
  ["right", 124],
  ["down", 125],
  ["up", 126],
]);
const VIEWPORT_SIZES: Readonly<Record<Viewport, { width: number; height: number }>> = {
  compact: { width: 640, height: 480 },
  medium: { width: 1000, height: 700 },
  expanded: { width: 1440, height: 900 },
};
const INTERACTIVE = new Set([
  "AXButton",
  "AXCheckBox",
  "AXColorWell",
  "AXComboBox",
  "AXDisclosureTriangle",
  "AXIncrementor",
  "AXLink",
  "AXMenuButton",
  "AXMenuItem",
  "AXPopUpButton",
  "AXRadioButton",
  "AXSlider",
  "AXTextArea",
  "AXTextField",
]);
/** The window's own buttons, which the system draws. */
const WINDOW_BUTTONS = new Set([
  "AXCloseButton",
  "AXFullScreenButton",
  "AXMinimizeButton",
  "AXZoomButton",
]);
/** Marks a handle that names a window instead of a control. */
const WINDOW_HANDLE = "window:";
const NOWHERE = { x: 0, y: 0, width: 0, height: 0 };

function records(value: unknown): readonly Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function round(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value * 10) / 10 : 0;
}

function rectangle(value: unknown): UiElement["bounds"] {
  const frame = isRecord(value) ? value : {};
  return {
    x: round(frame.x),
    y: round(frame.y),
    width: round(frame.width),
    height: round(frame.height),
  };
}

/** The helper checks the role and label again, because the screen can change in between. */
function handle(node: Record<string, unknown>): string {
  return JSON.stringify([String(node.path), String(node.role), String(node.label ?? "")]);
}

function handleArguments(value: string): string[] {
  const [location, role, label] = JSON.parse(value) as [string, string, string];
  return ["--path", location, "--role", role, "--label", label];
}

export function parseMacosNodes(input: unknown, frame: UiElement["bounds"]): readonly UiElement[] {
  const nodes = records(input);
  return nodes.flatMap((node) => {
    const role = text(node.role);
    const subrole = text(node.subrole);
    const actions = Array.isArray(node.actions) ? node.actions : [];
    const place = rectangle(node.frame);
    const middle = { x: place.x + place.width / 2, y: place.y + place.height / 2 };
    const visible =
      place.width > 0 &&
      place.height > 0 &&
      middle.x >= frame.x &&
      middle.y >= frame.y &&
      middle.x <= frame.x + frame.width &&
      middle.y <= frame.y + frame.height;
    if (!visible || WINDOW_BUTTONS.has(subrole) || role === "AXWindow") return [];
    const interactive =
      INTERACTIVE.has(role) || actions.includes("AXPress") || node.selectable === true;
    let name = text(node.label);
    if (!name && role === "AXStaticText") name = text(node.value);
    if (!name && interactive) {
      // Rows and custom buttons are often named only by the text inside them.
      name = nodes
        .filter((other) => String(other.path).startsWith(`${String(node.path)}.`))
        .map((other) => text(other.label) || text(other.value))
        .filter(Boolean)
        .join(", ");
    }
    const scrollable = role === "AXScrollArea";
    if (!name && !interactive && !scrollable) return [];
    const checkable = role === "AXCheckBox" || role === "AXRadioButton";
    const value =
      // Text without a label is its own name. Text with one, such as "Address", also has a value.
      checkable || (role === "AXStaticText" && text(node.value) === name)
        ? ""
        : typeof node.value === "number"
          ? String(round(node.value))
          : text(node.value);
    return [
      {
        role: (subrole === "AXSwitch" ? subrole : role).replace(/^AX/, ""),
        name,
        ...(value ? { value } : {}),
        bounds: { ...place, x: round(place.x - frame.x), y: round(place.y - frame.y) },
        interactive,
        states: [
          ...(node.enabled === false ? ["disabled"] : []),
          ...(node.focused === true ? ["focused"] : []),
          ...(node.selected === true ? ["selected"] : []),
          ...(checkable ? [node.value === 1 ? "checked" : "not checked"] : []),
          ...(scrollable ? ["scrollable"] : []),
          ...(subrole === "AXSecureTextField" ? ["password"] : []),
          ...(interactive && !name ? ["unlabelled"] : []),
        ],
        ...(text(node.help) ? { style: `tooltip ${JSON.stringify(text(node.help))}` } : {}),
        handle: handle(node),
      },
    ];
  });
}

function unsupported(what: string): UiDriverError {
  return new UiDriverError("UI_CRITIQUE_UNSUPPORTED", `This target does not support ${what}`);
}

/**
 * Drives a native macOS app in the background. A small Swift helper reads and presses controls
 * through Accessibility and captures only the app's own windows through ScreenCaptureKit.
 */
export async function createMacosDriver(options: MacosDriverOptions): Promise<UiDriver> {
  const run = options.run ?? runCommand;
  const directory = await mkdtemp(path.join(os.tmpdir(), "pioneer-macos-"));
  const helper = path.join(directory, "helper");
  let app: { readonly pid: number; readonly bundle: string } | undefined;
  let frame: UiElement["bounds"] = NOWHERE;
  let elements: readonly UiElement[] = [];
  /** Sizes to restore, by window. */
  const originalSizes = new Map<string, UiElement["bounds"]>();
  let recordings = 0;
  let situation: readonly string[] = [];
  let dark = false;
  const darkArguments = options.darkArguments ?? [];
  /** The window the reviewer chose, and the windows that were open then. */
  let chosen: { readonly id: string; readonly known: readonly string[] } | undefined;
  let open: readonly Record<string, unknown>[] = [];
  const windowArguments = (): string[] =>
    chosen === undefined ? [] : ["--window-id", chosen.id, "--known", chosen.known.join(",")];

  try {
    await run(
      "xcrun",
      [
        "swiftc",
        "-parse-as-library",
        "-swift-version",
        "5",
        fileURLToPath(new URL("./macos-helper.swift", import.meta.url)),
        "-o",
        helper,
      ],
      { timeoutMs: 180_000 },
    );
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }

  const call = async (args: readonly string[]): Promise<Record<string, unknown>> => {
    const output = await run(helper, args, { timeoutMs: 45_000 });
    const parsed: unknown = JSON.parse(output.toString("utf8"));
    return isRecord(parsed) ? parsed : {};
  };
  const target = (): string[] => {
    if (app === undefined) throw new UiDriverError("UI_CRITIQUE_APP_LEFT", "Relaunch the app");
    return ["--pid", String(app.pid), "--bundle", app.bundle];
  };
  const send = async (command: string, ...args: string[]): Promise<Record<string, unknown>> =>
    await call([command, ...target(), ...args]);
  const quit = async (): Promise<void> => {
    if (app === undefined) return;
    await send("quit");
    app = undefined;
  };
  const pointer = async (
    from: Point,
    to: Point,
    durationMs: number,
    purpose: string,
  ): Promise<void> => {
    if (options.allowRealInput !== true) {
      throw unsupported(
        `${purpose} without the real pointer, which this run does not allow. Use another control, or list it as untested`,
      );
    }
    const [x, y, toX, toY] = [from.x + frame.x, from.y + frame.y, to.x + frame.x, to.y + frame.y];
    const place = from === to ? [] : [`--to-x=${toX}`, `--to-y=${toY}`];
    await send(
      "pointer",
      ...[`--x=${x}`, `--y=${y}`, ...place, `--duration=${durationMs}`].flatMap((part) =>
        part.split("="),
      ),
    );
  };

  /** A window that is closed now stays listed, so a later call can restore it. */
  const restoreSizes = async (): Promise<void> => {
    for (const [window, { width, height }] of originalSizes) {
      await send(
        "resize",
        "--window",
        window,
        "--width",
        String(width),
        "--height",
        String(height),
      ).then(
        () => originalSizes.delete(window),
        () => {},
      );
    }
  };

  const driver: UiDriver = {
    platform: "macos",
    description: `the macOS app ${path.basename(options.app, ".app")}`,
    capabilities: {
      appearance: darkArguments.length > 0,
      textScale: false,
      viewports: ["compact", "medium", "expanded"],
      reducedMotion: false,
      back: false,
      motion: true,
    },
    async launch(start) {
      if (start !== undefined) situation = start.arguments ?? [];
      if (start?.fresh === true) dark = false;
      chosen = undefined;
      // The windows that are open now may not open again by themselves.
      if (app !== undefined) await restoreSizes();
      await quit();
      const launched = await call([
        "launch",
        "--app",
        options.app,
        "--",
        ...(options.arguments ?? []),
        ...situation,
        ...(dark ? darkArguments : []),
      ]);
      if (launched.running !== true || typeof launched.pid !== "number") {
        throw new UiDriverError(
          "UI_CRITIQUE_TARGET_UNAVAILABLE",
          "The app quit right after it started. If it allows only one copy, quit yours first.",
        );
      }
      app = { pid: launched.pid, bundle: String(launched.bundle) };
      if (launched.window !== true && launched.statusItem !== true) {
        await quit();
        throw new UiDriverError(
          "UI_CRITIQUE_TARGET_UNAVAILABLE",
          "The app opened no window, and its menu bar item is missing or hidden. Menu bar managers and a full menu bar hide new items. Make the item visible, or give the app a launch argument that opens its content in a window.",
        );
      }
      await pause(1000);
    },
    async capture() {
      const file = path.join(directory, "screen.png");
      let screen = await send("capture", "--out", file, ...windowArguments());
      const notes: string[] = [];
      if (screen.windows === 0) {
        if (!isRecord(screen.statusItem)) {
          throw new UiDriverError(
            "UI_CRITIQUE_TARGET_UNAVAILABLE",
            screen.elsewhere === true
              ? "The app's window is closed, minimized or on another desktop. Look again once. If it is still missing, relaunch the app."
              : "The app has no open window. Relaunch it.",
          );
        }
        await send("press", ...handleArguments(handle(screen.statusItem)));
        await pause(700);
        screen = await send("capture", "--out", file);
        if (screen.windows === 0) {
          throw new UiDriverError(
            "UI_CRITIQUE_TARGET_UNAVAILABLE",
            "Clicking the menu bar item opened nothing",
          );
        }
        notes.push("Nothing was open, so Pioneer clicked the app's menu bar item.");
      }
      frame = rectangle(screen.frame);
      open = records(screen.open);
      const shown = text(screen.windowId);
      if (chosen !== undefined && !open.some((window) => window.id === chosen?.id)) {
        chosen = undefined;
      }
      if (typeof screen.windows === "number" && screen.windows > 1) {
        notes.push(
          screen.menu === true
            ? "Showing the open menu only. Tap an item, or press escape to close it."
            : `Showing one of ${screen.windows} open windows. Tap an OtherWindow entry by ref to look at that one. It works for windows that are covered too.`,
        );
      }
      const extras: UiElement[] = [];
      const closeButton = records(screen.nodes).find((node) => node.subrole === "AXCloseButton");
      if (closeButton !== undefined && closeButton.enabled !== false) {
        // The menu's Close command often does nothing here, because a background app has no key window.
        extras.push({
          role: "WindowCloseButton",
          name: "Close this window",
          bounds: NOWHERE,
          interactive: true,
          states: ["drawn by macOS"],
          handle: handle(closeButton),
        });
      }
      if (screen.menu !== true) {
        for (const window of open) {
          if (window.id === shown) continue;
          extras.push({
            role: "OtherWindow",
            name: text(window.title) || "untitled",
            bounds: NOWHERE,
            interactive: true,
            states: [],
            handle: `${WINDOW_HANDLE}${String(window.id)}`,
          });
        }
      }
      if (isRecord(screen.statusItem)) {
        const item = screen.statusItem;
        const place = rectangle(item.frame);
        extras.push({
          role: "MenuBarItem",
          name: text(item.label) || text(item.value),
          bounds: NOWHERE,
          interactive: true,
          states: [`${place.width}×${place.height} in the menu bar`],
          handle: handle(item),
        });
      }
      for (const command of records(screen.commands)) {
        const key = text(command.key);
        extras.push({
          role: "MenuCommand",
          name: `${text(command.menu)} > ${text(command.label)}`,
          bounds: NOWHERE,
          interactive: true,
          states: [
            ...(command.enabled === false ? ["disabled"] : []),
            ...(key ? [`shortcut key ${key}`] : []),
          ],
          handle: handle(command),
        });
      }
      if (extras.length > 0) {
        notes.push(
          "MenuBarItem and MenuCommand entries are in the menu bar, outside this picture. Tap them and WindowCloseButton by ref. Relaunching resets the app, so close a window to go back to what is behind it.",
        );
      }
      elements = [...parseMacosNodes(screen.nodes, frame), ...extras];
      return {
        png: await readFile(file),
        size: { width: frame.width, height: frame.height },
        elements,
        notes,
      };
    },
    async tap(place, holdMs) {
      const address = place.element?.handle;
      if (address?.startsWith(WINDOW_HANDLE)) {
        chosen = {
          id: address.slice(WINDOW_HANDLE.length),
          known: open.map((window) => String(window.id)),
        };
        return;
      }
      if (address === undefined && holdMs === undefined) {
        // Accessibility can often press what is at a point, without the pointer.
        const pressed = await send(
          "press-at",
          "--x",
          String(place.point.x + frame.x),
          "--y",
          String(place.point.y + frame.y),
        );
        if (pressed.done === true) return;
      }
      if (address !== undefined && holdMs === undefined) {
        const pressed = await send("press", ...handleArguments(address));
        if (pressed.done === true) return;
      }
      await pointer(
        place.point,
        place.point,
        holdMs ?? 60,
        address === undefined
          ? "clicking here, because the app offers assistive technology nothing to press at this point,"
          : "clicking here",
      );
    },
    async type(value) {
      await send("keyboard", "--text", value);
    },
    async key(key) {
      const code = KEYS.get(key);
      if (code === undefined) throw unsupported(`the ${key} key`);
      await send(
        "keyboard",
        "--code",
        String(code),
        ...(key.startsWith("shift+") ? ["--shift"] : []),
      );
    },
    async scroll(place, delta) {
      const horizontal = delta.y === 0;
      const address = place.element?.handle;
      const moved = await send(
        "scroll",
        "--distance",
        String(Math.round(horizontal ? delta.x : delta.y)),
        ...(horizontal ? ["--horizontal"] : []),
        ...windowArguments(),
        ...(address === undefined ? [] : handleArguments(address)),
      );
      if (moved.moved !== true) {
        throw new UiDriverError(
          "UI_CRITIQUE_SCROLL_END",
          "Nothing scrolled. The content fits, or it is already at that end.",
        );
      }
    },
    async swipe(from, to, durationMs) {
      const slider = elements.find(
        ({ role, bounds }) =>
          role === "Slider" &&
          from.x >= bounds.x &&
          from.y >= bounds.y &&
          from.x <= bounds.x + bounds.width &&
          from.y <= bounds.y + bounds.height,
      );
      if (slider?.handle !== undefined && slider.bounds.width >= slider.bounds.height) {
        const fraction = (to.x - slider.bounds.x) / slider.bounds.width;
        await send(
          "slide",
          ...handleArguments(slider.handle),
          "--fraction",
          String(Math.min(1, Math.max(0, fraction))),
        );
        return;
      }
      await pointer(from, to, durationMs, "dragging here");
    },
    async back() {
      throw unsupported("a system Back action");
    },
    async configure(environment) {
      if (environment.textScale !== undefined) {
        throw unsupported("changing the text size; use the app's own settings");
      }
      if (environment.reducedMotion !== undefined) throw unsupported("changing Reduce Motion");
      if (environment.appearance !== undefined) {
        if (darkArguments.length === 0) {
          // macOS ignores a per-app override, and the system setting would change every app.
          throw unsupported("changing the appearance; use the app's own settings");
        }
        dark = environment.appearance === "dark";
        await driver.launch();
      }
      if (environment.viewport === "default") {
        await restoreSizes();
        if (originalSizes.size > 0) {
          throw new UiDriverError(
            "UI_CRITIQUE_WINDOW_CLOSED",
            `Open this window again to restore its size: ${[...originalSizes.keys()].join(", ")}`,
          );
        }
      } else if (environment.viewport !== undefined) {
        const size = VIEWPORT_SIZES[environment.viewport];
        const resized = await send(
          "resize",
          "--width",
          String(size.width),
          "--height",
          String(size.height),
          ...windowArguments(),
        );
        const window = String(resized.window);
        if (!originalSizes.has(window)) originalSizes.set(window, rectangle(resized.previous));
      }
    },
    async record(action) {
      recordings += 1;
      const video = path.join(directory, `motion-${recordings}.mp4`);
      const stop = await (options.startRecording ?? recordWindow)(helper, [
        "record",
        ...target(),
        "--out",
        video,
        ...windowArguments(),
      ]);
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
    async close() {
      try {
        // Apps remember their window size, and the operator's own copy shares that memory.
        if (app !== undefined) await restoreSizes();
        // A new launch can bring back a window that was closed.
        if (originalSizes.size > 0) {
          await driver.launch();
          await restoreSizes();
        }
      } catch {
        // What could not be restored is reported below.
      }
      try {
        await quit();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
      if (originalSizes.size > 0) {
        // A changed window size does not distort the next seat, so this must not end the run.
        throw new UiDriverError(
          "UI_CRITIQUE_WINDOW_SIZE_CHANGED",
          `Pioneer resized these windows and could not find them again to restore their size: ${[...originalSizes.keys()].join(", ")}. The app may open them at another size.`,
        );
      }
    },
  };
  return driver;
}

/** Resolves once frames arrive, with a function that ends the recording and saves the file. */
export async function recordWindow(
  helper: string,
  args: readonly string[],
): Promise<() => Promise<void>> {
  const child = spawn(helper, [...args], { shell: false, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.on("error", () => {});
  let problem = "";
  child.stderr.on("data", (chunk: Buffer) => {
    problem = (problem + chunk.toString("utf8")).slice(-300);
  });
  let code: number | null = null;
  const ended = new Promise<void>((resolve) => {
    child.once("error", (error) => {
      problem = error.message;
      resolve();
    });
    child.once("close", (status) => {
      code = status;
      resolve();
    });
  });
  const failed = (): UiDriverError =>
    new UiDriverError(
      "UI_CRITIQUE_TOOL_FAILED",
      `The window could not be recorded: ${problem.trim() || "the recorder stopped"}`,
    );
  const started = new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
  await settledWithin(Promise.race([started, ended]), 10_000);
  const running = await settledWithin(started, 1);
  if (!running) {
    child.kill("SIGKILL");
    throw failed();
  }
  return async () => {
    child.stdin.end();
    if (!(await settledWithin(ended, 15_000))) child.kill("SIGKILL");
    if (code !== 0) throw failed();
  };
}
