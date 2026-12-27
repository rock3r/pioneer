import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isRecord } from "../deep-review/validate.js";
import {
  type Bounds,
  type CommandRunner,
  center,
  pause,
  runCommand,
  type UiDriver,
  UiDriverError,
  type UiElement,
  type UiTarget,
  type Viewport,
} from "./driver.js";
import { framesFromVideo } from "./motion.js";
import { decodePng } from "./png.js";

export interface AndroidDriverOptions {
  readonly serial: string;
  readonly packageName: string;
  readonly run?: CommandRunner;
  /** Clear the app's data and permissions before each fresh start. Emulators only. */
  readonly resetData?: boolean;
}

const VIEWPORT_DP: Readonly<Record<Viewport, readonly [number, number]>> = {
  compact: [412, 915],
  medium: [700, 840],
  expanded: [1280, 800],
};
const KEYCODES = new Map([
  ["enter", "66"],
  ["tab", "61"],
  ["escape", "111"],
  ["backspace", "67"],
  ["space", "62"],
  ["up", "19"],
  ["down", "20"],
  ["left", "21"],
  ["right", "22"],
]);
/** System surfaces that an app opens as part of its own flow. */
const SYSTEM_SURFACES = new Set([
  "android",
  "com.android.intentresolver",
  "com.android.permissioncontroller",
  "com.google.android.permissioncontroller",
  "com.android.photopicker",
  "com.google.android.photopicker",
]);
/** Windows that surround an app and carry no other app's content. */
const DECOR_WINDOWS = new Set([
  "INPUT_METHOD",
  "INPUT_METHOD_DIALOG",
  "NAVIGATION_BAR",
  "NAVIGATION_BAR_PANEL",
  "POINTER",
  "STATUS_BAR",
  "VOLUME_OVERLAY",
  "WALLPAPER",
]);
const ANIMATION_SCALES = [
  "animator_duration_scale",
  "transition_animation_scale",
  "window_animation_scale",
] as const;

/** `adb shell` joins its arguments and passes them to a shell on the device. */
export function quoteDeviceArgument(argument: string): string {
  if (/[\0\r\n]/.test(argument)) {
    throw new UiDriverError(
      "UI_CRITIQUE_INPUT_INVALID",
      "device input contains a control character",
    );
  }
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(argument)
    ? argument
    : `'${argument.replaceAll("'", `'\\''`)}'`;
}

interface HierarchyNode {
  readonly attributes: ReadonlyMap<string, string>;
  readonly children: HierarchyNode[];
}

function decodeEntities(value: string): string {
  return value.replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos);/gi, (match, entity: string) => {
    if (entity.startsWith("#")) {
      const code = /^#x/i.test(entity)
        ? Number.parseInt(entity.slice(2), 16)
        : Number.parseInt(entity.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    }
    const names: Readonly<Record<string, string>> = {
      amp: "&",
      lt: "<",
      gt: ">",
      quot: '"',
      apos: "'",
    };
    return names[entity.toLowerCase()] ?? match;
  });
}

function parseHierarchy(xml: string): readonly HierarchyNode[] {
  const roots: HierarchyNode[] = [];
  const stack: HierarchyNode[] = [];
  for (const match of xml.matchAll(/<node\b((?:[^>"]|"[^"]*")*?)(\/?)>|<\/node>/g)) {
    if (match[0] === "</node>") {
      stack.pop();
      continue;
    }
    const attributes = new Map(
      [...(match[1] ?? "").matchAll(/([\w-]+)="([^"]*)"/g)].map((pair) => [
        pair[1] ?? "",
        decodeEntities(pair[2] ?? ""),
      ]),
    );
    const node: HierarchyNode = { attributes, children: [] };
    (stack.at(-1)?.children ?? roots).push(node);
    if (match[2] !== "/") stack.push(node);
  }
  return roots;
}

function ownName(node: HierarchyNode): string {
  const secret = node.attributes.get("password") === "true";
  return (
    node.attributes.get("content-desc") ||
    (secret ? "" : node.attributes.get("text")) ||
    node.attributes.get("hint") ||
    ""
  ).trim();
}

function descendantNames(node: HierarchyNode): string[] {
  return node.children.flatMap((child) => {
    // A nested control announces itself.
    if (child.attributes.get("clickable") === "true") return [];
    const name = ownName(child);
    return name ? [name] : descendantNames(child);
  });
}

function parseBounds(value: string | undefined, scale: number): Bounds | undefined {
  const match = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(value ?? "");
  if (match === null) return undefined;
  const [left = 0, top = 0, right = 0, bottom = 0] = match.slice(1).map(Number);
  if (right <= left || bottom <= top) return undefined;
  const dp = (pixels: number): number => Math.round((pixels / scale) * 10) / 10;
  return { x: dp(left), y: dp(top), width: dp(right - left), height: dp(bottom - top) };
}

export function parseAndroidHierarchy(xml: string, scale: number): readonly UiElement[] {
  const elements: UiElement[] = [];
  const visit = (node: HierarchyNode): void => {
    const { attributes } = node;
    const interactive = ["clickable", "long-clickable", "checkable"].some(
      (name) => attributes.get(name) === "true",
    );
    const scrollable = attributes.get("scrollable") === "true";
    const name = ownName(node) || (interactive ? descendantNames(node).join(", ") : "");
    const bounds = parseBounds(attributes.get("bounds"), scale);
    if (bounds !== undefined && (name || interactive || scrollable)) {
      const states = [
        ...(attributes.get("enabled") === "false" ? ["disabled"] : []),
        ...["selected", "checked", "focused"].filter((state) => attributes.get(state) === "true"),
        ...(scrollable ? ["scrollable"] : []),
        ...(interactive && !name ? ["unlabelled"] : []),
      ];
      elements.push({
        role: attributes.get("class")?.split(".").at(-1) ?? "View",
        name,
        bounds,
        interactive,
        states,
      });
    }
    node.children.forEach(visit);
  };
  parseHierarchy(xml).forEach(visit);
  return elements;
}

export interface ForegroundState {
  /** True only when the target is on screen and nothing else is. */
  readonly inApp: boolean;
  /** What else is on screen, when that is known. */
  readonly other?: string;
}

/**
 * Reads `dumpsys window visible`. Anything unexpected counts as outside the app, because the
 * screenshot would go to a model provider.
 */
export function parseVisibleWindows(text: string, packageName: string): ForegroundState {
  let found = false;
  for (const block of text.split(/^ {2}Window #/m).slice(1)) {
    if (/\bisVisible=false\b/.test(block)) continue;
    const owner = /\bpackage=(\S+)/.exec(block)?.[1] ?? "an unknown app";
    const type = /\bty=(\w+)/.exec(block)?.[1] ?? "";
    if (DECOR_WINDOWS.has(type)) continue;
    if (owner !== packageName && !SYSTEM_SURFACES.has(owner)) return { inApp: false, other: owner };
    found = true;
  }
  return { inApp: found };
}

export interface AndroidLayout {
  readonly applicationWindows: number;
  readonly elements: readonly UiElement[];
  readonly keyboardTop?: number;
}

function strings(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

function layoutChildren(node: Record<string, unknown>): readonly Record<string, unknown>[] {
  const children = node.children ?? node.content;
  return Array.isArray(children) ? children.filter(isRecord) : [];
}

function layoutName(node: Record<string, unknown>): string {
  const secret = strings(node.interactions).includes("PASSWORD");
  return String(node["content-desc"] || (secret ? "" : node.text) || "").trim();
}

function layoutDescendantNames(node: Record<string, unknown>): string[] {
  return layoutChildren(node).flatMap((child) => {
    if (strings(child.interactions).includes("CLICKABLE")) return [];
    const name = layoutName(child);
    return name ? [name] : layoutDescendantNames(child);
  });
}

/** Reads the JSON of `android layout`, which lists every window with its owner. */
export function parseAndroidLayout(
  layout: unknown,
  scale: number,
  packageName: string,
): AndroidLayout {
  const windows = Array.isArray(layout) ? layout.filter(isRecord) : [];
  const applications = windows.filter(
    (window) =>
      window.type === "APPLICATION" &&
      (window.package === packageName || SYSTEM_SURFACES.has(String(window.package))),
  );
  const keyboard = parseBounds(
    String(windows.find((window) => window.type === "INPUT_METHOD")?.bounds),
    scale,
  );
  const elements: UiElement[] = [];
  const visit = (node: Record<string, unknown>): void => {
    const interactions = strings(node.interactions);
    const state = strings(node.state);
    const interactive = ["CLICKABLE", "LONG_CLICKABLE", "CHECKABLE", "EDITABLE"].some((name) =>
      interactions.includes(name),
    );
    const scrollable = interactions.includes("SCROLLABLE");
    const secret = interactions.includes("PASSWORD");
    const name = layoutName(node) || (interactive ? layoutDescendantNames(node).join(", ") : "");
    const bounds = parseBounds(String(node.bounds), scale);
    if (bounds !== undefined && node.hidden !== true && (name || interactive || scrollable)) {
      elements.push({
        role:
          String(node.class ?? "View")
            .split(".")
            .at(-1) ?? "View",
        name,
        bounds,
        interactive,
        states: [
          ...(node.disabled === true ? ["disabled"] : []),
          ...["SELECTED", "CHECKED", "FOCUSED"]
            .filter((entry) => state.includes(entry))
            .map((entry) => entry.toLowerCase()),
          ...(scrollable ? ["scrollable"] : []),
          // The CLI reports a password field's hint as its text, so its label is unknown.
          ...(secret ? ["password"] : interactive && !name ? ["unlabelled"] : []),
        ],
      });
    }
    layoutChildren(node).forEach(visit);
  };
  for (const window of applications) layoutChildren(window).forEach(visit);
  return {
    elements,
    applicationWindows: applications.length,
    ...(keyboard === undefined ? {} : { keyboardTop: keyboard.y }),
  };
}

/** On-device helper that the android CLI installs for layout and input. */
const CLI_HELPER = "com.android.cli.interact.instrumentation";

/** The retired SDK tool is also called `android`, so check for the command Pioneer needs. */
export async function androidCliAvailable(run: CommandRunner = runCommand): Promise<boolean> {
  return await run("android", ["layout", "--help"]).then(
    (output) => output.includes("--no-idle"),
    () => false,
  );
}

export async function createAndroidDriver(options: AndroidDriverOptions): Promise<UiDriver> {
  const run = options.run ?? runCommand;
  const { serial, packageName } = options;
  if (!/^[A-Za-z][\w]*(\.[A-Za-z][\w]*)+$/.test(packageName)) {
    throw new UiDriverError("UI_CRITIQUE_TARGET_INVALID", "Android package name is invalid");
  }
  if (!/^\w[\w.:-]*$/.test(serial)) {
    throw new UiDriverError("UI_CRITIQUE_TARGET_INVALID", "Android device serial is invalid");
  }
  const emulator = serial.startsWith("emulator-");
  const device = async (
    mode: "shell" | "exec-out",
    args: readonly string[],
    timeoutMs?: number,
  ): Promise<Buffer> =>
    await run(
      "adb",
      ["-s", serial, mode, ...args.map(quoteDeviceArgument)],
      timeoutMs === undefined ? {} : { timeoutMs },
    );
  const shell = async (...args: string[]): Promise<string> =>
    (await device("shell", args)).toString("utf8").trim();

  const readDensity = async (): Promise<number> => {
    const text = await shell("wm", "density");
    const value = /Override density:\s*(\d+)/.exec(text)?.[1] ?? /density:\s*(\d+)/.exec(text)?.[1];
    if (value === undefined) {
      throw new UiDriverError(
        "UI_CRITIQUE_TARGET_UNAVAILABLE",
        `Android device ${serial} is offline`,
      );
    }
    return Number(value);
  };
  const density = await readDensity();
  const scale = density / 160;
  if (options.run === undefined && !(await shell("pm", "path", packageName).catch(() => ""))) {
    throw new UiDriverError(
      "UI_CRITIQUE_TARGET_UNAVAILABLE",
      `${packageName} is not installed on ${serial}`,
    );
  }

  /** The first change to a setting records how to undo it. */
  const restores = new Map<string, () => Promise<unknown>>();
  let size = { width: 0, height: 0 };

  const changeSetting = async (namespace: string, name: string, value: string): Promise<void> => {
    const key = `${namespace}/${name}`;
    if (!restores.has(key)) {
      const previous = await shell("settings", "get", namespace, name);
      restores.set(key, async () =>
        previous === "null" || previous === ""
          ? await shell("settings", "delete", namespace, name)
          : await shell("settings", "put", namespace, name, previous),
      );
    }
    await shell("settings", "put", namespace, name, value);
  };
  const foreground = async (): Promise<ForegroundState> =>
    await shell("dumpsys", "window", "visible").then(
      (text) => parseVisibleWindows(text, packageName),
      () => ({ inApp: false }),
    );
  /** Gives a transition time to finish before it reports that the app was left. */
  const settledForeground = async (): Promise<ForegroundState> => {
    const first = await foreground();
    if (first.inApp) return first;
    await pause(900);
    return await foreground();
  };
  const appLeft = ({ other }: ForegroundState, consequence = ""): UiDriverError =>
    new UiDriverError(
      "UI_CRITIQUE_APP_LEFT",
      `${other ?? "Something other than the app"} is on screen. ${consequence}Go back or relaunch the app before you continue.`,
    );
  const assertInApp = async (): Promise<void> => {
    const state = await settledForeground();
    if (!state.inApp) throw appLeft(state);
  };
  const pixels = (value: number): string => String(Math.max(0, Math.round(value * scale)));

  const useCli = await androidCliAvailable(run);
  // Android allows one UI automation client, so the CLI's helper blocks uiautomator.
  const stopCliHelper = async (): Promise<unknown> =>
    await shell("am", "force-stop", CLI_HELPER).catch(() => {});

  const readLayout = async (): Promise<AndroidLayout | undefined> => {
    if (useCli) {
      const layout = await run("android", ["layout", `--device=${serial}`, "--no-idle"])
        .then((output) =>
          parseAndroidLayout(JSON.parse(output.toString("utf8")), scale, packageName),
        )
        .catch(() => undefined);
      if (layout !== undefined && layout.applicationWindows > 0) return layout;
      await stopCliHelper();
    }
    // uiautomator refuses to dump while the window is animating.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const text = await device("exec-out", ["uiautomator", "dump", "/dev/tty"], 20_000)
        .then((output) => output.toString("utf8"))
        .catch(() => "");
      const start = text.indexOf("<hierarchy");
      const end = text.lastIndexOf("</hierarchy>");
      if (start >= 0 && end > start) {
        return {
          applicationWindows: 1,
          elements: parseAndroidHierarchy(text.slice(start, end), scale),
        };
      }
      // A helper left over from someone else's `android layout` also blocks the dump.
      if (attempt === 0) await stopCliHelper();
      await pause(400);
    }
    return undefined;
  };

  const driver: UiDriver = {
    platform: "android",
    description: `${packageName} on ${emulator ? "an Android emulator" : "a physical Android device"}`,
    capabilities: {
      appearance: true,
      textScale: true,
      viewports: emulator ? ["compact", "medium", "expanded"] : [],
      reducedMotion: true,
      back: true,
      motion: true,
    },
    async launch(start) {
      if (start?.fresh === true && options.resetData === true) {
        const cleared = await shell("pm", "clear", packageName);
        if (!/success/i.test(cleared)) {
          throw new UiDriverError(
            "UI_CRITIQUE_RESET_FAILED",
            `Android could not clear the data of ${packageName}`,
          );
        }
      }
      const resolved = await shell(
        "cmd",
        "package",
        "resolve-activity",
        "--brief",
        "-c",
        "android.intent.category.LAUNCHER",
        packageName,
      );
      const activity = resolved.split("\n").at(-1)?.trim() ?? "";
      if (!activity.startsWith(`${packageName}/`)) {
        throw new UiDriverError(
          "UI_CRITIQUE_TARGET_UNAVAILABLE",
          `${packageName} has no launcher activity`,
        );
      }
      await shell("am", "force-stop", packageName);
      await shell("am", "start", "-W", "-n", activity);
      await pause(1200);
    },
    async capture() {
      const before = await settledForeground();
      const layout = before.inApp ? await readLayout() : undefined;
      const png = before.inApp ? await device("exec-out", ["screencap", "-p"]) : undefined;
      // The app can change while the screen is read, so check again before anything is kept.
      const state = before.inApp ? await foreground() : before;
      if (!state.inApp || png === undefined) {
        return {
          png: Buffer.alloc(0),
          size,
          elements: [],
          outsideApp: true,
          notes: [
            state.other === undefined
              ? "Pioneer could not confirm that the app is in front."
              : `The app is not alone on screen: ${state.other} is visible.`,
          ],
        };
      }
      const { width, height } = decodePng(png);
      size = { width: Math.round(width / scale), height: Math.round(height / scale) };
      return {
        png,
        size,
        elements: layout?.elements ?? [],
        outsideApp: false,
        notes: [
          ...(layout === undefined
            ? ["The element list is unavailable because the screen kept animating."]
            : []),
          ...(layout?.keyboardTop === undefined
            ? []
            : [`The on-screen keyboard covers everything below y=${layout.keyboardTop}.`]),
        ],
      };
    },
    async tap(target, holdMs) {
      await assertInApp();
      const x = pixels(target.point.x);
      const y = pixels(target.point.y);
      await (holdMs === undefined
        ? shell("input", "tap", x, y)
        : shell("input", "swipe", x, y, x, y, String(holdMs)));
    },
    async type(text) {
      await assertInApp();
      if (!/^[\x20-\x7e]*$/.test(text)) {
        if (!useCli) {
          throw new UiDriverError(
            "UI_CRITIQUE_INPUT_INVALID",
            "adb can type printable ASCII only on Android. Install the android CLI for other text.",
          );
        }
        // Unlike adb, this replaces what the field holds.
        await run("android", [
          "input",
          "text",
          `--device=${serial}`,
          "--",
          text,
          "class=EditText,focused=true",
        ]);
        return;
      }
      await shell("input", "text", text.replaceAll(" ", "%s"));
    },
    async key(key) {
      await assertInApp();
      if (key === "shift+tab") {
        await shell("input", "keycombination", "59", "61");
        return;
      }
      const code = KEYCODES.get(key);
      if (code === undefined) throw unsupported(`the ${key} key`);
      await shell("input", "keyevent", code);
    },
    async scroll(target: UiTarget, delta) {
      const bounds = target.element?.bounds;
      const start = bounds === undefined ? target.point : center(bounds);
      await driver.swipe(
        { x: start.x + delta.x / 2, y: start.y + delta.y / 2 },
        { x: start.x - delta.x / 2, y: start.y - delta.y / 2 },
        400,
      );
    },
    async swipe(from, to, durationMs) {
      await assertInApp();
      await shell(
        "input",
        "swipe",
        pixels(from.x),
        pixels(from.y),
        pixels(to.x),
        pixels(to.y),
        String(durationMs),
      );
    },
    async back() {
      await shell("input", "keyevent", "4");
    },
    async configure(environment) {
      if (environment.viewport !== undefined && !emulator) {
        throw unsupported("changing the window size of a physical device");
      }
      if (environment.appearance !== undefined) {
        if (!restores.has("appearance")) {
          const previous = /Night mode:\s*(\w+)/.exec(await shell("cmd", "uimode", "night"))?.[1];
          restores.set("appearance", async () =>
            shell("cmd", "uimode", "night", previous ?? "auto"),
          );
        }
        await shell("cmd", "uimode", "night", environment.appearance === "dark" ? "yes" : "no");
      }
      if (environment.textScale !== undefined) {
        await changeSetting("system", "font_scale", String(environment.textScale));
      }
      if (environment.reducedMotion !== undefined) {
        for (const name of ANIMATION_SCALES) {
          await changeSetting("global", name, environment.reducedMotion ? "0" : "1");
        }
      }
      if (environment.viewport !== undefined) {
        if (!restores.has("size")) {
          const override = /Override size:\s*(\d+x\d+)/.exec(await shell("wm", "size"))?.[1];
          restores.set("size", async () => shell("wm", "size", override ?? "reset"));
          const dpi = /Override density:\s*(\d+)/.exec(await shell("wm", "density"))?.[1];
          restores.set("density", async () => shell("wm", "density", dpi ?? "reset"));
        }
        if (environment.viewport === "default") {
          await restores.get("size")?.();
          await restores.get("density")?.();
        } else {
          const [width, height] = VIEWPORT_DP[environment.viewport];
          await shell("wm", "size", `${pixels(width)}x${pixels(height)}`);
          // Some system images derive a new density from the size.
          await shell("wm", "density", String(density));
        }
      }
      await pause(1500);
    },
    async record(action) {
      const remote = `/data/local/tmp/pioneer-critique-${process.pid}.mp4`;
      const directory = await mkdtemp(path.join(os.tmpdir(), "pioneer-android-"));
      try {
        await assertInApp();
        let left: ForegroundState | undefined;
        let running = true;
        let late = false;
        const recording = device(
          "shell",
          ["screenrecord", "--time-limit", "30", remote],
          45_000,
        ).finally(() => {
          running = false;
        });
        recording.catch(() => {});
        // Another app can appear and disappear within one recording.
        const watching = (async () => {
          while (running) {
            const state = await foreground();
            if (!state.inApp) left ??= state;
            await pause(150);
          }
        })();
        try {
          await pause(1200);
          await action();
          await pause(1800);
          late = !running;
        } finally {
          // screenrecord finalizes the file on SIGINT. Its own time limit is the fallback.
          await shell("pkill", "-INT", "-x", "screenrecord").catch(() => {});
          await recording.catch(() => {});
          await watching;
        }
        await recording;
        if (left !== undefined) throw appLeft(left, "The recording was discarded. ");
        if (late) {
          throw new UiDriverError(
            "UI_CRITIQUE_TOOL_FAILED",
            "The recording ended before the action did, because the device is slow. The action was still sent. Look at the screen before you repeat it.",
          );
        }
        const video = path.join(directory, "motion.mp4");
        await run("adb", ["-s", serial, "pull", remote, video]);
        return await framesFromVideo(video, run);
      } finally {
        await shell("rm", "-f", remote).catch(() => {});
        await rm(directory, { recursive: true, force: true });
      }
    },
    async close() {
      const failed: string[] = [];
      for (const [name, restore] of [...restores].reverse()) {
        // A setting that fails stays listed, so closing again retries it.
        await restore().then(
          () => restores.delete(name),
          () => failed.push(name),
        );
      }
      if (useCli) await stopCliHelper();
      if (failed.length > 0) {
        throw new UiDriverError(
          "UI_CRITIQUE_RESTORE_FAILED",
          `Pioneer could not restore these settings on ${serial}: ${failed.join(", ")}`,
        );
      }
    },
  };
  return driver;
}

function unsupported(what: string): UiDriverError {
  return new UiDriverError("UI_CRITIQUE_UNSUPPORTED", `This target does not support ${what}`);
}
