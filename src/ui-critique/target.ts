import path from "node:path";
import { isRecord } from "../deep-review/validate.js";
import { androidCliAvailable, createAndroidDriver } from "./android-driver.js";
import {
  type CommandRunner,
  runCommand,
  UiDriverError,
  type UiDriverSource,
  type UiPlatform,
} from "./driver.js";
import { createIosDriver } from "./ios-driver.js";
import { createMacosDriver } from "./macos-driver.js";
import { ffmpegAvailable } from "./motion.js";
import { pairSources } from "./paired-driver.js";
import { createSpectreDriver } from "./spectre-driver.js";
import { createWebDriver, findChrome } from "./web-driver.js";

export type UiTargetSpec =
  | { readonly kind: "android"; readonly app: string; readonly device?: string }
  | {
      readonly kind: "ios";
      readonly app: string;
      readonly device?: string;
      readonly physical?: boolean;
    }
  | { readonly kind: "web"; readonly url: string }
  | { readonly kind: "macos"; readonly app: string }
  | { readonly kind: "desktop"; readonly pid?: number; readonly command?: string };

export interface AvailableTargets {
  readonly android: readonly { readonly serial: string; readonly emulator: boolean }[];
  /** Google's android CLI, preferred over uiautomator when present. */
  readonly androidCli: boolean;
  readonly ios: readonly { readonly udid: string; readonly name: string }[];
  readonly web: { readonly chrome: boolean };
  /** Native macOS apps need the Swift compiler from Xcode or its command line tools. */
  readonly macos: { readonly swift: boolean };
  readonly desktop: { readonly spectre: boolean };
  /** Needed to record motion on Android, iOS and desktop targets. */
  readonly ffmpeg: boolean;
}

const DESKTOP_PLATFORMS = ["macos", "windows", "gnome", "kde"] as const;
type DesktopPlatform = (typeof DESKTOP_PLATFORMS)[number];

function invalid(message: string): UiDriverError {
  return new UiDriverError("UI_CRITIQUE_TARGET_INVALID", message);
}

export function parseTarget(text: string): UiTargetSpec {
  if (/^https?:\/\//i.test(text)) return { kind: "web", url: text };
  const mobile = /^(android|ios):([A-Za-z][\w.-]*)(?:@([\w.:-]+))?$/.exec(text);
  if (mobile?.[2] !== undefined) {
    const device = mobile[3] === undefined ? {} : { device: mobile[3] };
    return { kind: mobile[1] === "ios" ? "ios" : "android", app: mobile[2], ...device };
  }
  if (text.startsWith("macos:")) {
    const app = text.slice("macos:".length);
    if (/^[A-Za-z][\w.-]*$/.test(app) || (path.isAbsolute(app) && /\.app\/?$/.test(app))) {
      return { kind: "macos", app };
    }
  }
  if (text.startsWith("desktop:")) {
    const value = text.slice("desktop:".length);
    if (/^[1-9]\d{0,9}$/.test(value)) return { kind: "desktop", pid: Number(value) };
    if (path.isAbsolute(value)) return { kind: "desktop", command: value };
  }
  throw invalid(
    "use android:PACKAGE[@SERIAL], ios:BUNDLE_ID[@UDID], macos:BUNDLE_ID, macos:/absolute/Name.app, an http(s) URL, desktop:PID or desktop:/absolute/launcher",
  );
}

async function androidDevices(run: CommandRunner): Promise<AvailableTargets["android"]> {
  const output = (await run("adb", ["devices"])).toString("utf8");
  return output
    .split("\n")
    .slice(1)
    .flatMap((line) => {
      const [serial, state] = line.trim().split(/\s+/);
      return serial && state === "device"
        ? [{ serial, emulator: serial.startsWith("emulator-") }]
        : [];
    });
}

async function simulators(
  run: CommandRunner,
): Promise<readonly { udid: string; name: string; booted: boolean }[]> {
  const output = await run("xcrun", ["simctl", "list", "devices", "--json"]);
  const listing: unknown = JSON.parse(output.toString("utf8"));
  const groups = isRecord(listing) && isRecord(listing.devices) ? listing.devices : {};
  return Object.values(groups)
    .flatMap((group) => (Array.isArray(group) ? group.filter(isRecord) : []))
    .map((entry) => ({
      udid: String(entry.udid),
      name: String(entry.name),
      booted: entry.state === "Booted",
    }));
}

/** Fills in the device. A physical device is used only when the caller names it. */
export async function resolveTarget(
  target: UiTargetSpec,
  run: CommandRunner = runCommand,
): Promise<UiTargetSpec> {
  if (target.kind === "android" && target.device === undefined) {
    const devices = await androidDevices(run);
    const emulators = devices.filter((device) => device.emulator);
    if (emulators.length === 1 && emulators[0] !== undefined) {
      return { ...target, device: emulators[0].serial };
    }
    throw new UiDriverError(
      "UI_CRITIQUE_TARGET_UNAVAILABLE",
      devices.length === 0
        ? "No Android device is connected. Start an emulator or connect a device."
        : `Name the device, for example android:${target.app}@${devices[0]?.serial}. Connected: ${devices.map((device) => device.serial).join(", ")}`,
    );
  }
  if (target.kind === "ios") {
    const known = await simulators(run);
    if (target.device === undefined) {
      const booted = known.filter((device) => device.booted);
      if (booted.length === 1 && booted[0] !== undefined) {
        return { ...target, device: booted[0].udid };
      }
      throw new UiDriverError(
        "UI_CRITIQUE_TARGET_UNAVAILABLE",
        booted.length === 0
          ? "No iOS simulator is booted."
          : `Name the simulator. Booted: ${booted.map(({ udid, name }) => `${name} ${udid}`).join(", ")}`,
      );
    }
    const match = known.find((device) => device.udid === target.device);
    if (match === undefined) return { ...target, physical: true };
    if (!match.booted) {
      throw new UiDriverError(
        "UI_CRITIQUE_TARGET_UNAVAILABLE",
        `iOS simulator ${match.name} is not booted`,
      );
    }
  }
  return target;
}

function desktopPlatform(requested: string | undefined): DesktopPlatform {
  if (requested !== undefined) {
    const match = DESKTOP_PLATFORMS.find((platform) => platform === requested);
    if (match === undefined) {
      throw invalid(`the desktop platform must be one of ${DESKTOP_PLATFORMS.join(", ")}`);
    }
    return match;
  }
  if (process.platform === "darwin") return "macos";
  if (process.platform === "win32") return "windows";
  return /kde/i.test(process.env.XDG_CURRENT_DESKTOP ?? "") ? "kde" : "gnome";
}

export interface DriverSourceOptions {
  readonly platform?: string;
  readonly allowRealInput?: boolean;
  /** Launch arguments for a macOS app, such as one that turns on its demo data. */
  readonly appArguments?: readonly string[];
  readonly darkArguments?: readonly string[];
  readonly resetData?: boolean;
}

export async function driverSource(
  spec: UiTargetSpec,
  options: DriverSourceOptions = {},
): Promise<UiDriverSource & { readonly platform: UiPlatform }> {
  const target = await resolveTarget(spec);
  const identity = JSON.stringify([
    target,
    target.kind === "macos" ? [options.appArguments ?? [], options.darkArguments ?? []] : [],
    target.kind === "desktop" ? options.platform : "",
  ]);
  switch (target.kind) {
    case "web":
      return {
        platform: "web",
        identity,
        concurrent: true,
        open: async () => await createWebDriver({ url: target.url }),
      };
    case "android":
      if (options.resetData === true && target.device?.startsWith("emulator-") !== true) {
        throw invalid("--reset-data works on an emulator only, because it deletes the app's data");
      }
      return {
        platform: "android",
        identity,
        concurrent: false,
        open: async () =>
          await createAndroidDriver({
            serial: target.device ?? "",
            packageName: target.app,
            resetData: options.resetData ?? false,
          }),
      };
    case "ios":
      return {
        platform: "ios",
        identity,
        concurrent: false,
        open: async () =>
          await createIosDriver({
            udid: target.device ?? "",
            bundleId: target.app,
            physical: target.physical ?? false,
          }),
      };
    case "macos":
      if (process.platform !== "darwin") throw invalid("a macos target needs a Mac");
      return {
        platform: "macos",
        identity,
        concurrent: false,
        open: async () =>
          await createMacosDriver({
            app: target.app,
            arguments: options.appArguments ?? [],
            darkArguments: options.darkArguments ?? [],
            allowRealInput: options.allowRealInput ?? false,
          }),
      };
    case "desktop": {
      const platform = desktopPlatform(options.platform);
      return {
        platform,
        identity,
        concurrent: false,
        open: async () =>
          await createSpectreDriver({
            platform,
            allowRealInput: options.allowRealInput ?? false,
            ...(target.command === undefined ? {} : { command: [target.command] as const }),
            ...(target.pid === undefined ? {} : { pid: target.pid }),
          }),
      };
    }
  }
}

/** Refuses options that no target would use, so a typo cannot pass unnoticed. */
function assertOptionsApply(
  specs: readonly UiTargetSpec[],
  options: DriverSourceOptions,
  situationArguments: boolean,
): void {
  const has = (kind: UiTargetSpec["kind"]): boolean => specs.some((spec) => spec.kind === kind);
  const macos = [
    ["--app-arg", (options.appArguments ?? []).length > 0],
    ["--dark-arg", (options.darkArguments ?? []).length > 0],
    ["--situation-arg", situationArguments],
  ] as const;
  for (const [name, used] of macos) {
    if (used && !has("macos")) throw invalid(`${name} applies to macos targets only`);
  }
  if (options.platform !== undefined && !has("desktop")) {
    throw invalid("--platform applies to desktop targets only");
  }
  if (options.resetData === true && !has("android")) {
    throw invalid("--reset-data applies to android targets only");
  }
}

/** One target, or two that a reviewer uses together. */
export async function critiqueSource(
  specs: readonly UiTargetSpec[],
  options: DriverSourceOptions = {},
  situationArguments = false,
): Promise<UiDriverSource & { readonly platform: UiPlatform }> {
  assertOptionsApply(specs, options, situationArguments);
  const [first, second, ...rest] = specs;
  if (first === undefined || rest.length > 0) throw invalid("name one or two targets");
  const source = await driverSource(first, options);
  if (second === undefined) return source;
  if (JSON.stringify(first) === JSON.stringify(second))
    throw invalid("the two targets are the same");
  return pairSources(source, await driverSource(second, options));
}

export async function availableTargets(run: CommandRunner = runCommand): Promise<AvailableTargets> {
  const [android, androidCli, ios, swift, spectre, ffmpeg] = await Promise.all([
    androidDevices(run).catch(() => []),
    androidCliAvailable(run),
    run("axe", ["--version"])
      .then(async () => (await simulators(run)).filter((device) => device.booted))
      .catch(() => []),
    process.platform === "darwin"
      ? run("xcrun", ["--find", "swiftc"]).then(
          () => true,
          () => false,
        )
      : false,
    run("spectre", ["--version"]).then(
      () => true,
      () => false,
    ),
    ffmpegAvailable(run),
  ]);
  return {
    android,
    androidCli,
    ios: ios.map(({ udid, name }) => ({ udid, name })),
    web: { chrome: findChrome() !== undefined },
    macos: { swift },
    desktop: { spectre },
    ffmpeg,
  };
}
